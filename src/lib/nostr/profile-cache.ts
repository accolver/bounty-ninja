import type { NostrEvent } from 'nostr-tools';
import { eventStore } from './event-store';
import { loadCachedEvents } from './cache';
import { pool } from './relay-pool';
import { ingestEventsFrom } from './event-ingestion';
import { onlyEvents } from 'applesauce-relay';
import { onlyBoundedMatchingEvents } from './valid-events';
import { getDefaultRelays } from '$lib/utils/env';
import { takeWhile, type Subscription } from 'rxjs';

/** Parsed Kind 0 content */
export interface ProfileContent {
	name?: string;
	display_name?: string;
	picture?: string;
	nip05?: string;
	about?: string;
	banner?: string;
	lud06?: string;
	lud16?: string;
	[key: string]: unknown;
}

export interface CachedProfile {
	event: NostrEvent;
	parsed: ProfileContent;
	fetchedAt: number;
}

const MAX_PROFILES = 500;
const MAX_BATCH_AUTHORS = 100;
const MAX_BATCH_QUEUE_SIZE = MAX_PROFILES;
const MAX_CONCURRENT_CHUNKS = 3;
const L2_COALESCE_MS = 16;
const FRESH_MS = 15 * 60 * 1000; // 15 min

/** LRU map: pubkey → CachedProfile. Oldest entries evicted when over MAX_PROFILES. */
const profileMap = new Map<string, CachedProfile>();

/** Track in-flight relay fetch/revalidation to avoid duplicates */
const loadingFromRelays = new Set<string>();

/** Track active subscriptions and generation so clearProfileCache cancels in-flight work */
let cacheGeneration = 0;
const activeCleanups = new Set<() => void>();

/** Track in-flight L3 relay batch queue (bounded) */
let batchTimer: ReturnType<typeof setTimeout> | null = null;
const batchQueue = new Set<string>();

/** Track in-flight L2 IndexedDB lookup coalescing (bounded & deduplicated) */
interface PendingL2Entry {
	promise: Promise<CachedProfile | null>;
	resolve: (value: CachedProfile | null) => void;
	cancelled: boolean;
}
let l2BatchTimer: ReturnType<typeof setTimeout> | null = null;
const pendingL2 = new Map<string, PendingL2Entry>();
const queuedL2Pubkeys = new Set<string>();

function parseProfileContent(content: string): ProfileContent {
	try {
		const parsed: unknown = JSON.parse(content);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return parsed as ProfileContent;
		}
		return {};
	} catch {
		return {};
	}
}

function shouldReplaceCachedProfile(
	existing: CachedProfile | undefined,
	incoming: NostrEvent
): boolean {
	if (!existing) return true;
	if (incoming.created_at > existing.event.created_at) return true;
	if (incoming.created_at < existing.event.created_at) return false;
	return incoming.id <= existing.event.id;
}

function addToLRU(pubkey: string, entry: CachedProfile): void {
	// Delete and re-insert to move to end (most recent)
	profileMap.delete(pubkey);
	profileMap.set(pubkey, entry);

	// Evict oldest if over limit
	if (profileMap.size > MAX_PROFILES) {
		const oldest = profileMap.keys().next().value;
		if (oldest) profileMap.delete(oldest);
	}
}

/**
 * Get a cached profile immediately. Returns null if not in cache.
 * Triggers bounded, coalesced background revalidation if stale (>15 min).
 * Also checks EventStore (L1) before returning null.
 */
export function getCachedProfile(pubkey: string): CachedProfile | null {
	// Check in-memory LRU first
	const cached = profileMap.get(pubkey);
	if (cached) {
		// Move to end (LRU touch)
		profileMap.delete(pubkey);
		profileMap.set(pubkey, cached);

		const age = Date.now() - cached.fetchedAt;
		if (age > FRESH_MS && !loadingFromRelays.has(pubkey)) {
			queueBatchLoad(pubkey);
		}
		return cached;
	}

	// Check EventStore (L1)
	const event = eventStore.getReplaceable(0, pubkey);
	if (event) {
		const entry: CachedProfile = {
			event,
			parsed: parseProfileContent(event.content),
			fetchedAt: Date.now() - FRESH_MS - 1 // Mark as needing revalidation
		};
		addToLRU(pubkey, entry);
		queueBatchLoad(pubkey);
		return entry;
	}

	return null;
}

