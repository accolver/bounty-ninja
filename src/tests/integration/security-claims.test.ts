// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStore } from 'applesauce-core';
import { finalizeEvent, getPublicKey, verifyEvent, type EventTemplate } from 'nostr-tools';
import {
	OutputData,
	createBlindSignature,
	createDLEQProof,
	getPubKeyFromPrivKey,
	pointFromHex,
	type Wallet
} from '@cashu/cashu-ts';
import {
	bountyBlueprint,
	pledgeBlueprint,
	solutionBlueprint,
	voteBlueprint,
	payoutBlueprint
} from '$lib/bounty/blueprints';
import {
	parseBountyDetail,
	parsePayout,
	parsePledge,
	parseSolution,
	parseVote
} from '$lib/bounty/helpers';
import { projectFinancialState } from '$lib/bounty/financial-state';
import { validatePayout } from '$lib/bounty/payout-validation';
import type { FinancialProjection, FinancialProjectionInput, Pledge } from '$lib/bounty/types';
import {
	buildGlobalProofOwnership,
	verifyPledgesForBounty,
	verifyPayoutsForBounty,
	verifyProofIssuance
} from '$lib/cashu/financial-verifier';
import { inspectP2PKProof, validatePledge } from '$lib/cashu/pledge-verification';
import { getProofIdentities } from '$lib/cashu/proof-identity';
import { decodeToken, encodeToken } from '$lib/cashu/token';
import { getWallet } from '$lib/cashu/mint';
import {
	PROOF_CLAIM_AUTHORIZATION_AVAILABLE,
	PROOF_CLAIM_POLICY_VERSION,
	PROOF_CLAIM_UNAVAILABLE_MESSAGE,
	assertProofClaimAuthorizationAvailable
} from '$lib/cashu/proof-claim-policy';
import { arePaymentWritesEnabled, assertPaymentWritesEnabled } from '$lib/utils/env';
import { deriveReputation } from '$lib/reputation/score';

// Only environment/network boundaries are mocked. The policy, decoder, signature
// checks, public-claim runtime, projection, payout validation and reputation are real.
vi.mock('$env/dynamic/public', () => ({ env: { PUBLIC_PAYMENT_WRITES_ENABLED: 'true' } }));
vi.mock('$lib/cashu/mint', () => ({
	getWallet: vi.fn(() => {
		throw new Error('Public claims must not contact a wallet');
	})
}));

const NOW = 1_900_000_000;
const MINT = 'https://mint.example';
const CREATOR = new Uint8Array(32).fill(1);
const OWNER = new Uint8Array(32).fill(2);
const COPIER = new Uint8Array(32).fill(3);
const SOLVER = new Uint8Array(32).fill(4);
const MINT_KEY = new Uint8Array(32).fill(5);
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const PAYMENT_KEY = hex(getPubKeyFromPrivKey(new Uint8Array(32).fill(6)));
const SOLVER_PAYMENT_KEY = hex(getPubKeyFromPrivKey(new Uint8Array(32).fill(7)));
const KEYSET = { id: '009a1f293253e41e', keys: { 1: hex(getPubKeyFromPrivKey(MINT_KEY)) } };

function signed(template: EventTemplate, key: Uint8Array, createdAt: number) {
	const event = finalizeEvent({ ...template, created_at: createdAt }, key);
	// Verify an uncached copy, rather than relying on finalizeEvent's verified symbol.
	expect(verifyEvent(JSON.parse(JSON.stringify(event)))).toBe(true);
	return event;
}

async function issuedToken(paymentKey: string) {
	const output = OutputData.createSingleP2PKData({ pubkey: paymentKey }, 1, KEYSET.id);
	const blinded = pointFromHex(output.blindedMessage.B_);
	const signature = createBlindSignature(blinded, MINT_KEY, 1, KEYSET.id);
	const dleq = createDLEQProof(blinded, MINT_KEY);
	const proof = output.toProof(
		{
			id: KEYSET.id,
			amount: 1,
			C_: signature.C_.toHex(true),
			dleq: { e: hex(dleq.e), s: hex(dleq.s) }
		},
		KEYSET
	);
	const token = await encodeToken([proof], MINT);
	const decoded = await decodeToken(token);
	expect(decoded).not.toBeNull();
	// Offline fixture validation against the exact mint keyset; no mint I/O.
	const fixtureWallet = { keyChain: { ensureKeysetKeys: async () => KEYSET } } as unknown as Wallet;
	await expect(verifyProofIssuance(decoded!.proofs[0], fixtureWallet)).resolves.toBe('valid');
	expect(await inspectP2PKProof(decoded!.proofs[0].secret)).toMatchObject({
		target: paymentKey,
		primaryKeys: [paymentKey],
		refundKeys: [],
		locktime: null,
		nSigs: 1,
		sigFlag: 'SIG_INPUTS'
	});
	return token;
}

