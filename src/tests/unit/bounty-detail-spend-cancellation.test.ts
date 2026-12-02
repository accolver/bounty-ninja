import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from 'nostr-tools';

const mocks = vi.hoisted(() => ({ decode: vi.fn(), states: vi.fn(), wallet: vi.fn() }));
vi.mock('$lib/nostr/event-store', async () => {
	const { EventStore } = await import('applesauce-core');
	return { eventStore: new EventStore({ verifyEvent: () => true }) };
});
vi.mock('$lib/utils/env', () => ({
	getDefaultMint: () => 'https://mint.test',
	getDefaultRelays: () => ['wss://relay.test'],
	getVoteQuorumFraction: () => 0.66
}));
vi.mock('$lib/nostr/cache', () => ({ loadCachedEvents: async () => {} }));
vi.mock('$lib/nostr/loaders/bounty-loader', () => ({
	createBountyLoader: () => ({ unsubscribe() {} })
}));
vi.mock('$lib/nostr/loaders/profile-loader', () => ({
	createProfileLoader: () => ({ unsubscribe() {} })
}));
vi.mock('$lib/nostr/loaders/related-events-loader', () => ({
	createRelatedEventsLoader: () => ({ unsubscribe() {} }),
	createGlobalProofOwnershipLoader: () => ({ unsubscribe() {} })
}));
vi.mock('$lib/cashu/financial-verifier', () => ({
	buildGlobalProofOwnership: async () => new Map(),
	verifyPledgesForBounty: async () => new Map(),
	verifyPayoutsForBounty: async () => new Map()
}));
vi.mock('$lib/cashu/token', () => ({ decodeToken: mocks.decode }));
vi.mock('$lib/cashu/mint', () => ({ getWallet: mocks.wallet }));

import { eventStore } from '$lib/nostr/event-store';
import { BountyDetailStore } from '$lib/stores/bounty-detail.svelte';

const pubkey = 'a'.repeat(64);
function event(kind: number, dTag: string, createdAt: number): NostrEvent {
	return {
		id: crypto.randomUUID().replaceAll('-', '').padEnd(64, '0'),
		pubkey,
		kind,
		created_at: createdAt,
		content: '',
		sig: 'b'.repeat(128),
		tags:
			kind === 37300
				? [
						['d', dTag],
						['title', dTag],
						['reward', '10'],
						['mint', 'https://mint.test']
					]
				: [
						['a', `37300:${pubkey}:${dTag}`],
						['p', pubkey],
						['amount', '1'],
						['cashu', `cashuB${createdAt}`],
						['mint', 'https://mint.test'],
						['payment', 'cashu', `02${pubkey}`]
					]
	};
}

describe('live detail-store spend scan cancellation', () => {
	let detail: BountyDetailStore;
	beforeEach(() => {
		vi.useFakeTimers();
		for (const item of eventStore.getByFilters({})) eventStore.remove(item.id);
		mocks.decode.mockReset().mockResolvedValue({
			mint: 'https://mint.test',
			amount: 1,
			proofs: [{ id: 'keyset', secret: 'fixture', C: 'point', amount: 1 }]
		});
		mocks.states.mockReset();
		mocks.wallet.mockReset().mockResolvedValue({ checkProofsStates: mocks.states });
		detail = new BountyDetailStore();
	});
	afterEach(() => {
		detail.destroy();
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it.each(['navigate', 'destroy', 'rebuild'])(
		'%s during the first mint request prevents all subsequent decode/contact and late writes',
		async (action) => {
			let finish!: (states: Array<{ state: string }>) => void;
			mocks.states.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					})
			);
			eventStore.add(event(37300, 'first', 1));
			eventStore.add(event(7302, 'first', 3));
			eventStore.add(event(7302, 'first', 2));
			detail.load(`37300:${pubkey}:first`, 37300, pubkey, 'first');
			await vi.advanceTimersByTimeAsync(3_200);
			expect(mocks.states).toHaveBeenCalledTimes(1);
			expect(mocks.decode).toHaveBeenCalledTimes(1);
			if (action === 'navigate') {
				eventStore.add(event(37300, 'second', 1));
				detail.load(`37300:${pubkey}:second`, 37300, pubkey, 'second');
			} else if (action === 'destroy') detail.destroy();
			else eventStore.add(event(37300, 'first', 4));
			await vi.advanceTimersByTimeAsync(110);
			finish([{ state: 'SPENT' }]);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.decode).toHaveBeenCalledTimes(1);
			expect(mocks.wallet).toHaveBeenCalledTimes(1);
			expect(mocks.states).toHaveBeenCalledTimes(1);
			expect(detail.spentPledgeIds.size).toBe(0);
		}
	);
});
