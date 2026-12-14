import { timer, type Subscription } from 'rxjs';
import { filter as rxFilter, take, takeUntil, takeWhile } from 'rxjs/operators';
import type { NostrEvent } from 'nostr-tools';
import type { BountySummary } from '$lib/bounty/types';
import { loadCachedEvents } from '$lib/nostr/cache';
import { eventStore } from '$lib/nostr/event-store';
import { validateIncomingEvent } from '$lib/nostr/event-validator';
import { pool } from '$lib/nostr/relay-pool';
import { onlyEvents } from 'applesauce-relay';
import { parseBountySummary } from '$lib/bounty/helpers';
import { searchBountiesFilter } from '$lib/bounty/filters';
import { getSearchRelay } from '$lib/utils/env';
import { BOUNTY_KIND } from '$lib/bounty/kinds';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

/** Timeout in ms for the NIP-50 relay enhancement */
const SEARCH_RELAY_TIMEOUT = 5_000;

/**
 * Reactive search store using Svelte 5 runes.
 *
 * Local-first: immediately searches the in-memory EventStore, hydrates verified
 * cached events, then enhances with NIP-50 relay results when they arrive.
 */
export class SearchStore {
	#results = $state<BountySummary[]>([]);
	#loading = $state(false);
	#error = $state<string | null>(null);
	#query = $state('');
	#relaySubscription: Subscription | null = null;
	#searchVersion = 0;

	/** Current search results */
	get results(): BountySummary[] {
		return this.#results;
	}

	/** Whether a relay search is in progress (local results already shown) */
	get loading(): boolean {
		return this.#loading;
	}

	/** Error message from the last search, if any */
	get error(): string | null {
		return this.#error;
	}

	/** The current search query */
	get query(): string {
		return this.#query;
	}

	/**
	 * Execute a search query with local-first strategy.
	 *
	 * 1. Immediately searches the local EventStore (instant)
	 * 2. Hydrates and searches verified IndexedDB events
	 * 3. Fires off a NIP-50 relay search in parallel
	 * 4. Merges relay results as they arrive (deduped by event id)
	 */
	search(query: string): void {
		this.#cancelRelaySubscription();
		const version = ++this.#searchVersion;
		this.#query = query;

		const trimmed = query.trim();
		if (!trimmed) {
			this.#results = [];
			this.#loading = false;
			this.#error = null;
			return;
		}

		this.#error = null;

		// 1. Instant local search
		this.#localSearch(trimmed);

		// 2. Hydrate verified IndexedDB events without blocking local or relay results
		void this.#cachedSearch(trimmed, version);

		// 3. Async relay enhancement
		this.#relaySearch(trimmed);
	}

	async #cachedSearch(query: string, version: number): Promise<void> {
		try {
			await loadCachedEvents([{ kinds: [BOUNTY_KIND] }]);
			if (version === this.#searchVersion) this.#localSearch(query, true);
		} catch {
			// IndexedDB may be unavailable; in-memory and relay search remain usable.
		}
	}

	/**
	 * Synchronous client-side search: filter EventStore bounty events by
	 * case-insensitive substring match on title and tags.
	 * Results appear immediately.
	 */
	#localSearch(query: string, merge = false): void {
		const lowerQuery = query.toLowerCase();

		eventStore
			.timeline({ kinds: [BOUNTY_KIND] })
			.pipe(take(1))
			.subscribe({
				next: (events: NostrEvent[]) => {
					const summaries = events
						.map(parseBountySummary)
						.filter((s): s is BountySummary => s !== null);

					const matches = summaries.filter((item) => {
						const titleMatch = item.title.toLowerCase().includes(lowerQuery);
						const tagMatch = item.tags.some((tag) => tag.toLowerCase().includes(lowerQuery));
						return titleMatch || tagMatch;
					});
					this.#results = merge ? this.#mergeResults(this.#results, matches) : matches;
				}
			});
	}

	/**
	 * Async NIP-50 relay search. Bounded by EOSE, an overall wall-clock deadline,
	 * kind verification, and a hard result cap — never admits untrusted search-relay
	 * events into the shared financial EventStore residency budget.
	 */
	#relaySearch(query: string): void {
		const filter = searchBountiesFilter(query);
		const maxResults = Math.min(filter.limit ?? 50, SECURITY_LIMITS.maxQueryEvents);
		const searchRelayUrl = getSearchRelay();

		this.#loading = true;

		try {
			const relay = pool.relay(searchRelayUrl);
			let seenRaw = 0;

			this.#relaySubscription = relay
				.subscription(filter)
				.pipe(
					takeWhile((message) => message !== 'EOSE'),
					onlyEvents(),
					takeWhile(() => ++seenRaw <= maxResults),
					rxFilter((event): event is NostrEvent => {
						if (!event || typeof event !== 'object') return false;
						if ((event as NostrEvent).kind !== BOUNTY_KIND) return false;
						return validateIncomingEvent(event).valid;
					}),
					takeUntil(timer(SEARCH_RELAY_TIMEOUT))
				)
				.subscribe({
					next: (event: NostrEvent) => {
						const summary = parseBountySummary(event);
						if (summary) this.#results = this.#mergeResults(this.#results, [summary]);
					},
					error: () => {
						// Local and any relay results already received remain visible.
						this.#loading = false;
					},
					complete: () => {
						this.#loading = false;
					}
				});
		} catch {
			// pool.relay() can throw if the URL is invalid — local results already shown
			this.#loading = false;
		}
	}

	#mergeResults(current: BountySummary[], incoming: BountySummary[]): BountySummary[] {
		if (incoming.length === 0) return current;
		const byAddress = new Map<string, BountySummary>();
		for (const item of current) {
			byAddress.set(`${BOUNTY_KIND}:${item.pubkey}:${item.dTag}`, item);
		}
		let changed = false;
		for (const item of incoming) {
			const key = `${BOUNTY_KIND}:${item.pubkey}:${item.dTag}`;
			const existing = byAddress.get(key);
			if (
				!existing ||
				item.createdAt > existing.createdAt ||
				(item.createdAt === existing.createdAt && item.id < existing.id)
			) {
				byAddress.set(key, item);
				changed = true;
			}
		}
		return changed ? [...byAddress.values()] : current;
	}

	/** Cancel any in-flight relay subscription */
	#cancelRelaySubscription(): void {
		this.#relaySubscription?.unsubscribe();
		this.#relaySubscription = null;
	}

	/** Reset all state to initial values */
	clear(): void {
		this.#cancelRelaySubscription();
		this.#searchVersion++;
		this.#results = [];
		this.#loading = false;
		this.#error = null;
		this.#query = '';
	}

	/** Clean up subscriptions — call when the store is no longer needed */
	destroy(): void {
		this.clear();
	}
}

/** Create an isolated SearchStore instance */
export function createSearchStore(): SearchStore {
	return new SearchStore();
}

/** Singleton search store */
export const searchStore = new SearchStore();