function bounty(dTag: string) {
	const event = signed(
		bountyBlueprint({
			dTag,
			title: 'Claim authorization regression',
			description: 'Public test fixture',
			rewardAmount: 1,
			mintUrl: MINT
		}),
		CREATOR,
		1
	);
	return parseBountyDetail(event, [], [], [], [], [])!;
}

const originalBounty = bounty('original');
const otherBounty = bounty('other');
const address = (item: typeof originalBounty) => `37300:${item.pubkey}:${item.dTag}`;
let sourceToken: string;
let outputToken: string;

function claim(target = originalBounty, key = OWNER, createdAt = 20): Pledge {
	return parsePledge(
		signed(
			pledgeBlueprint({
				bountyAddress: address(target),
				creatorPubkey: target.pubkey,
				paymentPubkey: PAYMENT_KEY,
				amount: 1,
				cashuToken: sourceToken,
				mintUrl: MINT
			}),
			key,
			createdAt
		)
	)!;
}

function settlement(source: Pledge, key: Uint8Array) {
	const solution = parseSolution(
		signed(
			solutionBlueprint({
				bountyAddress: source.bountyAddress,
				creatorPubkey: originalBounty.pubkey,
				paymentPubkey: SOLVER_PAYMENT_KEY,
				description: 'A signed solution'
			}),
			SOLVER,
			40
		)
	)!;
	const vote = parseVote(
		signed(
			voteBlueprint({
				bountyAddress: source.bountyAddress,
				solutionId: solution.id,
				solutionAuthor: solution.pubkey,
				choice: 'approve'
			}),
			key,
			50
		)
	)!;
	const payout = parsePayout(
		signed(
			payoutBlueprint({
				bountyAddress: source.bountyAddress,
				sourcePledgeId: source.id,
				solutionId: solution.id,
				solverPubkey: solution.pubkey,
				paymentPubkey: SOLVER_PAYMENT_KEY,
				amount: 1,
				cashuToken: outputToken,
				mintUrl: MINT
			}),
			key,
			60
		),
		[source.pubkey]
	)!;
	expect(solution).not.toBeNull();
	expect(vote).not.toBeNull();
	expect(payout).not.toBeNull();
	return { solution, vote, payout };
}

function expectNoAuthority(projection: FinancialProjection, claims: Pledge[]) {
	expect(projection.policyVersion).toBe(2);
	expect(projection.unavailablePledges.map((item) => item.id).sort()).toEqual(
		claims.map((item) => item.id).sort()
	);
	expect(projection.pendingPledges).toEqual([]);
	expect(projection.invalidPledges).toEqual([]);
	expect(projection.validatedPledges).toEqual([]);
	expect(projection.activePledges).toEqual([]);
	expect(projection.proofOwners.size).toBe(0);
	expect(projection.validatedFunding).toBe(0);
	expect(projection.votingPowerByPubkey.size).toBe(0);
	expect(projection.consensus.state).toBe('none');
	expect(projection.validPayouts).toEqual([]);
	for (const validation of projection.payoutValidations) {
		expect(validation).toMatchObject({ status: 'unavailable', reasons: ['ownership_unverified'] });
	}
	expect(projection.releaseProgress).toEqual({
		requiredPledgeIds: new Set(),
		releasedPledgeIds: new Set(),
		releasedAmount: 0,
		totalAmount: 0,
		complete: false
	});
	expect(projection.status).toBe('draft');
	for (const key of [CREATOR, OWNER, COPIER, SOLVER]) {
		expect(deriveReputation(getPublicKey(key), [projection])).toEqual(
			deriveReputation(getPublicKey(key), [])
		);
	}
}

