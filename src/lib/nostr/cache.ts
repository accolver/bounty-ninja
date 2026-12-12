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
import { SESSION_STORAGE_KEY } from '$lib/utils/constants';
import { getSavedEvictionConfig } from './cache-settings';
import { storageKey } from '$lib/config';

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

const CACHE_VERSION_KEY = storageKey('cache-version');
export const EVENT_CACHE_DATABASE_NAME = 'nostr-idb';
const APP_OWNED_CACHE_DATABASES = [EVENT_CACHE_DATABASE_NAME] as const;

function getProtectedUserPubkey(): string | null {
	try {
		const pubkey = localStorage.getItem(SESSION_STORAGE_KEY);
		return pubkey && /^[0-9a-f]{64}$/i.test(pubkey) ? pubkey.toLowerCase() : null;
	} catch {
		return null;
	}
}

function flushPendingPersist(): void {
	cachePersistReady = true;
	if (!db || pendingPersist.size === 0) return;
	const queued = [...pendingPersist];
	pendingPersist.clear();
	for (const event of queued) void persistEvent(event);
}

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
			void budget.maintain(getProtectedUserPubkey(), getSavedEvictionConfig()).then(() => {
				if (db !== database || cacheGeneration !== generation) return;
				if (budget.complete) {
					flushPendingPersist();
				}
				scheduleUpkeep(database, generation);
			});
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

async function resetCacheStorage(): Promise<void> {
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
	try {
		localStorage.removeItem(CACHE_VERSION_KEY);
	} catch {
		// localStorage may be unavailable
	}
	insertSubscription?.unsubscribe();
	insertSubscription = null;
	cachePersistReady = false;
	pendingPersist.clear();
}

/**
 * Initialize the nostr-idb IndexedDB cache.
 * Checks cache version and clears on mismatch.
 * Wires the cache to the EventStore so events are persisted and restored.
 */
async function initializeCache(): Promise<void> {
	cachePersistReady = false;
	pendingPersist.clear();

	// Check cache version — clear on mismatch BEFORE subscribing insertSubscription
	// (without nulling the in-flight initPromise).
	let storedVersion: string | null = null;
	try {
		storedVersion = localStorage.getItem(CACHE_VERSION_KEY);
	} catch {
		// localStorage may be unavailable
	}
	if (storedVersion && parseInt(storedVersion, 10) !== CACHE_VERSION) {
		console.info('[cache] Version mismatch — clearing all caches');
		await resetCacheStorage();
	}
	try {
		localStorage.setItem(CACHE_VERSION_KEY, String(CACHE_VERSION));
	} catch {
		// localStorage may be unavailable
	}

	// Subscribe before awaiting openDB so events inserted while IndexedDB opens
	// or reconciles are captured instead of silently missing the cache write.
	insertSubscription ??= eventStore.insert$.subscribe((event: NostrEvent) => {
		if (!validateIncomingEvent(event).valid) return;
		if (!cachePersistReady || !db || !getPublicCacheBudget(db).complete) {
			if (pendingPersist.size < SECURITY_LIMITS.maxQueryEvents) pendingPersist.add(event);
			return;
		}
		void persistEvent(event);
	});

	const generation = cacheGeneration;
	const database = await openDB();
	if (generation !== cacheGeneration) {
		database.close();
		return;
	}
	db = database;
	const budget = getPublicCacheBudget(db);
	await budget.maintain(getProtectedUserPubkey(), getSavedEvictionConfig());
	if (generation !== cacheGeneration || db !== database) {
		return;
	}
	if (budget.complete) {
		flushPendingPersist();
	}
	scheduleUpkeep(database, generation);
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
	const database = db;
	cacheGeneration++;
	const generation = cacheGeneration;
	if (upkeepTimer) {
		clearTimeout(upkeepTimer);
		upkeepTimer = null;
	}
	cachePersistReady = false;
	pendingPersist.clear();
	await resetPublicCacheBudget(database);
	await deleteAllEvents(database);
	await database.clear('used');
	eventStore.removeByFilters([{}]);
	eventStore.ingestionBudget.reset();
	const budget = getPublicCacheBudget(database);
	await budget.maintain(getProtectedUserPubkey(), getSavedEvictionConfig());
	if (generation !== cacheGeneration || db !== database) return;
	if (budget.complete) {
		flushPendingPersist();
	}
	scheduleUpkeep(database, generation);
	const { clearProfileCache } = await import('./profile-cache');
	clearProfileCache();
	clearCacheMeta();
}

/**
 * Clear all caches: IndexedDB, cache metadata, profile cache.
 * Used on cache version mismatch.
 */
export async function clearAllCaches(): Promise<void> {
	await resetCacheStorage();
	initPromise = null;
}
