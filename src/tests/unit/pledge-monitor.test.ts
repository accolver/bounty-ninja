/**
 * Unit tests for informational spent token detection.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pledge, Retraction } from '$lib/bounty/types';
import type { NostrEvent } from 'nostr-tools';
import { PLEDGE_KIND } from '$lib/bounty/kinds';

// Mock all external dependencies before imports
vi.mock('$lib/utils/env', () => ({
	getVoteQuorumFraction: () => 0.66,
	getDefaultMint: () => 'https://mint.example.com'
}));

vi.mock('$lib/cashu/token', () => ({
	decodeToken: vi.fn()
}));

vi.mock('$lib/cashu/mint', () => ({
	getWallet: vi.fn()
}));

import { detectSpentUnretractedPledges } from '$lib/cashu/pledge-monitor.svelte';
import { decodeToken } from '$lib/cashu/token';
import { getWallet } from '$lib/cashu/mint';
import { createMintAccess } from '$lib/cashu/mint-access';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

const PUBKEY_A = 'a'.repeat(64);
const PUBKEY_B = 'b'.repeat(64);
const SIG = 'c'.repeat(128);
const TASK_ADDR = `37300:${PUBKEY_B}:bounty-123`;
const MINT_URL = 'https://mint.example.com';

function makePledge(id: string, pubkey: string = PUBKEY_A): Pledge {
	return {
		event: {
			id,
			pubkey,
			created_at: Math.floor(Date.now() / 1000),
			kind: PLEDGE_KIND,
			tags: [['a', TASK_ADDR]],
			content: '',
			sig: SIG
		},
		id,
		pubkey,
		paymentPubkey: pubkey,
		bountyAddress: TASK_ADDR,
		amount: 1000,
		cashuToken: 'cashuAtoken123',
		mintUrl: MINT_URL,
		createdAt: Math.floor(Date.now() / 1000),
		message: ''
	};
}

function makeRetraction(pledgeEventId: string): Retraction {
	return {
		event: {} as NostrEvent,
		id: 'r'.repeat(64),
		pubkey: PUBKEY_A,
		taskAddress: TASK_ADDR,
		type: 'pledge',
		pledgeEventId,
		reason: '',
		createdAt: Math.floor(Date.now() / 1000),
		hasSolutions: false
	};
}

const mockWallet = {
	checkProofsStates: vi.fn()
};

beforeEach(() => {
	vi.clearAllMocks();
	mockWallet.checkProofsStates.mockReset();
	(decodeToken as ReturnType<typeof vi.fn>).mockResolvedValue({
		mint: MINT_URL,
		proofs: [{ secret: 'test', C: 'test', amount: 1000, id: 'test' }],
		amount: 1000
	});
	(getWallet as ReturnType<typeof vi.fn>).mockResolvedValue(mockWallet);
});

describe('detectSpentUnretractedPledges', () => {
	it('removes a cancelled queued scan before its first decode', async () => {
		let finish!: (states: Array<{ state: string }>) => void;
		const gate = new Promise<Array<{ state: string }>>((resolve) => {
			finish = resolve;
		});
		mockWallet.checkProofsStates.mockImplementation(() => gate);
		const active = Array.from({ length: 4 }, (_, i) =>
			detectSpentUnretractedPledges([makePledge(`${i}`)], [])
		);
		await vi.waitFor(() => expect(mockWallet.checkProofsStates).toHaveBeenCalledTimes(4));
		const controller = new AbortController();
		const queued = detectSpentUnretractedPledges([makePledge('queued')], [], {
			signal: controller.signal
		}).catch((error) => error);
		controller.abort();
		expect(await queued).toMatchObject({ name: 'AbortError' });
		finish([{ state: 'SPENT' }]);
		await Promise.all(active);
		expect(decodeToken).toHaveBeenCalledTimes(4);
		expect(getWallet).toHaveBeenCalledTimes(4);
	});
	it('aborts a slow first proof-state request promptly without decoding the second pledge', async () => {
		let finish!: (states: Array<{ state: string }>) => void;
		mockWallet.checkProofsStates.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				})
		);
		const controller = new AbortController();
		const scan = detectSpentUnretractedPledges([makePledge('first'), makePledge('second')], [], {
			signal: controller.signal
		}).catch((error) => error);
		await vi.waitFor(() => expect(mockWallet.checkProofsStates).toHaveBeenCalledTimes(1));
		controller.abort();
		expect((await scan).name).toBe('AbortError');
		expect(decodeToken).toHaveBeenCalledTimes(1);
		finish([{ state: 'SPENT' }]);
		await Promise.resolve();
		await Promise.resolve();
		expect(decodeToken).toHaveBeenCalledTimes(1);
		expect(getWallet).toHaveBeenCalledTimes(1);
	});

	it('checks cancellation after decoding and after joining a shared wallet load', async () => {
		let finishDecode!: (value: Awaited<ReturnType<typeof decodeToken>>) => void;
		vi.mocked(decodeToken).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishDecode = resolve;
				})
		);
		const controller = new AbortController();
		const scan = detectSpentUnretractedPledges([makePledge('first'), makePledge('second')], [], {
			signal: controller.signal
		}).catch((error) => error);
		await vi.waitFor(() => expect(decodeToken).toHaveBeenCalledTimes(1));
		controller.abort();
		expect((await scan).name).toBe('AbortError');
		finishDecode({
			mint: MINT_URL,
			amount: 1,
			proofs: [{ id: 'id', secret: 's', C: 'c', amount: 1 }]
		});
		await Promise.resolve();
		expect(getWallet).not.toHaveBeenCalled();

		let finishWallet!: (value: Awaited<ReturnType<typeof getWallet>>) => void;
		vi.mocked(getWallet).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishWallet = resolve;
				})
		);
		const next = new AbortController();
		const old = detectSpentUnretractedPledges([makePledge('old')], [], {
			signal: next.signal
		}).catch((error) => error);
		await vi.waitFor(() => expect(getWallet).toHaveBeenCalledTimes(1));
		next.abort();
		expect((await old).name).toBe('AbortError');
		finishWallet(mockWallet as unknown as Awaited<ReturnType<typeof getWallet>>);
		await Promise.resolve();
		await Promise.resolve();
		expect(mockWallet.checkProofsStates).not.toHaveBeenCalled();
	});

	it('stops between SDK proof batches rather than starting the next HTTP request', async () => {
		vi.mocked(decodeToken).mockResolvedValueOnce({
			mint: MINT_URL,
			amount: 101,
			proofs: Array.from({ length: 101 }, (_, i) => ({
				id: 'id',
				secret: `${i}`,
				C: 'c',
				amount: 1
			}))
		});
		const controller = new AbortController();
		mockWallet.checkProofsStates.mockImplementationOnce(async (proofs) => {
			controller.abort();
			return proofs.map(() => ({ state: 'SPENT' }));
		});
		await expect(
			detectSpentUnretractedPledges([makePledge('first')], [], { signal: controller.signal })
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(mockWallet.checkProofsStates).toHaveBeenCalledTimes(1);
		expect(mockWallet.checkProofsStates.mock.calls[0][0]).toHaveLength(100);
	});

	it('admits unknown mints only with an exact scoped capability', async () => {
		const mint = 'https://other.example';
		const access = createMintAccess({ expectedMint: mint, allowMintContact: true });
		vi.mocked(decodeToken).mockResolvedValue({
			mint,
			amount: 1,
			proofs: [{ id: 'id', secret: 's', C: 'c', amount: 1 }]
		});
		mockWallet.checkProofsStates.mockResolvedValue([{ state: 'SPENT' }]);
		const claim = { ...makePledge('p'), mintUrl: mint };
		expect(await detectSpentUnretractedPledges([claim], [], { access })).toEqual(['p']);
		expect(getWallet).toHaveBeenCalledWith(mint, access);
		vi.mocked(getWallet).mockClear();
		expect(
			await detectSpentUnretractedPledges(
				[{ ...claim, mintUrl: 'https://different.example' }],
				[],
				{ access }
			)
		).toEqual([]);
		expect(getWallet).not.toHaveBeenCalled();
	});

	it('refuses oversized scans before decoding any token', async () => {
		expect(
			await detectSpentUnretractedPledges(Array(SECURITY_LIMITS.maxFinancialClaims + 1), [])
		).toEqual([]);
		expect(decodeToken).not.toHaveBeenCalled();
	});
	it.each([
		{ states: [] },
		{ states: [{ state: 'UNKNOWN' }] },
		{ states: [null] },
		{ states: [{ state: 'PENDING' }] },
		{ states: [{ state: 'SPENT' }, { state: 'SPENT' }] }
	])('never accepts empty, unknown, pending, or mismatched states $states', async ({ states }) => {
		mockWallet.checkProofsStates.mockResolvedValue(states);
		expect(await detectSpentUnretractedPledges([makePledge('p')], [])).toEqual([]);
	});

	it('denies automatic contact to an unknown mint, even if getWallet is warm', async () => {
		const pledge = { ...makePledge('p'), mintUrl: 'https://other.example' };
		vi.mocked(decodeToken).mockResolvedValue({
			mint: pledge.mintUrl,
			amount: 1,
			proofs: [{ id: 'id', secret: 's', C: 'c', amount: 1 }]
		});
		expect(await detectSpentUnretractedPledges([pledge], [])).toEqual([]);
		expect(getWallet).not.toHaveBeenCalled();
	});

	it('requires the decoded mint to match the pledge mint before contact', async () => {
		vi.mocked(decodeToken).mockResolvedValue({
			mint: 'https://other.example',
			amount: 1,
			proofs: [{ id: 'id', secret: 's', C: 'c', amount: 1 }]
		});
		expect(await detectSpentUnretractedPledges([makePledge('p')], [])).toEqual([]);
		expect(getWallet).not.toHaveBeenCalled();
	});
	it('returns empty array when all pledges are unspent', async () => {
		mockWallet.checkProofsStates.mockResolvedValue([{ state: 'UNSPENT' }]);
		const pledges = [makePledge('1'.repeat(64))];
		const result = await detectSpentUnretractedPledges(pledges, []);
		expect(result).toEqual([]);
	});

	it('detects spent pledge with no retraction', async () => {
		mockWallet.checkProofsStates.mockResolvedValue([{ state: 'SPENT' }]);
		const pledgeId = '1'.repeat(64);
		const pledges = [makePledge(pledgeId)];
		const result = await detectSpentUnretractedPledges(pledges, []);
		expect(result).toEqual([pledgeId]);
	});

	it('skips already-retracted pledges', async () => {
		mockWallet.checkProofsStates.mockResolvedValue([{ state: 'SPENT' }]);
		const pledgeId = '1'.repeat(64);
		const pledges = [makePledge(pledgeId)];
		const retractions = [makeRetraction(pledgeId)];
		const result = await detectSpentUnretractedPledges(pledges, retractions);
		expect(result).toEqual([]);
	});

	it('handles multiple pledges — only returns spent unretracted ones', async () => {
		const pledgeA = { ...makePledge('1'.repeat(64)), cashuToken: 'cashuA_token_A' };
		const pledgeB = { ...makePledge('2'.repeat(64)), cashuToken: 'cashuA_token_B' };
		const pledgeC = { ...makePledge('3'.repeat(64)), cashuToken: 'cashuA_token_C' };

		// A: spent, B: unspent, C: spent but retracted
		mockWallet.checkProofsStates
			.mockResolvedValueOnce([{ state: 'SPENT' }]) // A
			.mockResolvedValueOnce([{ state: 'UNSPENT' }]) // B
			.mockResolvedValueOnce([{ state: 'SPENT' }]); // C (won't be checked — retracted)

		const retractions = [makeRetraction('3'.repeat(64))];
		const result = await detectSpentUnretractedPledges([pledgeA, pledgeB, pledgeC], retractions);
		expect(result).toEqual(['1'.repeat(64)]);
	});

	it('handles mint errors gracefully — treats as not spent', async () => {
		(getWallet as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Connection refused'));
		const pledges = [makePledge('1'.repeat(64))];
		const result = await detectSpentUnretractedPledges(pledges, []);
		expect(result).toEqual([]);
	});

	it('handles token decode failure gracefully', async () => {
		(decodeToken as ReturnType<typeof vi.fn>).mockResolvedValue(null);
		const pledges = [makePledge('1'.repeat(64))];
		const result = await detectSpentUnretractedPledges(pledges, []);
		expect(result).toEqual([]);
	});

	it('detects partial spend when only some proofs in a pledge are spent', async () => {
		vi.mocked(decodeToken).mockResolvedValue({
			mint: MINT_URL,
			amount: 1000,
			proofs: [
				{ id: 'k1', secret: 's1', C: 'c1', amount: 500 },
				{ id: 'k2', secret: 's2', C: 'c2', amount: 500 }
			]
		});
		mockWallet.checkProofsStates.mockResolvedValue([{ state: 'SPENT' }, { state: 'UNSPENT' }]);
		const pledgeId = '1'.repeat(64);
		expect(await detectSpentUnretractedPledges([makePledge(pledgeId)], [])).toEqual([pledgeId]);
	});

	it('ignores forged retractions with wrong author or wrong bounty address', async () => {
		mockWallet.checkProofsStates.mockResolvedValue([{ state: 'SPENT' }]);
		const pledgeId = '1'.repeat(64);
		const wrongAuthor: Retraction = { ...makeRetraction(pledgeId), pubkey: PUBKEY_B };
		const wrongBounty: Retraction = {
			...makeRetraction(pledgeId),
			taskAddress: `37300:${PUBKEY_B}:other-bounty`
		};
		expect(
			await detectSpentUnretractedPledges([makePledge(pledgeId)], [wrongAuthor, wrongBounty])
		).toEqual([pledgeId]);
	});
});