describe('F2 CURRENT POLICY — signed public claims through the real runtime', () => {
	beforeAll(async () => {
		sourceToken = await issuedToken(PAYMENT_KEY);
		outputToken = await issuedToken(SOLVER_PAYMENT_KEY);
	});
	beforeEach(() => vi.clearAllMocks());

	it('keeps claim authorization unavailable independently of enabled payment writes', () => {
		expect(arePaymentWritesEnabled()).toBe(true);
		expect(() => assertPaymentWritesEnabled()).not.toThrow();
		expect(PROOF_CLAIM_POLICY_VERSION).toBe(2);
		expect(PROOF_CLAIM_AUTHORIZATION_AVAILABLE).toBe(false);
		expect(assertProofClaimAuthorizationAvailable).toThrow(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
	});

	it('does not mistake genuine issuance, a matching permanent lock and UNSPENT for ownership', async () => {
		const pledge = claim();
		const decoded = (await decodeToken(pledge.cashuToken))!;
		const identities = await getProofIdentities(decoded.mint, decoded.proofs);
		const result = validatePledge({
			pledge,
			bountyAddress: pledge.bountyAddress,
			bountyMint: MINT,
			decoded,
			proofIdentities: identities,
			duplicateProofs: new Set(),
			conditions: await Promise.all(decoded.proofs.map((proof) => inspectP2PKProof(proof.secret))),
			// NUT-07 is supplied evidence in this pure boundary, not a live mint request.
			proofStates: [{ Y: identities[0], state: 'UNSPENT', witness: null }],
			issuanceEvidence: ['valid'],
			nut11Supported: true,
			checkedAt: NOW,
			validUntil: NOW + 300
		});
		expect(result).toMatchObject({
			status: 'unavailable',
			policyVersion: 2,
			issuanceAuthentic: true,
			proofState: 'unspent',
			decodedAmount: 1,
			reasons: ['ownership_unverified']
		});
		expect(getWallet).not.toHaveBeenCalled();
	});

	const attacks = [
		{
			name: 'same-bounty copied proof and payment key',
			target: originalBounty,
			key: COPIER,
			time: 30
		},
		{
			name: 'cross-bounty reuse by the same Nostr signer',
			target: otherBounty,
			key: OWNER,
			time: 30
		},
		{
			name: 'cross-bounty copied proof and payment key by a different signer',
			target: otherBounty,
			key: COPIER,
			time: 30
		},
		{
			name: 'backdated copy preceding the original claim',
			target: originalBounty,
			key: COPIER,
			time: 10
		}
	];
	for (const attack of attacks) {
		it.each(['copy-only', 'original-first', 'copy-first'] as const)(
			`${attack.name}: %s`,
			async (order) => {
				const original = claim();
				const copy = claim(attack.target, attack.key, attack.time);
				expect(copy.cashuToken).toBe(original.cashuToken);
				expect(copy.paymentPubkey).toBe(original.paymentPubkey);
				expect(copy.id).not.toBe(original.id);
				const claims =
					order === 'copy-only'
						? [copy]
						: order === 'original-first'
							? [original, copy]
							: [copy, original];
				const { solution, vote, payout } = settlement(copy, attack.key);
				const store = new EventStore();
				for (const event of [
					originalBounty.event,
					otherBounty.event,
					...claims.map((item) => item.event),
					solution.event,
					vote.event,
					payout.event
				]) {
					store.add(event);
					expect(store.getEvent(event.id)).toBeDefined();
				}
				// Decode the actual admitted public tokens; no token/crypto mocks.
				for (const item of claims) {
					const decoded = await decodeToken(
						store.getEvent(item.id)!.tags.find((tag) => tag[0] === 'cashu')![1]
					);
					expect(decoded).toMatchObject({ mint: MINT, unit: 'sat', amount: 1 });
				}
				const owners = await buildGlobalProofOwnership(claims, [payout]);
				expect(owners.size).toBe(0);
				for (const target of [originalBounty, otherBounty]) {
					const local = claims.filter((item) => item.bountyAddress === address(target));
					const payouts = payout.bountyAddress === address(target) ? [payout] : [];
					const pledges = await verifyPledgesForBounty(target, local, undefined, true);
					const outputs = await verifyPayoutsForBounty(target, payouts, undefined, true);
					expect(pledges.size).toBe(local.length);
					expect(outputs.size).toBe(payouts.length);
					for (const record of [...pledges.values(), ...outputs.values()]) {
						expect(record).toMatchObject({
							status: 'unavailable',
							policyVersion: 2,
							validUntil: null,
							proofIdentities: [],
							reasons: ['ownership_unverified']
						});
					}
					const projection = projectFinancialState({
						bounty: target,
						pledges: local,
						pledgeVerifications: pledges,
						solutions: [solution],
						votes: [vote],
						payouts,
						payoutTokenVerifications: outputs,
						retractions: [],
						relatedEventsComplete: true,
						globalProofSetComplete: true,
						globalProofOwners: owners,
						now: NOW
					});
					expectNoAuthority(projection, local);
				}
				expect(arePaymentWritesEnabled()).toBe(true);
				expect(getWallet).not.toHaveBeenCalled();
			}
		);
	}

	it.each([1, 2])(
		'cannot restore authority from fresh-looking v%s valid records or a forged ownership map',
		async (policyVersion) => {
			const source = claim();
			const { solution, vote, payout } = settlement(source, OWNER);
			const sourceProofs = await getProofIdentities(MINT, (await decodeToken(sourceToken))!.proofs);
			const outputProofs = await getProofIdentities(MINT, (await decodeToken(outputToken))!.proofs);
			const evidence = {
				status: 'valid' as const,
				policyVersion,
				checkedAt: NOW,
				validUntil: NOW + 300,
				normalizedMint: MINT,
				decodedAmount: 1,
				issuanceAuthentic: true,
				reasons: []
			};
			for (const proofState of ['unspent', 'spent'] as const) {
				const input: FinancialProjectionInput = {
					bounty: { ...originalBounty, status: 'completed', totalPledged: 1 },
					pledges: [source],
					solutions: [solution],
					votes: [vote],
					payouts: [payout],
					retractions: [],
					pledgeVerifications: new Map([
						[
							source.id,
							{
								...evidence,
								pledgeId: source.id,
								proofState,
								proofIdentities: sourceProofs
							}
						]
					]),
					payoutTokenVerifications: new Map([
						[
							payout.id,
							{
								...evidence,
								proofState: 'spent',
								proofIdentities: outputProofs,
								p2pkTarget: SOLVER_PAYMENT_KEY
							}
						]
					]),
					globalProofOwners: new Map([
						[sourceProofs[0], source.id],
						[outputProofs[0], payout.id]
					]),
					globalProofSetComplete: true,
					relatedEventsComplete: true,
					now: NOW
				};
				expectNoAuthority(projectFinancialState(input), [source]);
				// Even a caller supplying a winner and active source cannot bypass the
				// payout boundary. Source-spent plus solver-locked output is not binding.
				expect(
					validatePayout(payout, {
						bountyAddress: source.bountyAddress,
						bountyMint: MINT,
						winner: solution,
						activePledgesById: new Map([[source.id, source]]),
						pledgeVerifications: input.pledgeVerifications,
						payoutTokenVerifications: input.payoutTokenVerifications,
						globalProofOwners: input.globalProofOwners,
						globalProofSetComplete: true,
						alreadyReleasedPledgeIds: new Set(),
						now: NOW
					})
				).toMatchObject({
					status: 'unavailable',
					sourcePledgeId: source.id,
					reasons: ['ownership_unverified']
				});
			}
			expect(getWallet).not.toHaveBeenCalled();
		}
	);

	it.each(['missing', 'pending', 'invalid', 'unavailable'] as const)(
		'keeps %s verification claims visible only as unavailable',
		async (status) => {
			const source = claim();
			const records = await verifyPledgesForBounty(originalBounty, [source]);
			if (status === 'missing') records.clear();
			else records.set(source.id, { ...records.get(source.id)!, status });
			expectNoAuthority(
				projectFinancialState({
					bounty: originalBounty,
					pledges: [source],
					pledgeVerifications: records,
					solutions: [],
					votes: [],
					payouts: [],
					payoutTokenVerifications: new Map(),
					retractions: [],
					globalProofOwners: new Map(),
					globalProofSetComplete: true,
					relatedEventsComplete: true,
					now: NOW
				}),
				[source]
			);
			expect(getWallet).not.toHaveBeenCalled();
		}
	);
});
