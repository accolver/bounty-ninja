import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock dependencies
vi.mock('$lib/nostr/cache', () => ({
	loadCachedEvents: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('$lib/nostr/profile-cache', () => ({
	loadProfile: vi.fn().mockResolvedValue(null),
	batchLoadProfiles: vi.fn(() => ({ unsubscribe: vi.fn() }))
}));

vi.mock('$lib/nostr/relay-pool', () => ({
	pool: { relay: vi.fn() }
}));

vi.mock('$lib/nostr/event-store', () => ({
	eventStore: { add: vi.fn(), getReplaceable: vi.fn(), insert$: { subscribe: vi.fn() } }
}));

vi.mock('$lib/utils/env', () => ({
	getDefaultRelays: vi.fn(() => ['wss://relay.test'])
}));

import { prefetch, prefetchProfiles, clearPrefetchState } from '$lib/nostr/prefetch';
import { loadCachedEvents } from '$lib/nostr/cache';
import { loadProfile, batchLoadProfiles } from '$lib/nostr/profile-cache';

describe('prefetch', () => {
	beforeEach(() => {
		clearPrefetchState();
		vi.clearAllMocks();
		// Mock requestIdleCallback to execute immediately
		vi.stubGlobal('requestIdleCallback', (cb: () => void) => {
			cb();
			return 0;
		});
	});

	it('prefetches a profile', () => {
		prefetch('profile', 'abc123');
		expect(loadProfile).toHaveBeenCalledWith('abc123');
	});

	it('does not prefetch the same thing twice', () => {
		prefetch('profile', 'abc123');
		prefetch('profile', 'abc123');
		expect(loadProfile).toHaveBeenCalledTimes(1);
	});

	it('prefetches different targets', () => {
		prefetch('profile', 'abc');
		prefetch('profile', 'def');
		expect(loadProfile).toHaveBeenCalledTimes(2);
	});

	it('preserves colons in bounty dTag and validates kind and hex pubkey', async () => {
		const pubkey = 'a'.repeat(64);
		const addrWithColon = `37300:${pubkey}:org:repo:issue-1`;
		prefetch('bounty', addrWithColon);
		await vi.waitFor(() => expect(loadCachedEvents).toHaveBeenCalledTimes(1));
		expect(loadCachedEvents).toHaveBeenCalledWith([
			{ kinds: [37300], authors: [pubkey], '#d': ['org:repo:issue-1'] },
			{ kinds: [7302], '#a': [addrWithColon] },
			{ kinds: [7301], '#a': [addrWithColon] }
		]);

		vi.clearAllMocks();
		// Wrong kind or non-hex pubkey must not load
		prefetch('bounty', `1:${pubkey}:bad-kind`);
		prefetch('bounty', '37300:not-a-hex-pubkey:bad-pk');
		await Promise.resolve();
		expect(loadCachedEvents).not.toHaveBeenCalled();
	});

	it('bounds tracked prefetched entries to 500', () => {
		for (let i = 0; i < 501; i++) {
			prefetch('profile', `pk-${i}`);
		}
		vi.clearAllMocks();
		// pk-0 was evicted when pk-500 was added, so it can be prefetched again
		prefetch('profile', 'pk-0');
		expect(loadProfile).toHaveBeenCalledTimes(1);
	});
});

describe('prefetchProfiles', () => {
	beforeEach(() => {
		clearPrefetchState();
		vi.clearAllMocks();
		vi.stubGlobal('requestIdleCallback', (cb: () => void) => {
			cb();
			return 0;
		});
	});

	it('batch loads profiles', () => {
		prefetchProfiles(['pk1', 'pk2']);
		expect(batchLoadProfiles).toHaveBeenCalledWith(['pk1', 'pk2']);
	});

	it('filters already prefetched pubkeys', () => {
		prefetch('profile', 'pk1');
		vi.clearAllMocks();
		prefetchProfiles(['pk1', 'pk2']);
		expect(batchLoadProfiles).toHaveBeenCalledWith(['pk2']);
	});
});
