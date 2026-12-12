import { config, storageKey } from '$lib/config';
import type { CacheEvictionConfig } from './cache-eviction';

export interface CacheLimits {
	maxEvents: number;
	maxAgeDays: number;
}

export const CACHE_LIMITS_KEY = storageKey('cache-limits');
export const DEFAULT_CACHE_LIMITS: CacheLimits = { ...config.cache };

const MIN_MAX_EVENTS = 1_000;
const MAX_MAX_EVENTS = 100_000;
const MIN_MAX_AGE_DAYS = 1;
const MAX_MAX_AGE_DAYS = 365;

function clampInt(value: number, min: number, max: number, fallback: number): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.round(value)));
}

export function loadCacheLimits(): CacheLimits {
	try {
		const parsed = JSON.parse(localStorage.getItem(CACHE_LIMITS_KEY) ?? '') as Partial<CacheLimits>;
		if (
			parsed &&
			typeof parsed === 'object' &&
			Number.isInteger(parsed.maxEvents) &&
			parsed.maxEvents! >= MIN_MAX_EVENTS &&
			parsed.maxEvents! <= MAX_MAX_EVENTS &&
			Number.isInteger(parsed.maxAgeDays) &&
			parsed.maxAgeDays! >= MIN_MAX_AGE_DAYS &&
			parsed.maxAgeDays! <= MAX_MAX_AGE_DAYS
		) {
			return { maxEvents: parsed.maxEvents!, maxAgeDays: parsed.maxAgeDays! };
		}
	} catch {
		// Use safe defaults when storage is unavailable or malformed.
	}
	return { ...DEFAULT_CACHE_LIMITS };
}

export function saveCacheLimits(limits: CacheLimits): void {
	const normalized: CacheLimits = {
		maxEvents: clampInt(
			limits.maxEvents,
			MIN_MAX_EVENTS,
			MAX_MAX_EVENTS,
			DEFAULT_CACHE_LIMITS.maxEvents
		),
		maxAgeDays: clampInt(
			limits.maxAgeDays,
			MIN_MAX_AGE_DAYS,
			MAX_MAX_AGE_DAYS,
			DEFAULT_CACHE_LIMITS.maxAgeDays
		)
	};
	try {
		localStorage.setItem(CACHE_LIMITS_KEY, JSON.stringify(normalized));
	} catch {
		// localStorage may be unavailable or full
	}
}

export function getSavedEvictionConfig(): Pick<CacheEvictionConfig, 'maxEvents' | 'maxAgeMs'> {
	const limits = loadCacheLimits();
	return {
		maxEvents: limits.maxEvents,
		maxAgeMs: limits.maxAgeDays * 24 * 60 * 60 * 1000
	};
}
