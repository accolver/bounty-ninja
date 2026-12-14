import type { Subscription } from 'rxjs';
import { combineLatest } from 'rxjs';
import type { NostrEvent } from 'nostr-tools';
import type { BountySummary, Retraction } from '$lib/bounty/types';
import { eventStore } from '$lib/nostr/event-store';
import {
	parseBountyDetail,
	parseBountySummary,
	parsePayout,
	parsePledge,
	parseRetraction
} from '$lib/bounty/helpers';
import {
	BOUNTY_KIND,
	PAYOUT_KIND,
	PLEDGE_KIND,
	RETRACTION_KIND,
	SOLUTION_KIND,
	VOTE_KIND
} from '$lib/bounty/kinds';
import { createBountyListLoader } from '$lib/nostr/loaders/bounty-loader';
import {
	createGlobalProofOwnershipLoader,
	createRelatedEventsLoader,
	type FinancialCoverage
} from '$lib/nostr/loaders/related-events-loader';
import { projectFinancialState } from '$lib/bounty/financial-state';
import { projectionRegistry } from '$lib/stores/projections.svelte';
import { loadCachedEvents } from '$lib/nostr/cache';
import { bountyListFilter } from '$lib/bounty/filters';
import { getDefaultMint, getDefaultRelays } from '$lib/utils/env';
import { isConfiguredMint } from '$lib/utils/network-policy';
import { incompleteProjection } from '$lib/nostr/financial-coverage';
import { PROOF_CLAIM_AUTHORIZATION_AVAILABLE } from '$lib/cashu/proof-claim-policy';

/** Hard cap on tracked home-feed bounties so hostile feeds cannot trigger unbounded REQ fan-out. */
const MAX_TRACKED_BOUNTIES = 50;
/** Max coalescing delay so continuous unrelated relay traffic cannot starve rebuilds. */
const MAX_REBUILD_COALESCE_MS = 1_000;

function indexEventsByAddress(events: readonly NostrEvent[]): Map<string, NostrEvent[]> {
	const map = new Map<string, NostrEvent[]>();
	for (const event of events) {
		let seenForEvent: Set<string> | null = null;
		for (const tag of event.tags) {
			if (tag[0] !== 'a' || !tag[1]) continue;
			const addr = tag[1];
			if (seenForEvent?.has(addr)) continue;
			if (!seenForEvent) seenForEvent = new Set();
			seenForEvent.add(addr);
			let list = map.get(addr);
			if (!list) {
				list = [];
				map.set(addr, list);
			}
			list.push(event);
		}
	}
	return map;
}

