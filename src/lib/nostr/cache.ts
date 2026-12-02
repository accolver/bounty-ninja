import { openDB, deleteAllEvents, type NostrIDBDatabase } from 'nostr-idb';
import { matchFilters, type NostrEvent, type Filter } from 'nostr-tools';
import type { Subscription } from 'rxjs';
import { eventStore } from './event-store';
import { ingestEvent, validateIncomingEvent } from './event-ingestion';
import { clearCacheMeta } from './cache-meta';
import {
	getPublicCacheBudget,
	readPublicCacheBatch,
	resetPublicCacheBudget
} from './ingestion-cache-budget';
import { reportIngestionRejection } from './ingestion-budget';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { getSavedEvictionConfig } from './cache-settings';

let db: NostrIDBDatabase | null = null;
let initPromise: Promise<void> | null = null;
let insertSubscription: Subscription | null = null;
let upkeepTimer: ReturnType<typeof setTimeout> | null = null;
let cacheGeneration = 0;
// Events inserted while the cache is still opening must not be lost; buffer
// them until the public cache budget is ready, then persist.
let cachePersistReady = false;
const pendingPersist = new Set<NostrEvent>();

const CACHE_VERSION = 1;
const CACHE_READ_TIMEOUT_MS = 2_000;
import { storageKey } from '$lib/config';

const CACHE_VERSION_KEY = storageKey('cache-version');
export const EVENT_CACHE_DATABASE_NAME = 'nostr-idb';
const APP_OWNED_CACHE_DATABASES = [EVENT_CACHE_DATABASE_NAME] as const;

function withinCacheReadTimeout<T>(operation: Promise<T>): Promise<T | null> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			settled = true;
			resolve(null);
		}, CACHE_READ_TIMEOUT_MS);
		operation.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			}
		);
	});
}

async function persistEvent(event: NostrEvent): Promise<void> {
	if (!db) return;
	await getPublicCacheBudget(db).persist(event);
}

function scheduleUpkeep(database: NostrIDBDatabase, generation: number): void {
	if (db !== database || cacheGeneration !== generation) return;
	const budget = getPublicCacheBudget(database);
	upkeepTimer = setTimeout(
		() => {
			upkeepTimer = null;
			if (db !== database || cacheGeneration !== generation) return;
			void budget
				.maintain(null, getSavedEvictionConfig())
				.then(() => scheduleUpkeep(database, generation));
		},
		budget.complete ? 30_000 : 50
	);
}

function deleteDatabase(databaseName: string): Promise<void> {
	return new Promise((resolve, reject) => {
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.deleteDatabase(databaseName);
		} catch (error) {
			reject(error);
			return;
		}
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error ?? new Error(`Failed to delete ${databaseName}`));
		request.onblocked = () => reject(new Error(`Deletion of ${databaseName} was blocked`));
	});
}

/**
 * Initialize the nostr-idb IndexedDB cache.
 * Checks cache version and clears on mismatch.
 * Wires the cache to the EventStore so events are persisted and restored.
 */
async function initializeCache(): Promise<void> {
	cachePersistReady = false;
	pendingPersist.clear();

	// Subscribe before awaiting so events inserted while IndexedDB opens are
	// captured instead of silently missing the cache write.
	insertSubscription ??= eventStore.insert$.subscribe((event: NostrEvent) => {
		if (!validateIncomingEvent(event).valid) return;
		if (!cachePersistReady) {
			if (pendingPersist.size < SECURITY_LIMITS.maxQueryEvents) pendingPersist.add(event);
			return;
		}
		if (db) void persistEvent(event);
	});

	// Check cache version — clear on mismatch
	const storedVersion = localStorage.getItem(CACHE_VERSION_KEY);
	if (storedVersion && parseInt(storedVersion, 10) !== CACHE_VERSION) {
		console.info('[cache] Version mismatch — clearing all caches');
		await clearAllCaches();
	}
	localStorage.setItem(CACHE_VERSION_KEY, String(CACHE_VERSION));

	const generation = cacheGeneration;
	const database = await openDB();
	if (generation !== cacheGeneration) {
		database.close();
		return;
	}
	db = database;
	await getPublicCacheBudget(db).maintain(null, getSavedEvictionConfig());
	scheduleUpkeep(db, cacheGeneration);

	cachePersistReady = true;
	for (const event of pendingPersist) void persistEvent(event);
	pendingPersist.clear();
}