async function flushL2Batch(): Promise<void> {
	l2BatchTimer = null;
	const pubkeys = [...queuedL2Pubkeys].slice(0, MAX_BATCH_AUTHORS);
	for (const pk of pubkeys) queuedL2Pubkeys.delete(pk);
	if (queuedL2Pubkeys.size > 0 && !l2BatchTimer) {
		l2BatchTimer = setTimeout(() => void flushL2Batch(), L2_COALESCE_MS);
	}
	if (pubkeys.length === 0) return;

	const generation = cacheGeneration;
	try {
		await loadCachedEvents([{ kinds: [0], authors: pubkeys }]);
	} catch {
		// Fall through to relay batch load when IDB fails
	}

	for (const pk of pubkeys) {
		const pending = pendingL2.get(pk);
		pendingL2.delete(pk);
		if (generation !== cacheGeneration || pending?.cancelled) {
			pending?.resolve(null);
			continue;
		}
		const event = eventStore.getReplaceable(0, pk);
		if (event && event.kind === 0 && event.pubkey === pk) {
			const entry: CachedProfile = {
				event,
				parsed: parseProfileContent(event.content),
				fetchedAt: Date.now() - FRESH_MS - 1 // needs revalidation
			};
			addToLRU(pk, entry);
			queueBatchLoad(pk);
			pending?.resolve(entry);
		} else {
			queueBatchLoad(pk);
			pending?.resolve(null);
		}
	}
}

/**
 * Load a profile with cache-first semantics and coalesced, deduplicated L2 IndexedDB lookups.
 * 1. Return cached immediately if available
 * 2. Coalesce and batch IndexedDB (L2) lookups into EventStore
 * 3. Queue bounded batch relay fetch (L3) if stale or missing
 */
export async function loadProfile(
	pubkey: string,
	signal?: AbortSignal
): Promise<CachedProfile | null> {
	if (signal?.aborted) return null;
	const cached = getCachedProfile(pubkey);
	if (cached) {
		return cached;
	}

	// Coalesce concurrent L2 lookups for the same pubkey
	const existing = pendingL2.get(pubkey);
	if (existing) {
		return existing.promise;
	}

	// Enforce upper bound on queued L2 lookups so hostile feeds cannot saturate IDB
	if (pendingL2.size >= MAX_BATCH_QUEUE_SIZE) {
		queueBatchLoad(pubkey);
		return null;
	}

	let resolveFn!: (value: CachedProfile | null) => void;
	const promise = new Promise<CachedProfile | null>((resolve) => {
		resolveFn = resolve;
	});
	const entry: PendingL2Entry = { promise, resolve: resolveFn, cancelled: false };
	pendingL2.set(pubkey, entry);
	queuedL2Pubkeys.add(pubkey);

	if (signal) {
		signal.addEventListener(
			'abort',
			() => {
				entry.cancelled = true;
				queuedL2Pubkeys.delete(pubkey);
				if (pendingL2.get(pubkey) === entry) {
					pendingL2.delete(pubkey);
					entry.resolve(null);
				}
			},
			{ once: true }
		);
	}

	if (!l2BatchTimer) {
		l2BatchTimer = setTimeout(() => void flushL2Batch(), L2_COALESCE_MS);
	}

	return promise;
}

/**
 * Queue a pubkey for bounded batch loading / revalidation. Coalesces calls within 50ms.
 */
function queueBatchLoad(pubkey: string): void {
	if (loadingFromRelays.has(pubkey)) return;
	if (!batchQueue.has(pubkey) && batchQueue.size >= MAX_BATCH_QUEUE_SIZE) return;
	batchQueue.add(pubkey);
	if (batchTimer) return;
	batchTimer = setTimeout(() => {
		const pubkeys = [...batchQueue];
		batchQueue.clear();
		batchTimer = null;
		if (pubkeys.length > 0) {
			executeBatchLoad(pubkeys);
		}
	}, 50);
}

/**
 * Batch-load profiles efficiently.
 * Groups pubkeys into bounded REQ chunks instead of N individual subscriptions.
 */
export function batchLoadProfiles(pubkeys: string[]): { unsubscribe(): void } {
	if (pubkeys.length === 0) return { unsubscribe() {} };

	// Filter out already-fresh profiles
	const needed = pubkeys.filter((pk) => {
		if (loadingFromRelays.has(pk)) return false;
		const cached = profileMap.get(pk);
		if (!cached) return true;
		return Date.now() - cached.fetchedAt > FRESH_MS;
	});

	if (needed.length === 0) return { unsubscribe() {} };

	return executeBatchLoad(needed);
}

