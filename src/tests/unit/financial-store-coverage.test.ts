import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import type { FinancialCoverage } from '$lib/nostr/financial-relay';
import type { FinancialProjection } from '$lib/bounty/types';
import type { NostrEvent } from 'nostr-tools';
import type { PledgeVerification, ProofIdentity } from '$lib/cashu/types';

const mocks = vi.hoisted(() => ({
	authorizationAvailable: false,
	build: vi.fn(),
	verify: vi.fn(),
	cache: vi.fn(),
	spent: vi.fn(),
	related: [] as Array<(coverage: FinancialCoverage) => void>,
	global: [] as Array<(coverage: FinancialCoverage) => void>,
	registry: new Map<string, readonly FinancialProjection[]>()
}));
// Test-only future-policy switch for exercising withdrawal of previously funded
// projections. It does not supply an authorization protocol; the unmocked current
// policy and forged verification records are covered in security-claims.test.ts.
vi.mock('$lib/cashu/proof-claim-policy', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/cashu/proof-claim-policy')>()),
	get PROOF_CLAIM_AUTHORIZATION_AVAILABLE() {
		return mocks.authorizationAvailable;
	}
}));
vi.mock('$lib/nostr/event-store', async () => {
	const { EventStore } = await import('applesauce-core');
	return { eventStore: new EventStore({ verifyEvent: () => true }) };
});
vi.mock('$lib/utils/env', () => ({
	getDefaultRelays: () => ['wss://one'],
	getDefaultMint: () => 'https://mint.test',
	getVoteQuorumFraction: () => 0.66
}));
vi.mock('$lib/nostr/cache', () => ({ loadCachedEvents: mocks.cache }));
vi.mock('$lib/nostr/loaders/bounty-loader', () => ({
	createBountyLoader: () => ({ unsubscribe() {} }),
	createBountyListLoader: () => ({ unsubscribe() {} })
}));
vi.mock('$lib/nostr/loaders/profile-loader', () => ({
	createProfileLoader: () => ({ unsubscribe() {} })
}));
vi.mock('$lib/nostr/loaders/related-events-loader', () => ({
	createRelatedEventsLoader: (
		_address: string,
		_relays: string[],
		callback: (coverage: FinancialCoverage) => void
	) => {
		mocks.related.push(callback);
		return { unsubscribe() {} };
	},
	createGlobalProofOwnershipLoader: (
		_relays: string[],
		callback: (coverage: FinancialCoverage) => void
	) => {
		mocks.global.push(callback);
		return { unsubscribe() {} };
	}
}));
vi.mock('$lib/cashu/financial-verifier', () => ({
	buildGlobalProofOwnership: mocks.build,
	verifyPledgesForBounty: mocks.verify,
	verifyPayoutsForBounty: mocks.verify
}));
vi.mock('$lib/cashu/pledge-monitor.svelte', () => ({
	detectSpentUnretractedPledges: mocks.spent
}));
vi.mock('$lib/stores/projections.svelte', () => ({
	projectionRegistry: {
		replace: (source: string, projections: FinancialProjection[]) =>
			mocks.registry.set(source, projections),
		remove: (source: string) => mocks.registry.delete(source)
	}
}));

import { eventStore } from '$lib/nostr/event-store';
import { BountyDetailStore } from '$lib/stores/bounty-detail.svelte';
import { bountyList } from '$lib/stores/bounties.svelte';
import { PROOF_CLAIM_POLICY_VERSION } from '$lib/cashu/proof-claim-policy';

