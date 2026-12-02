import { getDatabase } from './cache';
import { getPublicCacheBudget, PUBLIC_CACHE_LIMITS } from './ingestion-cache-budget';

export interface CacheEvictionConfig {
	maxEvents: number;
	maxBytes: number;
	maxAgeMs: number;
	evictToRatio: number;
	emergencyEvictRatio: number;
	batchSize: number;
}

export interface EvictionResult {
	ageEvicted: number;
	countEvicted: number;
	remaining: number;
	/** A run is one bounded batch; periodic upkeep continues unfinished scans. */
	complete?: boolean;
	scanned?: number;
}

/** Never loads all event payloads or all index keys into memory. */
export async function runCacheUpkeep(
	currentUserPubkey: string | null,
	config: Partial<CacheEvictionConfig> = {}
): Promise<EvictionResult> {
	const db = getDatabase();
	if (!db) return { ageEvicted: 0, countEvicted: 0, remaining: 0 };
	return getPublicCacheBudget(db).maintain(currentUserPubkey, config);
}

export function scheduleEviction(
	currentUserPubkey: string | null,
	config: Partial<CacheEvictionConfig> = {}
): Promise<EvictionResult> {
	return new Promise((resolve) => {
		const callback = () => {
			void runCacheUpkeep(currentUserPubkey, config).then(resolve);
		};
		if (typeof requestIdleCallback === 'function') requestIdleCallback(callback, { timeout: 1000 });
		else setTimeout(callback, 0);
	});
}

export function emergencyEviction(
	currentUserPubkey: string | null,
	config: Partial<CacheEvictionConfig> = {}
): Promise<EvictionResult> {
	const ratio = Math.max(0, Math.min(1, config.emergencyEvictRatio ?? 0.5));
	return runCacheUpkeep(currentUserPubkey, {
		...config,
		maxEvents: Math.floor((config.maxEvents ?? PUBLIC_CACHE_LIMITS.maxEvents) * ratio),
		maxBytes: Math.floor((config.maxBytes ?? PUBLIC_CACHE_LIMITS.maxBytes) * ratio)
	});
}

export async function getCacheEventCount(): Promise<number> {
	try {
		return (await getDatabase()?.count('events')) ?? 0;
	} catch {
		return 0;
	}
}

/** Partial during the initial incremental scan; never materializes the DB. */
export async function estimateCacheSize(): Promise<number> {
	const db = getDatabase();
	return db ? getPublicCacheBudget(db).estimatedBytes : 0;
}