/** Reactive home-feed projection. Financial values never come from raw relay declarations. */
class BountyListStore {
	#bounties = $state<BountySummary[]>([]);
	#loading = $state(true);
	#error = $state<string | null>(null);
	#eventSub: Subscription | null = null;
	#bountyLoader: { unsubscribe(): void } | null = null;
	#globalProofLoader: { unsubscribe(): void } | null = null;
	#relatedLoaders = new Map<string, { unsubscribe(): void }>();
	#loadingTimer: ReturnType<typeof setTimeout> | null = null;
	#rebuildTimer: ReturnType<typeof setTimeout> | null = null;
	#rebuildFirstScheduledAt: number | null = null;
	#freshnessTimer: ReturnType<typeof setTimeout> | null = null;
	#rebuildVersion = 0;
	#loadGeneration = 0;
	#rebuilding = false;
	#rebuildPending = false;
	#globalCoverage = $state<FinancialCoverage | null>(null);
	#relatedCoverage = $state<Record<string, FinancialCoverage>>({});
	#relatedLoaderTokens = new Map<string, object>();
	#activeAddresses = new Set<string>();
	#relatedEventsComplete = false;
	#globalProofSetComplete = false;
	#completeAddresses = new Set<string>();
	#relaysStarted = false;
	#stale = $state(false);
	#initialized = false;
	#events: {
		bounties: NostrEvent[];
		pledges: NostrEvent[];
		solutions: NostrEvent[];
		votes: NostrEvent[];
		payouts: NostrEvent[];
		retractions: NostrEvent[];
	} = { bounties: [], pledges: [], solutions: [], votes: [], payouts: [], retractions: [] };

	init() {
		if (this.#initialized) return;
		this.#initialized = true;
		this.#startSubscription();
	}

	#startSubscription() {
		if (typeof document !== 'undefined')
			document.addEventListener('visibilitychange', this.#onVisibility);
		this.#loadingTimer = setTimeout(() => {
			this.#loading = false;
		}, 8000);

		this.#eventSub = combineLatest([
			eventStore.timeline({ kinds: [BOUNTY_KIND] }),
			eventStore.timeline({ kinds: [PLEDGE_KIND] }),
			eventStore.timeline({ kinds: [SOLUTION_KIND] }),
			eventStore.timeline({ kinds: [VOTE_KIND] }),
			eventStore.timeline({ kinds: [PAYOUT_KIND] }),
			eventStore.timeline({ kinds: [RETRACTION_KIND] })
		]).subscribe({
			next: ([bounties, pledges, solutions, votes, payouts, retractions]) => {
				this.#events = { bounties, pledges, solutions, votes, payouts, retractions };
				this.#syncRelatedLoaders();
				this.#scheduleRebuild();
			},
			error: (error: unknown) => {
				this.#error = error instanceof Error ? error.message : 'Failed to load bounties';
				this.#loading = false;
			}
		});

		void this.#hydrateAndStartRelays(this.#loadGeneration);
	}

	async #hydrateAndStartRelays(generation: number) {
		try {
			await loadCachedEvents([bountyListFilter()]);
			if (generation !== this.#loadGeneration) return;
			const addresses = this.#bountyAddresses();
			if (addresses.length > 0) {
				await loadCachedEvents(
					addresses.map((address) => ({
						kinds: [PLEDGE_KIND, SOLUTION_KIND, VOTE_KIND, PAYOUT_KIND, RETRACTION_KIND],
						'#a': [address]
					}))
				);
			}
			if (!this.#initialized || generation !== this.#loadGeneration) return;
			this.#stale = this.#events.bounties.length > 0;
		} catch {
			// Relay loading remains available when IndexedDB is unavailable.
		}
		if (!this.#initialized || generation !== this.#loadGeneration) return;
		this.#bountyLoader = createBountyListLoader();
		if (PROOF_CLAIM_AUTHORIZATION_AVAILABLE) {
			this.#globalProofLoader = createGlobalProofOwnershipLoader(getDefaultRelays(), (coverage) => {
				if (generation !== this.#loadGeneration) return;
				this.#globalCoverage = coverage;
				this.#globalProofSetComplete = coverage.ready;
				this.#scheduleRebuild();
			});
		} else {
			// buildGlobalProofOwnership is a no-op while F2 claim authorization is unavailable;
			// do not open an unfiltered global {kinds:[7302,7304]} loader that can truncate all bounties.
			this.#globalProofSetComplete = true;
		}
		this.#relaysStarted = true;
		this.#syncRelatedLoaders();
	}

	#trackedBountyEvents(): NostrEvent[] {
		if (this.#events.bounties.length <= MAX_TRACKED_BOUNTIES) return this.#events.bounties;
		return [...this.#events.bounties]
			.sort((left, right) => right.created_at - left.created_at || (left.id < right.id ? -1 : 1))
			.slice(0, MAX_TRACKED_BOUNTIES);
	}

	#bountyAddresses(): string[] {
		return this.#trackedBountyEvents().flatMap((event) => {
			const summary = parseBountySummary(event);
			return summary ? [`${BOUNTY_KIND}:${summary.pubkey}:${summary.dTag}`] : [];
		});
	}

	#syncRelatedLoaders(): void {
		if (!this.#relaysStarted) return;
		const current = new Set(this.#bountyAddresses());
		this.#activeAddresses = current;
		const generation = this.#loadGeneration;
		const nextCoverage: Record<string, FinancialCoverage> = { ...this.#relatedCoverage };
		let coverageChanged = false;
		let syncing = true;

		for (const address of current) {
			if (this.#relatedLoaders.has(address)) continue;
			const token = {};
			this.#relatedLoaderTokens.set(address, token);
			const loader = createRelatedEventsLoader(address, getDefaultRelays(), (coverage) => {
				if (generation !== this.#loadGeneration || this.#relatedLoaderTokens.get(address) !== token)
					return;
				if (coverage.ready) {
					if (this.#activeAddresses.has(address)) this.#completeAddresses.add(address);
				} else {
					this.#completeAddresses.delete(address);
				}
				this.#relatedEventsComplete =
					this.#activeAddresses.size > 0 &&
					this.#completeAddresses.size === this.#activeAddresses.size;
				if (syncing) {
					nextCoverage[address] = coverage;
					coverageChanged = true;
					return;
				}
				this.#relatedCoverage = { ...this.#relatedCoverage, [address]: coverage };
				this.#scheduleRebuild();
			});
			this.#relatedLoaders.set(address, loader);
		}
		for (const [address, loader] of this.#relatedLoaders) {
			if (current.has(address)) continue;
			this.#relatedLoaderTokens.delete(address);
			if (address in nextCoverage) {
				delete nextCoverage[address];
				coverageChanged = true;
			}
			loader.unsubscribe();
			this.#relatedLoaders.delete(address);
			this.#completeAddresses.delete(address);
		}
		syncing = false;
		if (coverageChanged) {
			this.#relatedCoverage = nextCoverage;
		}
		this.#relatedEventsComplete = current.size > 0 && this.#completeAddresses.size === current.size;
	}

	#onVisibility = () => {
		if (document.visibilityState === 'visible') this.#scheduleRebuild();
	};

	#scheduleRebuild() {
		if (!this.#initialized) return;
		this.#rebuildVersion++;
		this.#rebuildPending = true;
		this.#stale = true;
		projectionRegistry.remove('home');
		const now = Date.now();
		if (this.#rebuildFirstScheduledAt === null) {
			this.#rebuildFirstScheduledAt = now;
		}
		const elapsed = now - this.#rebuildFirstScheduledAt;
		const delay =
			elapsed >= MAX_REBUILD_COALESCE_MS ? 0 : Math.min(100, MAX_REBUILD_COALESCE_MS - elapsed);
		if (this.#rebuildTimer) clearTimeout(this.#rebuildTimer);
		this.#rebuildTimer = setTimeout(() => {
			this.#rebuildTimer = null;
			this.#rebuildFirstScheduledAt = null;
			void this.#drainRebuild();
		}, delay);
	}

	async #drainRebuild() {
		if (this.#rebuilding || !this.#initialized || !this.#rebuildPending) return;
		this.#rebuilding = true;
		this.#rebuildPending = false;
		const version = this.#rebuildVersion;
		try {
			await this.#rebuild(version);
		} catch {
			if (version === this.#rebuildVersion) this.#error = 'Financial verification unavailable';
		} finally {
			this.#rebuilding = false;
			if (this.#initialized && this.#rebuildPending && !this.#rebuildTimer)
				void this.#drainRebuild();
		}
	}

	async #rebuild(version: number) {
		const events = this.#events;
		const trackedBounties = this.#trackedBountyEvents();
		const { buildGlobalProofOwnership, verifyPayoutsForBounty, verifyPledgesForBounty } =
			await import('$lib/cashu/financial-verifier');
		if (version !== this.#rebuildVersion) return;
		const globalPledges = PROOF_CLAIM_AUTHORIZATION_AVAILABLE
			? events.pledges.map(parsePledge).filter((item) => item !== null)
			: [];
		const globalPayouts = PROOF_CLAIM_AUTHORIZATION_AVAILABLE
			? events.payouts.map((event) => parsePayout(event)).filter((item) => item !== null)
			: [];
		const globalProofOwners = await buildGlobalProofOwnership(globalPledges, globalPayouts);
		if (version !== this.#rebuildVersion) return;

		// Pre-index related events by 'a' tag in O(E * T) once instead of O(B * E * T) per bounty.
		const pledgesByAddress = indexEventsByAddress(events.pledges);
		const solutionsByAddress = indexEventsByAddress(events.solutions);
		const votesByAddress = indexEventsByAddress(events.votes);
		const payoutsByAddress = indexEventsByAddress(events.payouts);
		const retractionsByAddress = indexEventsByAddress(events.retractions);
		const globalComplete = PROOF_CLAIM_AUTHORIZATION_AVAILABLE
			? this.#globalProofSetComplete
			: true;

		const projectBounty = async (event: NostrEvent) => {
			const summary = parseBountySummary(event);
			if (!summary) return null;
			const address = `${BOUNTY_KIND}:${summary.pubkey}:${summary.dTag}`;
			const bountyPledges = pledgesByAddress.get(address) ?? [];
			const bountySolutions = solutionsByAddress.get(address) ?? [];
			const bountyVotes = votesByAddress.get(address) ?? [];
			const bountyPayouts = payoutsByAddress.get(address) ?? [];
			const bountyRetractions = retractionsByAddress.get(address) ?? [];
			const detail = parseBountyDetail(
				event,
				bountyPledges,
				bountySolutions,
				bountyVotes,
				bountyPayouts,
				[],
				bountyRetractions
			);
			if (!detail) return null;
			const retractions = bountyRetractions
				.map(parseRetraction)
				.filter((item): item is Retraction => item !== null);
			const [pledgeVerifications, payoutTokenVerifications] = await Promise.all([
				verifyPledgesForBounty(
					detail,
					detail.pledges,
					undefined,
					isConfiguredMint(detail.mintUrl, getDefaultMint())
				),
				verifyPayoutsForBounty(
					detail,
					detail.payouts,
					undefined,
					isConfiguredMint(detail.mintUrl, getDefaultMint())
				)
			]);
			const projected = projectFinancialState({
				bounty: detail,
				pledges: detail.pledges,
				pledgeVerifications,
				solutions: detail.solutions,
				votes: [...detail.votesBySolution.values()].flat(),
				payouts: detail.payouts,
				payoutTokenVerifications,
				retractions,
				// Per-bounty completeness so one truncated bounty cannot invalidate unrelated bounties.
				relatedEventsComplete: this.#completeAddresses.has(address),
				globalProofOwners,
				globalProofSetComplete: globalComplete,
				now: Math.floor(Date.now() / 1000)
			});
			const projection = projected.financialDataComplete
				? projected
				: incompleteProjection(projected);
			return {
				summary: {
					...summary,
					totalPledged: projection.validatedFunding,
					solutionCount: projection.solutions.length,
					status: projection.status
				} satisfies BountySummary,
				projection
			};
		};
		// Bound per-feed work too: never fan out verification over every bounty.
		const projected = [];
		for (const event of trackedBounties) {
			if (version !== this.#rebuildVersion) return;
			projected.push(await projectBounty(event));
		}
		if (version !== this.#rebuildVersion) return;
		const items = projected.filter((item): item is NonNullable<typeof item> => item !== null);
		this.#bounties = items.map((item) => item.summary);
		this.#stale = !(this.#relatedEventsComplete && globalComplete);
		projectionRegistry.replace(
			'home',
			items.map((item) => item.projection)
		);
		this.#loading = false;
		this.#error = null;
		this.#scheduleFreshnessRefresh(items.map((item) => item.summary));
		if (this.#loadingTimer) {
			clearTimeout(this.#loadingTimer);
			this.#loadingTimer = null;
		}
	}

	#scheduleFreshnessRefresh(items: readonly BountySummary[]): void {
		if (this.#freshnessTimer) clearTimeout(this.#freshnessTimer);
		const nowMs = Date.now();
		const transitions = items.flatMap((item) =>
			item.deadline && item.deadline * 1000 > nowMs ? [item.deadline * 1000] : []
		);
		transitions.push(nowMs + 5 * 60 * 1000);
		const delay = Math.max(100, Math.min(...transitions) - nowMs + 25);
		this.#freshnessTimer = setTimeout(() => this.#scheduleRebuild(), delay);
	}

	get items(): BountySummary[] {
		return this.#bounties;
	}

	get loading(): boolean {
		return this.#loading;
	}

	get error(): string | null {
		return this.#error;
	}

	get stale(): boolean {
		return this.#stale;
	}

	get coverage() {
		return { related: this.#relatedCoverage, global: this.#globalCoverage };
	}

	get popular(): BountySummary[] {
		return [...this.#bounties].sort((left, right) => right.totalPledged - left.totalPledged);
	}

	destroy() {
		this.#initialized = false;
		this.#loadGeneration++;
		this.#rebuildPending = false;
		this.#relatedLoaderTokens.clear();
		this.#globalCoverage = null;
		this.#relatedCoverage = {};
		this.#rebuildVersion++;
		this.#eventSub?.unsubscribe();
		this.#eventSub = null;
		this.#bountyLoader?.unsubscribe();
		this.#bountyLoader = null;
		this.#globalProofLoader?.unsubscribe();
		this.#globalProofLoader = null;
		for (const loader of this.#relatedLoaders.values()) loader.unsubscribe();
		this.#relatedLoaders.clear();
		if (this.#loadingTimer) clearTimeout(this.#loadingTimer);
		if (this.#rebuildTimer) clearTimeout(this.#rebuildTimer);
		if (this.#freshnessTimer) clearTimeout(this.#freshnessTimer);
		this.#loadingTimer = null;
		this.#rebuildTimer = null;
		this.#rebuildFirstScheduledAt = null;
		this.#freshnessTimer = null;
		this.#initialized = false;
		this.#relatedEventsComplete = false;
		this.#globalProofSetComplete = false;
		this.#activeAddresses.clear();
		this.#completeAddresses.clear();
		this.#relaysStarted = false;
		this.#stale = false;
		this.#error = null;
		if (typeof document !== 'undefined')
			document.removeEventListener('visibilitychange', this.#onVisibility);
		projectionRegistry.remove('home');
	}
}

export const bountyList = new BountyListStore();
