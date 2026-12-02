// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HasKeysetKeys, Proof, Wallet } from '@cashu/cashu-ts';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

const mocks = vi.hoisted(() => ({ dleq: vi.fn(() => true) }));
vi.mock('$lib/cashu/lazy', () => ({ getCashu: vi.fn(async () => ({ hasValidDleq: mocks.dleq })) }));
vi.mock('$lib/cashu/mint', () => ({ getWallet: vi.fn() }));

import { clearProofIssuanceCache, verifyProofIssuance } from '$lib/cashu/financial-verifier';

const key = `02${'a'.repeat(64)}`;
function proof(id = 'keyset'): Proof {
	return {
		id,
		amount: 1,
		secret: 'secret',
		C: key,
		dleq: { e: '1'.repeat(64), s: '2'.repeat(64), r: '3'.repeat(64) }
	};
}

function wallet(
	provider = async (id: string): Promise<HasKeysetKeys> => ({ id, keys: { 1: key } })
) {
	const ensure = vi.fn(provider);
	const checkStates = vi.fn();
	return {
		ensure,
		checkStates,
		wallet: {
			keyChain: { ensureKeysetKeys: ensure },
			checkProofsStates: checkStates
		} as unknown as Wallet
	};
}

beforeEach(() => {
	clearProofIssuanceCache();
	vi.clearAllMocks();
	mocks.dleq.mockReturnValue(true);
});
afterEach(() => clearProofIssuanceCache());