export function initCache(): Promise<void> {
	initPromise ??= initializeCache().catch((error) => {
		initPromise = null;
		throw error;
	});
	return initPromise;
}

/**
 * Load cached events matching the given filters from IndexedDB into the EventStore.
 * Verifies signatures on load; deletes events that fail verification from IndexedDB.
 */
export async function loadCachedEvents(filters: Filter[]): Promise<void> {
	if (!db && (await withinCacheReadTimeout(initCache())) === null) return;
	if (!db) return;
	const database = db;
	const generation = cacheGeneration;
	const deadline = Date.now() + CACHE_READ_TIMEOUT_MS;
	let after: string | undefined;
	let scanned = 0;
	let admitted = 0;
	let bytes = 0;
	try {
		do {
			const batch = await withinCacheReadTimeout(readPublicCacheBatch(database, after));
			if (!batch || database !== db || generation !== cacheGeneration || Date.now() > deadline)
				return;
			for (const entry of batch.entries) {
				if (generation !== cacheGeneration || database !== db || Date.now() > deadline) return;
				scanned++;
				const result = validateIncomingEvent(entry.event);
				if (!result.valid) {
					// Use the actual UID, not event.id (replaceable records use address keys).
					try {
						const tx = database.transaction('events', 'readwrite');
						void tx.done.catch(() => {});
						const current = await tx.store.get(entry.key);
						// A different tab may have replaced the corrupt record since the read.
						if (current && !validateIncomingEvent(current.event).valid) {
							await tx.store.delete(entry.key);
						}
						await tx.done;
					} catch {
						reportIngestionRejection();
					}
					continue;
				}
				if (!matchFilters(filters, result.event)) continue;
				if (
					admitted >= SECURITY_LIMITS.maxQueryEvents ||
					bytes + result.bytes > SECURITY_LIMITS.maxQueryBytes
				)
					return;
				admitted++;
				bytes += result.bytes;
				// Valid evidence refused by residency must remain in public cache.
				ingestEvent(result.event, 'cache');
			}
			if (batch.complete) return;
			after = batch.nextKey;
			await new Promise((resolve) => setTimeout(resolve, 0));
		} while (scanned < SECURITY_LIMITS.maxResidentEvents && Date.now() < deadline);
	} catch {
		reportIngestionRejection();
	}
}

/**
 * Get the underlying IndexedDB database instance.
 */
export function getDatabase(): NostrIDBDatabase | null {
	return db;
}

/** Clear public relay events without touching other application databases. */
export async function clearEventCache(): Promise<void> {
	if (!db) throw new Error('Cache database not initialized');
	cacheGeneration++;
	if (upkeepTimer) clearTimeout(upkeepTimer);
	await resetPublicCacheBudget(db);
	await deleteAllEvents(db);
	await db.clear('used');
	eventStore.removeByFilters([{}]);
	eventStore.ingestionBudget.reset();
	await getPublicCacheBudget(db).maintain(null, getSavedEvictionConfig());
	scheduleUpkeep(db, cacheGeneration);
	const { clearProfileCache } = await import('./profile-cache');
	clearProfileCache();
	clearCacheMeta();
}

/**
 * Clear all caches: IndexedDB, cache metadata, profile cache.
 * Used on cache version mismatch.
 */
export async function clearAllCaches(): Promise<void> {
	cacheGeneration++;
	if (upkeepTimer) clearTimeout(upkeepTimer);
	upkeepTimer = null;
	// Clear IndexedDB by deleting the database
	if (db) {
		await resetPublicCacheBudget(db);
		db.close();
		db = null;
	}
	for (const databaseName of APP_OWNED_CACHE_DATABASES) {
		await deleteDatabase(databaseName);
	}

	// Clear cache metadata
	clearCacheMeta();
	eventStore.removeByFilters([{}]);
	eventStore.ingestionBudget.reset();
	const { clearProfileCache } = await import('./profile-cache');
	clearProfileCache();

	// Clear cache version so it gets re-set
	localStorage.removeItem(CACHE_VERSION_KEY);
	insertSubscription?.unsubscribe();
	insertSubscription = null;
	cachePersistReady = false;
	pendingPersist.clear();
	initPromise = null;
}
