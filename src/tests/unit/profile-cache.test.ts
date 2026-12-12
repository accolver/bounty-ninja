import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock dependencies before imports
vi.mock('$lib/nostr/event-store', () => ({
	eventStore: {
		getReplaceable: vi.fn(),
		add: vi.fn(),
		insert$: { subscribe: vi.fn() }
	}
}));

vi.mock('$lib/nostr/cache', () => ({
	loadCachedEvents: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('$lib/nostr/relay-pool', () => ({
	pool: {
		relay: vi.fn(() => ({
			subscription: vi.fn(() => ({
				pipe: vi.fn(() => ({
					subscribe: vi.fn(() => ({ unsubscribe: vi.fn() }))
				}))
			}))
		}))
	}
}));

vi.mock('applesauce-relay', () => ({
	onlyEvents: vi.fn(() => (x: unknown) => x)
}));

vi.mock('applesauce-core', () => ({
	mapEventsToStore: vi.fn(() => (x: unknown) => x)
}));

vi.mock('$lib/utils/env', () => ({
	getDefaultRelays: vi.fn(() => ['wss://relay.test'])
}));

import {
	getCachedProfile,
	batchLoadProfiles,
	warmProfileCache,
	clearProfileCache,
	getProfileCacheStats
} from '$lib/nostr/profile-cache';
import { eventStore } from '$lib/nostr/event-store';
import { pool } from '$lib/nostr/relay-pool';

const mockEventStore = vi.mocked(eventStore);

function makeProfileEvent(pubkey: string, name: string) {
	return {
		id: `id-${pubkey}`,
		kind: 0,
		pubkey,
		content: JSON.stringify({ name, display_name: name }),
		created_at: Math.floor(Date.now() / 1000),
		tags: [],
		sig: 'sig'
	};
}

describe('profile-cache', () => {
	beforeEach(() => {
		clearProfileCache();
		vi.clearAllMocks();
	});

	describe('getCachedProfile', () => {
		it('returns null when no profile is cached', () => {
			mockEventStore.getReplaceable.mockReturnValue(undefined);
			expect(getCachedProfile('abc123')).toBeNull();
		});

		it('returns profile from EventStore if available', () => {
			const event = makeProfileEvent('abc123', 'Alice');
			mockEventStore.getReplaceable.mockReturnValue(event as any);

			const result = getCachedProfile('abc123');
			expect(result).not.toBeNull();
			expect(result!.parsed.name).toBe('Alice');
		});

		it('returns cached profile on second call without hitting EventStore', () => {
			const event = makeProfileEvent('abc123', 'Alice');
			mockEventStore.getReplaceable.mockReturnValue(event as any);

			getCachedProfile('abc123');
			mockEventStore.getReplaceable.mockReturnValue(undefined);

			const result = getCachedProfile('abc123');
			expect(result).not.toBeNull();
			expect(result!.parsed.name).toBe('Alice');
		});
	});

	describe('batchLoadProfiles', () => {
		it('returns noop for empty array', () => {
			const loader = batchLoadProfiles([]);
			expect(loader.unsubscribe).toBeDefined();
		});

		it('creates relay subscriptions for needed profiles', () => {
			const loader = batchLoadProfiles(['pk1', 'pk2']);
			expect(loader.unsubscribe).toBeDefined();
			loader.unsubscribe();
		});

		it('deduplicates concurrent relay subscriptions for the same profile', () => {
			const first = batchLoadProfiles(['pk1']);
			const second = batchLoadProfiles(['pk1']);
			expect(pool.relay).toHaveBeenCalledTimes(1);
			first.unsubscribe();
			second.unsubscribe();
		});
	});

	describe('getProfileCacheStats', () => {
		it('returns initial stats', () => {
			const stats = getProfileCacheStats();
			expect(stats.size).toBe(0);
			expect(stats.maxSize).toBe(500);
		});

		it('reflects cached profiles', () => {
			const event = makeProfileEvent('abc', 'Test');
			mockEventStore.getReplaceable.mockReturnValue(event as any);
			getCachedProfile('abc');

			const stats = getProfileCacheStats();
			expect(stats.size).toBe(1);
		});
	});

	describe('clearProfileCache', () => {
		it('empties the cache', () => {
			const event = makeProfileEvent('abc', 'Test');
			mockEventStore.getReplaceable.mockReturnValue(event as any);
			getCachedProfile('abc');

			clearProfileCache();
			expect(getProfileCacheStats().size).toBe(0);
		});

		it('cancels active relay subscriptions on clearProfileCache', () => {
			const unsub = vi.fn();
			vi.mocked(pool.relay).mockReturnValueOnce({
				subscription: vi.fn(() => ({
					pipe: vi.fn(() => ({
						subscribe: vi.fn(() => ({ unsubscribe: unsub }))
					}))
				}))
			} as any);

			batchLoadProfiles(['pk-active']);
			clearProfileCache();
			expect(unsub).toHaveBeenCalledTimes(1);
		});
	});

	describe('hardening checks', () => {
		it('ignores non-object JSON profile payloads without crashing', () => {
			for (const badContent of ['null', '[]', '123', '"hello"', '{invalid']) {
				clearProfileCache();
				const event = {
					...makeProfileEvent('abc', 'Test'),
					content: badContent
				};
				mockEventStore.getReplaceable.mockReturnValue(event as any);
				const cached = getCachedProfile('abc');
				expect(cached?.parsed).toEqual({});
			}
		});

		it('ignores wrong-kind, wrong-pubkey, and stale created_at events in batch load', () => {
			let observer: { next?: (e: any) => void; error?: () => void } | undefined;
			vi.mocked(pool.relay).mockReturnValueOnce({
				subscription: vi.fn(() => ({
					pipe: vi.fn(() => ({
						subscribe: vi.fn((obs: any) => {
							observer = obs;
							return { unsubscribe: vi.fn() };
						})
					}))
				}))
			} as any);

			const loader = batchLoadProfiles(['pk1']);
			expect(typeof observer?.error).toBe('function');

			// Wrong kind and wrong pubkey must be ignored
			observer!.next!({ ...makeProfileEvent('pk1', 'WrongKind'), kind: 1 });
			observer!.next!(makeProfileEvent('other', 'WrongPubkey'));
			expect(getProfileCacheStats().size).toBe(0);

			// Valid newer profile admitted
			const newer = { ...makeProfileEvent('pk1', 'Newer'), created_at: 2000 };
			observer!.next!(newer);
			expect(getCachedProfile('pk1')?.parsed.name).toBe('Newer');

			// Older created_at must NOT overwrite newer cached profile
			const older = { ...makeProfileEvent('pk1', 'Older'), created_at: 1000 };
			observer!.next!(older);
			expect(getCachedProfile('pk1')?.parsed.name).toBe('Newer');
			loader.unsubscribe();
		});

		it('chunks large batch author lists and keeps warmProfileCache fetchedAt at 0', async () => {
			const subscriptionMock = vi.fn(() => ({
				pipe: vi.fn(() => ({
					subscribe: vi.fn(() => ({ unsubscribe: vi.fn() }))
				}))
			}));
			vi.mocked(pool.relay).mockReturnValue({ subscription: subscriptionMock } as any);

			const many = Array.from({ length: 205 }, (_, i) => `pk-${i}`);
			const loader = batchLoadProfiles(many);
			expect(subscriptionMock).toHaveBeenCalledTimes(3);
			loader.unsubscribe();

			clearProfileCache();
			const event = makeProfileEvent('warm-pk', 'Warm');
			mockEventStore.getReplaceable.mockReturnValue(event as any);
			await warmProfileCache(['warm-pk']);
			const warmed = getCachedProfile('warm-pk');
			expect(warmed?.fetchedAt).toBe(0);
		});
	});
});
