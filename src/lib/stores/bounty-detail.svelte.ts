import type { Subscription } from 'rxjs';
import { combineLatest } from 'rxjs';
import type { NostrEvent } from 'nostr-tools';
import type { BountyDetail, FinancialProjection, Retraction } from '$lib/bounty/types';
import { eventStore } from '$lib/nostr/event-store';
import { parseBountyDetail } from '$lib/bounty/helpers';
import {
	PLEDGE_KIND,
	SOLUTION_KIND,
	VOTE_KIND,
	PAYOUT_KIND,
	RETRACTION_KIND
} from '$lib/bounty/kinds';
import { parseRetraction } from '$lib/bounty/helpers';
import { getDefaultMint, getDefaultRelays } from '$lib/utils/env';
import { createProfileLoader } from '$lib/nostr/loaders/profile-loader';
import { createBountyLoader } from '$lib/nostr/loaders/bounty-loader';
import { mergeRelayHints } from '$lib/nostr/relay-hints';
import { detectSpentUnretractedPledges } from '$lib/cashu/pledge-monitor.svelte';
import { parsePayout, parsePledge } from '$lib/bounty/helpers';
import {
	createGlobalProofOwnershipLoader,
	createRelatedEventsLoader,
	type FinancialCoverage
} from '$lib/nostr/loaders/related-events-loader';
import {
	buildGlobalProofOwnership,
	verifyPayoutsForBounty,
	verifyPledgesForBounty
} from '$lib/cashu/financial-verifier';
import { projectFinancialState } from '$lib/bounty/financial-state';
import { projectionRegistry } from '$lib/stores/projections.svelte';
import { loadCachedEvents } from '$lib/nostr/cache';
import { isConfiguredMint, normalizePublicHttpsUrl } from '$lib/utils/network-policy';
import { incompleteProjection } from '$lib/nostr/financial-coverage';
import { createMintAccess, revokeMintAccess, type MintAccess } from '$lib/cashu/mint-access';
import { PROOF_CLAIM_AUTHORIZATION_AVAILABLE } from '$lib/cashu/proof-claim-policy';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

const MAX_REBUILD_COALESCE_MS = 1_000;

/**
 * Reactive store for a single bounty's full detail.
 * Subscribes to multiple EventStore timelines and composes them
 * into a single BountyDetail object.
 */
