// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const tokenInfo = {
	mint: 'https://mint.example',
	amount: 21,
	unit: 'sat',
	proofs: [{ id: 'keyset', amount: 21, secret: 'secret', C: 'point' }]
};
const condition: {
	target: string;
	primaryKeys: string[];
	refundKeys: string[];
	locktime: number | null;
	nSigs: number;
	nSigsRefund: number;
	sigFlag: string;
} = {
	target: `02${'a'.repeat(64)}`,
	primaryKeys: [`02${'a'.repeat(64)}`],
	refundKeys: [],
	locktime: null,
	nSigs: 1,
	nSigsRefund: 1,
	sigFlag: 'SIG_INPUTS'
};

vi.mock('$lib/cashu/token', () => ({ decodeToken: vi.fn(async () => tokenInfo) }));
vi.mock('$lib/cashu/pledge-verification', () => ({
	inspectP2PKProof: vi.fn(async () => condition)
}));
vi.mock('$lib/cashu/financial-verifier', () => ({
	verifyProofIssuance: vi.fn(async () => 'valid')
}));
vi.mock('$lib/utils/env', () => ({ assertPaymentWritesEnabled: vi.fn() }));

import {
	normalizeMinibitsPaymentPubkey,
	verifyManualP2PKToken,
	verifySourceProofsSpent
} from '$lib/cashu/manual-token-verifier';
import { assertMintAccess, type MintAccess } from '$lib/cashu/mint-access';
import { assertPaymentWritesEnabled } from '$lib/utils/env';

function wallet(
	states: Array<{ state: 'UNSPENT' | 'SPENT' | 'PENDING' }> = [{ state: 'UNSPENT' }]
) {
	return vi.fn(async () => ({
		getMintInfo: () => ({ isSupported: () => ({ supported: true }) }),
		checkProofsStates: vi.fn(async () => states)
	}));
}