describe('bounded manual issuance verification', () => {
	it('coalesces same-wallet/keyset loading but checks every proof independently', async () => {
		const mint = wallet();
		const second = { ...proof(), secret: 'different-secret' };
		expect(
			await Promise.all([
				verifyProofIssuance(proof(), mint.wallet),
				verifyProofIssuance(second, mint.wallet)
			])
		).toEqual(['valid', 'valid']);
		expect(mint.ensure).toHaveBeenCalledTimes(1);
		expect(mocks.dleq).toHaveBeenCalledTimes(2);
		expect(mint.checkStates).not.toHaveBeenCalled();
		mocks.dleq.mockReturnValueOnce(false);
		expect(await verifyProofIssuance(second, mint.wallet)).toBe('invalid');
		expect(mint.ensure).toHaveBeenCalledTimes(1);
	});

	it('never reuses another wallet/mint or keyset namespace', async () => {
		const first = wallet();
		const second = wallet();
		await verifyProofIssuance(proof(), first.wallet);
		await verifyProofIssuance(proof(), second.wallet);
		await verifyProofIssuance(proof('other-keyset'), first.wallet);
		expect(first.ensure.mock.calls).toEqual([['keyset'], ['other-keyset']]);
		expect(second.ensure).toHaveBeenCalledWith('keyset');
	});

	it('retains only 32 immutable public keysets in LRU order', async () => {
		const mint = wallet();
		for (let i = 0; i < SECURITY_LIMITS.maxMintCacheEntries; i++) {
			await verifyProofIssuance(proof(`${i}`), mint.wallet);
		}
		await verifyProofIssuance(proof('0'), mint.wallet);
		await verifyProofIssuance(proof('extra'), mint.wallet);
		await verifyProofIssuance(proof('0'), mint.wallet);
		expect(mint.ensure).toHaveBeenCalledTimes(33);
		await verifyProofIssuance(proof('1'), mint.wallet);
		expect(mint.ensure).toHaveBeenCalledTimes(34);
	});

	it('snapshots key material instead of caching mutable keyset metadata', async () => {
		const keys = { 1: key };
		const mint = wallet(async (id) => ({ id, keys }));
		await verifyProofIssuance(proof(), mint.wallet);
		keys[1] = `03${'b'.repeat(64)}`;
		await verifyProofIssuance(proof(), mint.wallet);
		const cached = mocks.dleq.mock.calls[1] as unknown as [Proof, HasKeysetKeys];
		expect(cached[1].keys[1]).toBe(key);
		expect(Object.isFrozen(cached[1])).toBe(true);
		expect(Object.isFrozen(cached[1].keys)).toBe(true);
	});

	it('bounds active work to four and pending work to 256; overflow never fetches or verifies', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const mint = wallet(async (id) => {
			await gate;
			return { id, keys: { 1: key } };
		});
		const count = SECURITY_LIMITS.maxVerificationConcurrency + SECURITY_LIMITS.maxVerificationQueue;
		const jobs = Array.from({ length: count }, (_, i) =>
			verifyProofIssuance(proof(`${i}`), mint.wallet)
		);
		expect(await verifyProofIssuance(proof('overflow'), mint.wallet)).toBe('invalid');
		await vi.waitFor(() => expect(mint.ensure).toHaveBeenCalledTimes(4));
		expect(mocks.dleq).not.toHaveBeenCalled();
		release();
		expect((await Promise.all(jobs)).every((result) => result === 'valid')).toBe(true);
		expect(mint.ensure).toHaveBeenCalledTimes(count);
		expect(mocks.dleq).toHaveBeenCalledTimes(count);
	});

	it('reset fails old callers closed and prevents stale keysets/results from entering the new lifecycle', async () => {
		let release!: (value: HasKeysetKeys) => void;
		const mint = wallet(
			() =>
				new Promise((resolve) => {
					release = resolve;
				})
		);
		const old = verifyProofIssuance(proof(), mint.wallet);
		await vi.waitFor(() => expect(mint.ensure).toHaveBeenCalledTimes(1));
		clearProofIssuanceCache();
		expect(await old).toBe('invalid');
		release({ id: 'keyset', keys: { 1: key } });
		mint.ensure.mockResolvedValue({ id: 'keyset', keys: { 1: key } });
		expect(await verifyProofIssuance(proof(), mint.wallet)).toBe('valid');
		expect(mint.ensure).toHaveBeenCalledTimes(2);
		expect(mocks.dleq).toHaveBeenCalledTimes(1);
	});

	it('does not retain failed keyset requests and releases the queue after errors', async () => {
		const mint = wallet();
		mint.ensure.mockRejectedValueOnce(new Error('sensitive payload'));
		expect(await verifyProofIssuance(proof(), mint.wallet)).toBe('invalid');
		expect(await verifyProofIssuance(proof(), mint.wallet)).toBe('valid');
		expect(mint.ensure).toHaveBeenCalledTimes(2);
		mocks.dleq.mockImplementationOnce(() => {
			throw new Error('bad proof');
		});
		expect(await verifyProofIssuance(proof(), mint.wallet)).toBe('invalid');
		expect(await verifyProofIssuance(proof(), mint.wallet)).toBe('valid');
	});

	it.each([
		{ id: 'wrong', keys: { 1: key } },
		{ id: 'keyset', keys: {} as HasKeysetKeys['keys'] },
		{ id: 'keyset', keys: { 1: 'not a key' } }
	])('rejects malformed or mismatched keysets %j', async (keys) => {
		const mint = wallet(async () => keys);
		expect(await verifyProofIssuance(proof(), mint.wallet)).toBe('invalid');
		expect(mocks.dleq).not.toHaveBeenCalled();
	});

	it('rejects oversized proof input before admission or key loading', async () => {
		const mint = wallet();
		const oversized = { ...proof(), secret: 'x'.repeat(SECURITY_LIMITS.maxTokenCharacters) };
		expect(await verifyProofIssuance(oversized, mint.wallet)).toBe('invalid');
		expect(mint.ensure).not.toHaveBeenCalled();
		expect(mocks.dleq).not.toHaveBeenCalled();
	});

	it('snapshots proof evidence before asynchronous work', async () => {
		const mint = wallet();
		const mutable = proof();
		const result = verifyProofIssuance(mutable, mint.wallet);
		mutable.secret = 'replacement';
		mutable.dleq!.e = 'replacement';
		await expect(result).resolves.toBe('valid');
		expect(mocks.dleq).toHaveBeenCalledWith(proof(), expect.anything());
	});
});