function executeBatchLoad(pubkeys: string[]): { unsubscribe(): void } {
	const needed = [...new Set(pubkeys)]
		.filter((pubkey) => !loadingFromRelays.has(pubkey))
		.slice(0, MAX_BATCH_QUEUE_SIZE);
	if (needed.length === 0) return { unsubscribe() {} };
	const neededSet = new Set(needed);
	for (const pubkey of needed) loadingFromRelays.add(pubkey);

	const generation = cacheGeneration;
	const relayUrls = getDefaultRelays();
	const chunks: string[][] = [];
	for (let offset = 0; offset < needed.length; offset += MAX_BATCH_AUTHORS) {
		chunks.push(needed.slice(offset, offset + MAX_BATCH_AUTHORS));
	}

	const activeSubs = new Set<Subscription>();
	const timers = new Set<ReturnType<typeof setTimeout>>();
	let disposed = false;
	let nextChunkIndex = 0;
	let runningChunks = 0;

	const finishAll = () => {
		if (disposed) return;
		disposed = true;
		activeCleanups.delete(finishAll);
		for (const timer of timers) clearTimeout(timer);
		timers.clear();
		for (const sub of activeSubs) sub.unsubscribe();
		activeSubs.clear();
		for (const pubkey of needed) loadingFromRelays.delete(pubkey);
	};

	const launchNextChunk = () => {
		while (!disposed && runningChunks < MAX_CONCURRENT_CHUNKS && nextChunkIndex < chunks.length) {
			const chunk = chunks[nextChunkIndex++];
			runningChunks++;
			const filter = { kinds: [0 as number], authors: chunk };
			const chunkSubs: Subscription[] = [];
			let remainingRelays = 0;
			let chunkFinished = false;

			const finishChunk = () => {
				if (chunkFinished) return;
				chunkFinished = true;
				clearTimeout(chunkTimer);
				timers.delete(chunkTimer);
				for (const sub of chunkSubs) {
					sub.unsubscribe();
					activeSubs.delete(sub);
				}
				runningChunks = Math.max(0, runningChunks - 1);
				if (disposed) return;
				if (nextChunkIndex < chunks.length) {
					launchNextChunk();
				} else if (runningChunks === 0) {
					finishAll();
				}
			};

			const chunkTimer = setTimeout(finishChunk, 10_000);
			timers.add(chunkTimer);

			for (const url of relayUrls) {
				try {
					remainingRelays++;
					const sub = pool
						.relay(url)
						.subscription(filter)
						.pipe(
							takeWhile((message) => message !== 'EOSE'),
							onlyEvents(),
							onlyBoundedMatchingEvents(filter, { maxEvents: chunk.length * 4 }),
							ingestEventsFrom('profile')
						)
						.subscribe({
							next: (event: NostrEvent) => {
								if (disposed || generation !== cacheGeneration) return;
								if (event.kind !== 0 || !neededSet.has(event.pubkey)) return;
								const existing = profileMap.get(event.pubkey);
								if (!shouldReplaceCachedProfile(existing, event)) return;
								const entry: CachedProfile = {
									event,
									parsed: parseProfileContent(event.content),
									fetchedAt: Date.now()
								};
								addToLRU(event.pubkey, entry);
							},
							error: () => {
								remainingRelays--;
								if (remainingRelays <= 0) finishChunk();
							},
							complete: () => {
								remainingRelays--;
								if (remainingRelays <= 0) finishChunk();
							}
						});
					chunkSubs.push(sub);
					activeSubs.add(sub);
				} catch {
					remainingRelays--;
				}
			}

			if (remainingRelays <= 0) {
				finishChunk();
			}
		}
	};

	activeCleanups.add(finishAll);
	launchNextChunk();

	return {
		unsubscribe: finishAll
	};
}

/**
 * Warm the profile cache from IndexedDB for a set of pubkeys.
 * Call early (e.g., on app init) to populate L1 from L2.
 */
export async function warmProfileCache(pubkeys: string[]): Promise<void> {
	if (pubkeys.length === 0) return;
	const generation = cacheGeneration;
	await loadCachedEvents([{ kinds: [0], authors: pubkeys }]);
	if (generation !== cacheGeneration) return;
	for (const pubkey of pubkeys) {
		const event = eventStore.getReplaceable(0, pubkey);
		if (event && event.kind === 0 && event.pubkey === pubkey) {
			const existing = profileMap.get(pubkey);
			if (shouldReplaceCachedProfile(existing, event)) {
				addToLRU(pubkey, {
					event,
					parsed: parseProfileContent(event.content),
					fetchedAt: 0
				});
			}
		}
	}
}

/**
 * Clear the in-memory profile cache.
 */
export function clearProfileCache(): void {
	cacheGeneration++;
	for (const cleanup of [...activeCleanups]) {
		cleanup();
	}
	activeCleanups.clear();
	profileMap.clear();
	loadingFromRelays.clear();
	batchQueue.clear();
	if (batchTimer) {
		clearTimeout(batchTimer);
		batchTimer = null;
	}
	if (l2BatchTimer) {
		clearTimeout(l2BatchTimer);
		l2BatchTimer = null;
	}
	queuedL2Pubkeys.clear();
	for (const entry of pendingL2.values()) {
		entry.cancelled = true;
		entry.resolve(null);
	}
	pendingL2.clear();
}

/**
 * Get profile cache stats for monitoring.
 */
export function getProfileCacheStats(): { size: number; maxSize: number } {
	return { size: profileMap.size, maxSize: MAX_PROFILES };
}