describe('manual Minibits token verification', () => {
	beforeEach(() => {
		condition.target = `02${'a'.repeat(64)}`;
		condition.locktime = null;
		condition.refundKeys = [];
		condition.nSigs = 1;
		condition.sigFlag = 'SIG_INPUTS';
	});

	it('passes a scoped capability only after local checks, then revokes it', async () => {
		let permission!: MintAccess;
		const provider = vi.fn(async (mint: string, access?: MintAccess) => {
			permission = access!;
			expect(assertMintAccess(mint, access)).toBe(tokenInfo.mint);
			expect(() => assertMintAccess('https://other.example', access)).toThrow();
			return wallet()();
		});
		const expected = { mintUrl: tokenInfo.mint, amount: 21, paymentPubkey: condition.target };
		expect((await verifyManualP2PKToken('cashuBtoken', expected, provider)).valid).toBe(true);
		expect(() => assertMintAccess(tokenInfo.mint, permission)).toThrow();
		provider.mockClear();
		condition.locktime = 123;
		expect((await verifyManualP2PKToken('cashuBtoken', expected, provider)).valid).toBe(false);
		expect(provider).not.toHaveBeenCalled();
	});

	it('preserves the payment-write gate before any wallet contact', async () => {
		vi.mocked(assertPaymentWritesEnabled).mockImplementationOnce(() => {
			throw new Error('Payment writes are disabled in this build');
		});
		const provider = wallet();
		expect(await verifySourceProofsSpent('cashuBsource', tokenInfo.mint, provider)).toMatchObject({
			spent: false,
			error: 'Payment writes are disabled in this build'
		});
		expect(provider).not.toHaveBeenCalled();
	});

	it.each([
		{ states: [] },
		{ states: [{ state: 'UNKNOWN' }] },
		{ states: [null] },
		{ states: [{ state: 'SPENT' }, { state: 'SPENT' }] }
	])('rejects incomplete or unknown source states $states', async ({ states }) => {
		const provider = vi.fn(async () => ({
			getMintInfo: () => ({ isSupported: () => ({ supported: true }) }),
			checkProofsStates: vi.fn(async () => states as Array<{ state: string }>)
		}));
		expect(await verifySourceProofsSpent('cashuBsource', tokenInfo.mint, provider)).toMatchObject({
			spent: false,
			error: expect.stringContaining('proof states')
		});
	});

	it('sanitizes external failures rather than exposing their token payload', async () => {
		const provider = vi.fn(async () => {
			throw new Error('cashuBSECRET');
		});
		expect(await verifySourceProofsSpent('cashuBsource', tokenInfo.mint, provider)).toEqual({
			spent: false,
			error: 'Source check failed'
		});
	});

	it('preserves compressed key parity and rejects parity-less keys', () => {
		const key = 'a'.repeat(64);
		expect(normalizeMinibitsPaymentPubkey(`02${key.toUpperCase()}`)).toBe(`02${key}`);
		expect(normalizeMinibitsPaymentPubkey(`03${key}`)).toBe(`03${key}`);
		expect(() => normalizeMinibitsPaymentPubkey(key)).toThrow('complete');
		expect(() => normalizeMinibitsPaymentPubkey('nsec1not-a-public-key')).toThrow();
	});

	it('accepts only an exact, unspent, permanent SIG_INPUTS P2PK token', async () => {
		await expect(
			verifyManualP2PKToken(
				'cashuBtoken',
				{
					mintUrl: tokenInfo.mint,
					amount: 21,
					paymentPubkey: `02${'a'.repeat(64)}`
				},
				wallet()
			)
		).resolves.toMatchObject({ valid: true, paymentPubkey: `02${'a'.repeat(64)}` });

		condition.locktime = 123;
		await expect(
			verifyManualP2PKToken(
				'cashuBtoken',
				{
					mintUrl: tokenInfo.mint,
					amount: 21,
					paymentPubkey: `02${'a'.repeat(64)}`
				},
				wallet()
			)
		).resolves.toMatchObject({ valid: false, error: expect.stringContaining('no locktime') });
	});

	it('fails closed on amount, target, and proof-state mismatches', async () => {
		await expect(
			verifyManualP2PKToken(
				'cashuBtoken',
				{
					mintUrl: tokenInfo.mint,
					amount: 20,
					paymentPubkey: `02${'a'.repeat(64)}`
				},
				wallet()
			)
		).resolves.toMatchObject({ valid: false, error: expect.stringContaining('exactly 20') });

		condition.target = `02${'b'.repeat(64)}`;
		await expect(
			verifyManualP2PKToken(
				'cashuBtoken',
				{
					mintUrl: tokenInfo.mint,
					amount: 21,
					paymentPubkey: `02${'a'.repeat(64)}`
				},
				wallet()
			)
		).resolves.toMatchObject({ valid: false, error: expect.stringContaining('entered Minibits') });

		condition.target = `02${'a'.repeat(64)}`;
		await expect(
			verifyManualP2PKToken(
				'cashuBtoken',
				{
					mintUrl: tokenInfo.mint,
					amount: 21,
					paymentPubkey: `02${'a'.repeat(64)}`
				},
				wallet([{ state: 'SPENT' }])
			)
		).resolves.toMatchObject({ valid: false, error: expect.stringContaining('unspent') });
	});

	it('permits retraction only after every source proof is spent', async () => {
		await expect(
			verifySourceProofsSpent('cashuBsource', tokenInfo.mint, wallet([{ state: 'SPENT' }]))
		).resolves.toEqual({ spent: true });
		await expect(
			verifySourceProofsSpent('cashuBsource', tokenInfo.mint, wallet())
		).resolves.toMatchObject({ spent: false, error: expect.stringContaining('Revert') });
	});

	it('rejects same-secret proof inflation even with distinct id, C, and denominations', async () => {
		const originalProofs = tokenInfo.proofs;
		tokenInfo.proofs = [
			{ id: 'keyset-a', amount: 10, secret: 'shared-secret', C: 'point-a' },
			{ id: 'keyset-b', amount: 11, secret: 'shared-secret', C: 'point-b' }
		];
		const provider = wallet([{ state: 'UNSPENT' }, { state: 'UNSPENT' }]);
		try {
			const result = await verifyManualP2PKToken(
				'cashuBduplicate-secret',
				{
					mintUrl: tokenInfo.mint,
					amount: 21,
					paymentPubkey: `02${'a'.repeat(64)}`
				},
				provider
			);
			expect(result).toEqual({
				valid: false,
				error: 'Token contains duplicate proofs'
			});
			expect(provider).not.toHaveBeenCalled();
		} finally {
			tokenInfo.proofs = originalProofs;
		}
	});
});