export class BountyDetailStore {
	#bounty = $state<BountyDetail | null>(null);
	#projection = $state<FinancialProjection | null>(null);
	#loading = $state(true);
	#error = $state<string | null>(null);
	#retractions = $state<Retraction[]>([]);
	#retractedPledgeIds = $state<Set<string>>(new Set());
	/** Pledge IDs whose tokens are spent at the mint but have no retraction event yet */
	#spentPledgeIds = $state<Set<string>>(new Set());
	#combinedSub: Subscription | null = null;
	#relaySubs: Array<{ unsubscribe(): void }> = [];
	#spentCheckTimer: ReturnType<typeof setTimeout> | null = null;
	#spentCheckController: AbortController | null = null;
	#loadingTimer: ReturnType<typeof setTimeout> | null = null;
	#freshnessTimer: ReturnType<typeof setTimeout> | null = null;
	#relatedEventsComplete = $state(false);
	#globalProofSetComplete = $state(false);
	#relatedCoverage = $state<FinancialCoverage | null>(null);
	#globalCoverage = $state<FinancialCoverage | null>(null);
	#rebuildTimer: ReturnType<typeof setTimeout> | null = null;
	#rebuildFirstScheduledAt: number | null = null;
	#rebuilding = false;
	#rebuildPending = false;
	#active = false;
	#rebuildVersion = 0;
	#loadGeneration = 0;
	#stale = $state(false);
	#consentedMint: string | null = null;
	#unknownMintNeedsConsent = $state(false);
	#events: {
		bounty?: NostrEvent;
		pledges: NostrEvent[];
		solutions: NostrEvent[];
		votes: NostrEvent[];
		payouts: NostrEvent[];
		retractions: NostrEvent[];
		globalPledges: NostrEvent[];
		globalPayouts: NostrEvent[];
	} = {
		pledges: [],
		solutions: [],
		votes: [],
		payouts: [],
		retractions: [],
		globalPledges: [],
		globalPayouts: []
	};

	/** The full bounty detail, or null if not loaded */
	get bounty(): BountyDetail | null {
		return this.#bounty;
	}

	get projection(): FinancialProjection | null {
		return this.#projection;
	}

	get relatedEventsComplete(): boolean {
		return this.#relatedEventsComplete;
	}

	get coverage() {
		return { related: this.#relatedCoverage, global: this.#globalCoverage };
	}

	get stale(): boolean {
		return this.#stale;
	}

	get unknownMintNeedsConsent(): boolean {
		return this.#unknownMintNeedsConsent;
	}

	grantMintConsent(): void {
		// A stale displayed bounty must not grant consent to its replacement.
		if (!this.#active || this.#events.bounty?.id !== this.#bounty?.event.id) return;
		const mint = this.#bounty?.mintUrl && normalizePublicHttpsUrl(this.#bounty.mintUrl);
		if (!mint) return;
		this.#consentedMint = mint;
		this.#unknownMintNeedsConsent = false;
		this.#scheduleRebuild();
	}

	/** Whether the initial load is still in progress */
	get loading(): boolean {
		return this.#loading;
	}

	/** Error message if loading failed */
	get error(): string | null {
		return this.#error;
	}

	/** Parsed retraction events for this bounty */
	get retractions(): Retraction[] {
		return this.#retractions;
	}

	/** Set of pledge event IDs that have been retracted */
	get retractedPledgeIds(): Set<string> {
		return this.#retractedPledgeIds;
	}

	/** Set of pledge IDs whose tokens are spent but no retraction exists */
	get spentPledgeIds(): Set<string> {
		return this.#spentPledgeIds;
	}

	/**
	 * Load a bounty and all related events.
	 * Cleans up any previous subscriptions first.
	 */
	load(
		bountyAddress: string,
		kind: number,
		pubkey: string,
		dTag: string,
		relayHints: readonly string[] = []
	) {
		this.destroy();
		this.#active = true;
		this.#loading = true;
		this.#error = null;
		this.#relatedEventsComplete = false;
		this.#globalProofSetComplete = false;
		this.#consentedMint = null;
		this.#unknownMintNeedsConsent = false;
		if (typeof document !== 'undefined')
			document.addEventListener('visibilitychange', this.#onVisibility);

		// Safety timeout: stop showing spinner after 8s even if no data arrives.
		// This gives relays ample time to respond while avoiding infinite loading.
		this.#loadingTimer = setTimeout(() => {
			this.#loading = false;
		}, 8000);

		// Subscribe to EventStore timelines for all related event kinds
		const bounty$ = eventStore.replaceable(kind, pubkey, dTag);
		const pledges$ = eventStore.timeline({ kinds: [PLEDGE_KIND], '#a': [bountyAddress] });
		const solutions$ = eventStore.timeline({ kinds: [SOLUTION_KIND], '#a': [bountyAddress] });
		const votes$ = eventStore.timeline({ kinds: [VOTE_KIND], '#a': [bountyAddress] });
		const payouts$ = eventStore.timeline({ kinds: [PAYOUT_KIND], '#a': [bountyAddress] });
		const retractions$ = eventStore.timeline({ kinds: [RETRACTION_KIND], '#a': [bountyAddress] });
		const globalPledges$ = eventStore.timeline({ kinds: [PLEDGE_KIND] });
		const globalPayouts$ = eventStore.timeline({ kinds: [PAYOUT_KIND] });

		this.#combinedSub = combineLatest([
			bounty$,
			pledges$,
			solutions$,
			votes$,
			payouts$,
			retractions$,
			globalPledges$,
			globalPayouts$
		]).subscribe({
			next: ([
				bountyEvent,
				pledgeEvents,
				solutionEvents,
				voteEvents,
				payoutEvents,
				retractionEvents,
				globalPledgeEvents,
				globalPayoutEvents
			]: [
				NostrEvent | undefined,
				NostrEvent[],
				NostrEvent[],
				NostrEvent[],
				NostrEvent[],
				NostrEvent[],
				NostrEvent[],
				NostrEvent[]
			]) => {
				const previousMint = this.#events.bounty?.tags.find((tag) => tag[0] === 'mint')?.[1];
				const nextMint = bountyEvent?.tags.find((tag) => tag[0] === 'mint')?.[1];
				if (previousMint !== nextMint) this.#consentedMint = null;
				this.#events = {
					bounty: bountyEvent,
					pledges: pledgeEvents,
					solutions: solutionEvents,
					votes: voteEvents,
					payouts: payoutEvents,
					retractions: retractionEvents,
					globalPledges: globalPledgeEvents,
					globalPayouts: globalPayoutEvents
				};
				this.#scheduleRebuild();
				// Don't set loading=false here — wait for bountyEvent or timeout
			},
			error: (err: unknown) => {
				this.#cancelSpentCheck();
				this.#error = err instanceof Error ? err.message : 'Failed to load bounty details';
				this.#loading = false;
			}
		});

		const relayUrls = mergeRelayHints(getDefaultRelays(), relayHints);
		const generation = this.#loadGeneration;
		void this.#hydrateAndStartRelays(generation, bountyAddress, kind, pubkey, dTag, relayUrls);
	}

	async #hydrateAndStartRelays(
		generation: number,
		bountyAddress: string,
		kind: number,
		pubkey: string,
		dTag: string,
		relayUrls: readonly string[]
	) {
		try {
			await loadCachedEvents([
				{ kinds: [kind], authors: [pubkey], '#d': [dTag] },
				{
					kinds: [PLEDGE_KIND, SOLUTION_KIND, VOTE_KIND, PAYOUT_KIND, RETRACTION_KIND],
					'#a': [bountyAddress]
				}
			]);
			if (generation !== this.#loadGeneration) return;
			this.#stale = this.#events.bounty !== undefined;
			// Render cached content without waiting for relay EOSE, which offline
			// never arrives. Financial authority remains withdrawn via #stale.
			if (this.#events.bounty) this.#scheduleRebuild();
		} catch {
			// Relay loading remains available when IndexedDB is unavailable.
		}
		if (generation !== this.#loadGeneration) return;
		this.#relaySubs.push(
			createRelatedEventsLoader(bountyAddress, relayUrls, (coverage) => {
				if (generation !== this.#loadGeneration) return;
				this.#relatedCoverage = coverage;
				this.#relatedEventsComplete = coverage.ready;
				this.#scheduleRebuild();
			})
		);
		this.#relaySubs.push(createBountyLoader(kind, pubkey, dTag, relayUrls));
		if (PROOF_CLAIM_AUTHORIZATION_AVAILABLE) {
			this.#relaySubs.push(
				createGlobalProofOwnershipLoader(relayUrls, (coverage) => {
					if (generation !== this.#loadGeneration) return;
					this.#globalCoverage = coverage;
					this.#globalProofSetComplete = coverage.ready;
					this.#scheduleRebuild();
				})
			);
		} else {
			// buildGlobalProofOwnership is a no-op while F2 claim authorization is unavailable.
			this.#globalProofSetComplete = true;
		}
		this.#relaySubs.push(createProfileLoader([pubkey]));
	}

	#scheduleRebuild() {
		if (!this.#active) return;
		this.#rebuildVersion++;
		this.#cancelSpentCheck();
		this.#spentPledgeIds = new Set();
		// Withdraw authority before any async work. Cached content remains visible.
		if (this.#projection) projectionRegistry.remove(`detail:${this.#projection.bountyAddress}`);
		if (this.#projection) this.#projection = incompleteProjection(this.#projection);
		this.#stale = true;
		this.#rebuildPending = true;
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
		if (this.#rebuilding || !this.#active || !this.#rebuildPending) return;
		this.#rebuilding = true;
		this.#rebuildPending = false;
		const version = this.#rebuildVersion;
		try {
			await this.#rebuild(version);
		} catch {
			if (version === this.#rebuildVersion) this.#error = 'Financial verification unavailable';
		} finally {
			this.#rebuilding = false;
			if (this.#active && this.#rebuildPending && !this.#rebuildTimer) void this.#drainRebuild();
		}
	}

	async #rebuild(version: number) {
		const events = this.#events;
		if (!events.bounty) return;
		const detail = parseBountyDetail(
			events.bounty,
			events.pledges,
			events.solutions,
			events.votes,
			events.payouts,
			[],
			events.retractions
		);
		if (!detail) return;
		const retractions = events.retractions
			.map(parseRetraction)
			.filter((item): item is Retraction => item !== null);
		const votes = [...detail.votesBySolution.values()].flat();
		const globalPledges = PROOF_CLAIM_AUTHORIZATION_AVAILABLE
			? events.globalPledges
					.map(parsePledge)
					.filter((item): item is NonNullable<typeof item> => item !== null)
			: [];
		const globalPayouts = PROOF_CLAIM_AUTHORIZATION_AVAILABLE
			? events.globalPayouts
					.map((event) => parsePayout(event))
					.filter((item): item is NonNullable<typeof item> => item !== null)
			: [];
		const globalProofOwners = await buildGlobalProofOwnership(globalPledges, globalPayouts);
		if (version !== this.#rebuildVersion) return;
		const configuredMint = isConfiguredMint(detail.mintUrl, getDefaultMint());
		const publicMint = detail.mintUrl ? normalizePublicHttpsUrl(detail.mintUrl) : null;
		const consented = publicMint !== null && publicMint === this.#consentedMint;
		const allowMintContact = configuredMint || consented;
		this.#unknownMintNeedsConsent = publicMint !== null && !configuredMint && !consented;
		const [pledgeVerifications, payoutTokenVerifications] = await Promise.all([
			verifyPledgesForBounty(detail, detail.pledges, undefined, allowMintContact),
			verifyPayoutsForBounty(detail, detail.payouts, undefined, allowMintContact)
		]);
		if (version !== this.#rebuildVersion) return;
		const now = Math.floor(Date.now() / 1000);
		const globalComplete = PROOF_CLAIM_AUTHORIZATION_AVAILABLE
			? this.#globalProofSetComplete
			: true;
		const projected = projectFinancialState({
			bounty: detail,
			pledges: detail.pledges,
			pledgeVerifications,
			solutions: detail.solutions,
			votes,
			payouts: detail.payouts,
			payoutTokenVerifications,
			retractions,
			relatedEventsComplete: this.#relatedEventsComplete,
			globalProofOwners,
			globalProofSetComplete: globalComplete,
			now
		});
		const projection = projected.financialDataComplete
			? projected
			: incompleteProjection(projected);
		this.#projection = projection;
		this.#stale = !projection.financialDataComplete;
		projectionRegistry.replace(`detail:${projection.bountyAddress}`, [projection]);
		this.#retractions = [...projection.authorizedRetractions];
		this.#retractedPledgeIds = new Set(
			projection.authorizedRetractions
				.filter((item) => item.type === 'pledge' && item.pledgeEventId)
				.map((item) => item.pledgeEventId as string)
		);
		this.#bounty = {
			...detail,
			status: projection.status,
			totalPledged: projection.validatedFunding,
			solutionCount: projection.solutions.length,
			payouts: [...projection.validPayouts]
		};
		this.#loading = false;
		this.#error = null;
		this.#scheduleFreshnessRefresh(detail.deadline);
		if (this.#loadingTimer) {
			clearTimeout(this.#loadingTimer);
			this.#loadingTimer = null;
		}
		if (
			allowMintContact &&
			PROOF_CLAIM_AUTHORIZATION_AVAILABLE &&
			projection.activePledges.length > 0
		) {
			this.#scheduleSpentCheck(
				projection.activePledges.map((pledge) => pledge.event),
				[...projection.authorizedRetractions],
				detail.mintUrl ?? ''
			);
		}
	}

	#scheduleFreshnessRefresh(deadline: number | null): void {
		if (this.#freshnessTimer) clearTimeout(this.#freshnessTimer);
		const nowMs = Date.now();
		const nextVerification = nowMs + 5 * 60 * 1000;
		const nextDeadline = deadline && deadline * 1000 > nowMs ? deadline * 1000 : nextVerification;
		this.#freshnessTimer = setTimeout(
			() => this.#scheduleRebuild(),
			Math.max(100, Math.min(nextVerification, nextDeadline) - nowMs + 25)
		);
	}

	#onVisibility = () => {
		if (document.visibilityState === 'visible') this.#scheduleRebuild();
	};

	#cancelSpentCheck(): void {
		if (this.#spentCheckTimer) clearTimeout(this.#spentCheckTimer);
		this.#spentCheckTimer = null;
		this.#spentCheckController?.abort();
		this.#spentCheckController = null;
	}

	/**
	 * Schedule a spent-pledge check against the Cashu mint.
	 * Debounced to avoid hammering the mint on every EventStore update.
	 * Results are advisory and only apply to the exact projection revision checked.
	 */
	#scheduleSpentCheck(pledgeEvents: NostrEvent[], retractions: Retraction[], allowedMint: string) {
		this.#cancelSpentCheck();
		const controller = new AbortController();
		this.#spentCheckController = controller;
		const generation = this.#loadGeneration;
		const version = this.#rebuildVersion;

		this.#spentCheckTimer = setTimeout(async () => {
			this.#spentCheckTimer = null;
			let access: MintAccess | undefined;
			try {
				if (controller.signal.aborted || !this.#active || version !== this.#rebuildVersion) return;
				if (pledgeEvents.length > SECURITY_LIMITS.maxFinancialClaims) return;
				const publicMint = normalizePublicHttpsUrl(allowedMint);
				access = createMintAccess({
					expectedMint: allowedMint,
					allowMintContact:
						isConfiguredMint(allowedMint, getDefaultMint()) ||
						(publicMint !== null && publicMint === this.#consentedMint)
				});
				const pledges = pledgeEvents
					.map(parsePledge)
					.filter(
						(p): p is NonNullable<typeof p> =>
							p !== null && normalizePublicHttpsUrl(p.mintUrl) === publicMint
					);
				const spentIds = await detectSpentUnretractedPledges(pledges, retractions, {
					signal: controller.signal,
					access
				});
				if (
					controller.signal.aborted ||
					!this.#active ||
					generation !== this.#loadGeneration ||
					version !== this.#rebuildVersion
				)
					return;
				this.#spentPledgeIds = new Set(spentIds);
			} catch {
				// Advisory mint failures must not escape an asynchronous timer callback.
			} finally {
				// Always revoke this scan's MintAccess capability immediately; mint.ts
				// assertAnyCallerAuthorized() keeps shared loads running if another caller holds access.
				if (access) revokeMintAccess(access);
				if (this.#spentCheckController === controller) this.#spentCheckController = null;
			}

			// Never infer reclaim from spend state; release consumes the same proofs.
		}, 3000); // 3s debounce after data settles
	}

	/** Clean up all subscriptions */
	destroy() {
		this.#active = false;
		this.#cancelSpentCheck();
		this.#consentedMint = null;
		this.#rebuildPending = false;
		if (this.#rebuildTimer) clearTimeout(this.#rebuildTimer);
		this.#rebuildTimer = null;
		this.#rebuildFirstScheduledAt = null;
		this.#relatedCoverage = null;
		this.#globalCoverage = null;
		this.#loadGeneration++;
		this.#rebuildVersion++;
		if (this.#projection) projectionRegistry.remove(`detail:${this.#projection.bountyAddress}`);
		this.#combinedSub?.unsubscribe();
		this.#combinedSub = null;
		if (this.#loadingTimer) {
			clearTimeout(this.#loadingTimer);
			this.#loadingTimer = null;
		}
		if (this.#freshnessTimer) {
			clearTimeout(this.#freshnessTimer);
			this.#freshnessTimer = null;
		}
		for (const sub of this.#relaySubs) {
			sub.unsubscribe();
		}
		this.#relaySubs = [];
		this.#projection = null;
		this.#bounty = null;
		this.#retractions = [];
		this.#retractedPledgeIds = new Set();
		this.#spentPledgeIds = new Set();
		this.#unknownMintNeedsConsent = false;
		this.#relatedEventsComplete = false;
		this.#globalProofSetComplete = false;
		this.#stale = false;
		this.#error = null;
		this.#events = {
			pledges: [],
			solutions: [],
			votes: [],
			payouts: [],
			retractions: [],
			globalPledges: [],
			globalPayouts: []
		};
		if (typeof document !== 'undefined')
			document.removeEventListener('visibilitychange', this.#onVisibility);
	}
}