const pubkey = 'a'.repeat(64);
function bounty(dTag: string, mint = 'https://mint.test'): NostrEvent {
	return {
		id: crypto.randomUUID().replaceAll('-', '').padEnd(64, '0'),
		pubkey,
		created_at: 1,
		kind: 37300,
		tags: [
			['d', dTag],
			['title', dTag],
			['reward', '1000'],
			['mint', mint]
		],
		content: '',
		sig: 'b'.repeat(128)
	};
}
function pledge(dTag: string): NostrEvent {
	return {
		...bounty(dTag),
		kind: 7302,
		tags: [
			['a', `37300:${pubkey}:${dTag}`],
			['p', pubkey],
			['amount', '1000'],
			['cashu', 'cashuA_test_token'],
			['mint', 'https://mint.test'],
			['payment', 'cashu', `02${pubkey}`]
		]
	};
}
function verified(event: NostrEvent): PledgeVerification {
	return {
		pledgeId: event.id,
		status: 'valid',
		policyVersion: PROOF_CLAIM_POLICY_VERSION,
		checkedAt: Math.floor(Date.now() / 1000),
		validUntil: Math.floor(Date.now() / 1000) + 300,
		normalizedMint: 'https://mint.test',
		decodedAmount: 1000,
		proofIdentities: ['proof' as ProofIdentity],
		issuanceAuthentic: true,
		proofState: 'unspent',
		reasons: []
	};
}
function coverage(status: FinancialCoverage['status']): FinancialCoverage {
	return { status, ready: status === 'ready', relays: { 'wss://one': { status, generation: 1 } } };
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
async function settle() {
	await vi.advanceTimersByTimeAsync(110);
	flushSync();
}

describe('financial store coverage and bounded rebuilds', () => {
	let detail: BountyDetailStore;
	beforeEach(() => {
		vi.useFakeTimers();
		mocks.authorizationAvailable = false;
		for (const event of eventStore.getByFilters({})) eventStore.remove(event.id);
		mocks.related.length = 0;
		mocks.global.length = 0;
		mocks.registry.clear();
		mocks.cache.mockReset().mockResolvedValue(undefined);
		mocks.build.mockReset().mockResolvedValue(new Map());
		mocks.verify.mockReset().mockResolvedValue(new Map());
		mocks.spent.mockReset().mockResolvedValue([]);
		detail = new BountyDetailStore();
	});
	afterEach(() => {
		detail.destroy();
		bountyList.destroy();
		mocks.authorizationAvailable = false;
		vi.clearAllTimers();
		vi.useRealTimers();
	});
	async function loadDetail(dTag = 'first', mint = 'https://mint.test') {
		eventStore.add(bounty(dTag, mint));
		detail.load(`37300:${pubkey}:${dTag}`, 37300, pubkey, dTag);
		await settle();
	}
	function ready() {
		mocks.related.at(-1)?.(coverage('ready'));
		mocks.global.at(-1)?.(coverage('ready'));
	}

	it.each(['first', 'another-bounty'])(
		'withdraws displayed authority synchronously on an incoming %s pledge while mint reads are pending',
		async (incomingAddress) => {
			mocks.authorizationAvailable = true;
			const source = pledge('first');
			eventStore.add(source);
			mocks.build.mockResolvedValue(new Map([['proof', source.id]]));
			const records = new Map([[source.id, verified(source)]]);
			mocks.verify.mockResolvedValue(records);
			await loadDetail();
			ready();
			await settle();
			expect(detail.projection?.financialDataComplete).toBe(true);
			expect(detail.projection?.votingPowerByPubkey.get(pubkey)).toBe(1000);
			const mint = deferred<Map<string, PledgeVerification>>();
			mocks.verify.mockReturnValueOnce(mint.promise);
			eventStore.add(pledge(incomingAddress));
			// No flushSync, microtask, debounce timer or verification has run yet.
			expect(detail.projection?.financialDataComplete).toBe(false);
			expect(detail.projection?.votingPowerByPubkey.size).toBe(0);
			expect(detail.projection?.consensus.state).toBe('incomplete');
			expect(detail.bounty?.title).toBe('first');
			await settle();
			expect(detail.projection?.financialDataComplete).toBe(false);
			expect(mocks.registry.size).toBe(0);
			mint.resolve(records);
			await settle();
			expect(detail.projection?.financialDataComplete).toBe(true);
		}
	);

	it('home removes its ready projection synchronously on a financial event during pending mint reads', async () => {
		eventStore.add(bounty('home'));
		bountyList.init();
		await settle();
		ready();
		await settle();
		expect(mocks.registry.get('home')?.[0].financialDataComplete).toBe(true);
		const mint = deferred<Map<string, PledgeVerification>>();
		mocks.verify.mockReturnValueOnce(mint.promise);
		eventStore.add(pledge('home'));
		expect(mocks.registry.has('home')).toBe(false);
		expect(bountyList.stale).toBe(true);
		await settle();
		expect(mocks.registry.has('home')).toBe(false);
		mint.resolve(new Map());
		await settle();
	});

	it('ownership-unverified fallback keeps claims unavailable with zero funding, voting and release authority in both stores', async () => {
		mocks.authorizationAvailable = true;
		const source = pledge('first');
		eventStore.add(source);
		const record = verified(source);
		mocks.build.mockResolvedValue(new Map([['proof', source.id]]));
		mocks.verify.mockResolvedValue(new Map([[source.id, record]]));
		await loadDetail();
		bountyList.init();
		await settle();
		for (const callback of [...mocks.related, ...mocks.global]) callback(coverage('ready'));
		await settle();
		expect(detail.projection?.validatedFunding).toBe(1000);
		expect(bountyList.items[0].totalPledged).toBe(1000);
		// Restore today's fail-closed policy as well as the verifier fallback.
		mocks.authorizationAvailable = false;
		// Contract supplied by the verifier owner: ambiguous legacy ownership is
		// unavailable, never valid or an attacker-selected owner.
		mocks.build.mockResolvedValue(new Map());
		mocks.verify.mockResolvedValue(
			new Map([
				[
					source.id,
					{
						...record,
						status: 'unavailable',
						reasons: ['ownership_unverified']
					} satisfies PledgeVerification
				]
			])
		);
		eventStore.add(pledge('another-bounty'));
		expect(detail.projection?.financialDataComplete).toBe(false);
		await settle();
		for (const projection of [detail.projection!, mocks.registry.get('home')![0]]) {
			expect(projection.unavailablePledges.map((item) => item.id)).toContain(source.id);
			expect(projection.validatedFunding).toBe(0);
			expect(projection.activePledges).toEqual([]);
			expect(projection.votingPowerByPubkey.size).toBe(0);
			expect(projection.consensus.state).not.toBe('unique');
			expect(projection.validPayouts).toEqual([]);
			expect(projection.releaseProgress.complete).toBe(false);
		}
		expect(detail.bounty?.totalPledged).toBe(0);
		expect(bountyList.items[0].totalPledged).toBe(0);
	});

	it('consent is bound to the active bounty and mint, including replaceable mint changes', async () => {
		await loadDetail('first', 'https://unknown.example');
		expect(mocks.verify.mock.calls.at(-1)?.[3]).toBe(false);
		detail.grantMintConsent();
		await settle();
		expect(mocks.verify.mock.calls.at(-1)?.[3]).toBe(true);
		const changed = { ...bounty('first', 'https://other.example'), created_at: 2 };
		eventStore.add(changed);
		detail.grantMintConsent(); // Still displaying the old definition: must do nothing.
		await settle();
		expect(mocks.verify.mock.calls.at(-1)?.[3]).toBe(false);
		expect(detail.unknownMintNeedsConsent).toBe(true);
		eventStore.add({ ...bounty('first', 'https://unknown.example'), created_at: 3 });
		await settle();
		expect(mocks.verify.mock.calls.at(-1)?.[3]).toBe(false);
		detail.grantMintConsent();
		await settle();
		expect(mocks.verify.mock.calls.at(-1)?.[3]).toBe(true);
		await loadDetail('second', 'https://unknown.example');
		expect(mocks.verify.mock.calls.at(-1)?.[3]).toBe(false);
	});

	it('navigation during consented mint verification cannot commit or transfer consent', async () => {
		await loadDetail('first', 'https://unknown.example');
		const mint = deferred<Map<string, PledgeVerification>>();
		mocks.verify.mockClear().mockReturnValueOnce(mint.promise);
		detail.grantMintConsent();
		await settle();
		expect(mocks.verify.mock.calls[0][3]).toBe(true);
		await loadDetail('second', 'https://unknown.example');
		expect(detail.projection).toBeNull();
		mint.resolve(new Map());
		await settle();
		expect(detail.bounty?.title).toBe('second');
		expect(mocks.verify.mock.calls.at(-1)?.[3]).toBe(false);
		expect(mocks.registry.has(`detail:37300:${pubkey}:first`)).toBe(false);
		await vi.advanceTimersByTimeAsync(3100);
		expect(mocks.spent).not.toHaveBeenCalled();
	});

	it.each(['navigation', 'new-event', 'destroy', 'coverage-loss'])(
		'ignores async spent checks invalidated by %s',
		async (change) => {
			mocks.authorizationAvailable = true;
			const source = pledge('first');
			eventStore.add(source);
			mocks.build.mockResolvedValue(new Map([['proof', source.id]]));
			mocks.verify.mockResolvedValue(new Map([[source.id, verified(source)]]));
			const spent = deferred<string[]>();
			mocks.spent.mockReturnValueOnce(spent.promise);
			await loadDetail();
			ready();
			await settle();
			await vi.advanceTimersByTimeAsync(3100);
			expect(mocks.spent).toHaveBeenCalledTimes(1);
			const signal = mocks.spent.mock.calls[0][2].signal as AbortSignal;
			expect(signal.aborted).toBe(false);
			if (change === 'navigation') await loadDetail('second');
			else if (change === 'new-event') eventStore.add(pledge('first'));
			else if (change === 'destroy') detail.destroy();
			else mocks.related.at(-1)!(coverage('disconnected'));
			expect(signal.aborted).toBe(true);
			spent.resolve(['old-scope-pledge']);
			await settle();
			expect(detail.spentPledgeIds.size).toBe(0);
		}
	);

	it('skips global proof ownership subscriptions when claim authorization is unavailable', async () => {
		await loadDetail();
		expect(mocks.global).toHaveLength(0);
		bountyList.init();
		await settle();
		expect(mocks.global).toHaveLength(0);
	});

	it('cached detail stays incomplete; loss withdraws a ready projection before async verification', async () => {
		mocks.authorizationAvailable = true;
		await loadDetail();
		expect(detail.bounty?.title).toBe('first');
		expect(detail.projection?.financialDataComplete).toBe(false);
		ready();
		await settle();
		expect(detail.projection?.financialDataComplete).toBe(true);
		const blocked = deferred<Map<string, string>>();
		mocks.build.mockReturnValueOnce(blocked.promise);
		mocks.global.at(-1)!(coverage('disconnected'));
		expect(detail.projection?.financialDataComplete).toBe(false);
		expect(detail.projection?.votingPowerByPubkey.size).toBe(0);
		expect(detail.projection?.consensus.state).toBe('incomplete');
		expect(detail.stale).toBe(true);
		expect(mocks.registry.size).toBe(0);
		expect(detail.bounty?.title).toBe('first');
		await settle();
		blocked.resolve(new Map());
		await settle();
		expect(detail.projection?.financialDataComplete).toBe(false);
	});

	it('coalesces a flood during verification into one rerun and rejects old-scope results/callbacks', async () => {
		mocks.authorizationAvailable = true;
		await loadDetail();
		const oldRelated = mocks.related.at(-1)!;
		const oldGlobal = mocks.global.at(-1)!;
		const blocked = deferred<Map<string, string>>();
		mocks.build.mockClear().mockReturnValueOnce(blocked.promise);
		ready();
		await settle();
		expect(mocks.build).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 100; i++) oldRelated(coverage('loading'));
		await settle();
		expect(mocks.build).toHaveBeenCalledTimes(1);
		await loadDetail('second');
		oldRelated(coverage('ready'));
		oldGlobal(coverage('ready'));
		expect(detail.relatedEventsComplete).toBe(false);
		blocked.resolve(new Map());
		await settle();
		expect(mocks.build).toHaveBeenCalledTimes(2);
		expect(detail.bounty?.title).toBe('second');
		expect(detail.projection?.financialDataComplete).toBe(false);
		expect(mocks.registry.has(`detail:37300:${pubkey}:first`)).toBe(false);
	});

	it('home feed invalidates synchronously, serializes rebuilds and ignores destroyed loaders', async () => {
		mocks.authorizationAvailable = true;
		eventStore.add(bounty('home'));
		bountyList.init();
		await settle();
		ready();
		await settle();
		expect(mocks.registry.get('home')?.[0].financialDataComplete).toBe(true);
		const blocked = deferred<Map<string, string>>();
		mocks.build.mockClear().mockReturnValueOnce(blocked.promise);
		const oldGlobal = mocks.global.at(-1)!;
		oldGlobal(coverage('truncated'));
		expect(bountyList.stale).toBe(true);
		expect(mocks.registry.has('home')).toBe(false);
		await settle();
		for (let i = 0; i < 100; i++) oldGlobal(coverage('truncated'));
		await settle();
		expect(mocks.build).toHaveBeenCalledTimes(1);
		blocked.resolve(new Map());
		await settle();
		expect(mocks.build).toHaveBeenCalledTimes(2);
		expect(mocks.registry.get('home')?.[0].financialDataComplete).toBe(false);
		bountyList.destroy();
		oldGlobal(coverage('ready'));
		await settle();
		expect(bountyList.coverage.global).toBeNull();
		expect(mocks.registry.has('home')).toBe(false);
	});

	it('does not start old home loaders when cache hydration resolves after re-init', async () => {
		mocks.authorizationAvailable = true;
		const blocked = deferred<void>();
		mocks.cache.mockReturnValueOnce(blocked.promise);
		bountyList.init();
		bountyList.destroy();
		bountyList.init();
		await settle();
		expect(mocks.global).toHaveLength(1);
		blocked.resolve();
		await settle();
		expect(mocks.global).toHaveLength(1);
	});

	it('clears verification errors on subsequent successful rebuild and on destroy', async () => {
		mocks.build.mockRejectedValueOnce(new Error('transient failure'));
		await loadDetail();
		expect(detail.error).toBe('Financial verification unavailable');

		// Trigger a subsequent successful rebuild
		ready();
		await settle();
		expect(detail.error).toBeNull();

		// Trigger another failure then verify destroy() clears error
		mocks.build.mockRejectedValueOnce(new Error('transient failure'));
		eventStore.add(pledge('first'));
		await settle();
		expect(detail.error).toBe('Financial verification unavailable');
		detail.destroy();
		expect(detail.error).toBeNull();
	});
});
