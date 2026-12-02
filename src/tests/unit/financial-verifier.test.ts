// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Wallet } from '@cashu/cashu-ts';
import type { Bounty, Payout, Pledge } from '$lib/bounty/types';
import {
	buildGlobalProofOwnership,
	CASHU_TOKEN_VERIFICATION_POLICY_VERSION,
	verifyPayoutsForBounty,
	verifyPledgesForBounty,
	type FinancialVerifierDependencies
} from '$lib/cashu/financial-verifier';
import { PROOF_CLAIM_AUTHORIZATION_AVAILABLE } from '$lib/cashu/proof-claim-policy';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import type { ProofIdentity } from '$lib/cashu/types';

vi.mock('$lib/cashu/mint', () => ({ getWallet: vi.fn() }));

const NOW = 1_700_000_000;
const AUTHOR = 'a'.repeat(64);
const SOLVER = 'b'.repeat(64);
const ADDRESS = `37300:${AUTHOR}:bounty`;
const MINT = 'https://mint.example';

const bounty = {
	event: {
		id: '1'.repeat(64),
		pubkey: AUTHOR,
		created_at: NOW - 100,
		kind: 37300,
		tags: [],
		content: '',
		sig: '2'.repeat(128)
	},
	id: '1'.repeat(64),
	dTag: 'bounty',
	pubkey: AUTHOR,
	title: 'Bounty',
	description: '',
	rewardAmount: 10,
	rewardCurrency: 'sat',
	tags: [],
	deadline: NOW + 1_000,
	status: 'open',
	totalPledged: 0,
	solutionCount: 0,
	createdAt: NOW - 100,
	mintUrl: MINT,
	submissionFee: 0
} satisfies Bounty;

function pledge(id = '3'.repeat(64)): Pledge {
	return {
		event: { ...bounty.event, id, kind: 7302, pubkey: AUTHOR },
		id,
		pubkey: AUTHOR,
		paymentPubkey: `02${'c'.repeat(64)}`,
		bountyAddress: ADDRESS,
		amount: 10,
		cashuToken: `cashuB${id}`,
		mintUrl: MINT,
		createdAt: NOW,
		message: ''
	};
}

function payout(id = '4'.repeat(64)): Payout {
	return {
		event: { ...bounty.event, id, kind: 7304, pubkey: AUTHOR },
		id,
		pubkey: AUTHOR,
		bountyAddress: ADDRESS,
		solutionId: '5'.repeat(64),
		solverPubkey: SOLVER,
		paymentPubkey: `02${'d'.repeat(64)}`,
		amount: 10,
		cashuToken: `cashuB${id}`,
		sourcePledgeId: '3'.repeat(64),
		mintUrl: MINT,
		createdAt: NOW
	};
}

const unavailable = {
	status: 'unavailable',
	policyVersion: 2,
	checkedAt: NOW,
	validUntil: null,
	normalizedMint: null,
	decodedAmount: null,
	proofIdentities: [],
	issuanceAuthentic: false,
	proofState: 'unavailable',
	reasons: ['ownership_unverified']
};

describe('public claim verification under unsupported ownership policy', () => {
	let dependencies: FinancialVerifierDependencies;
	beforeEach(() => {
		// All token checks would succeed, but none can authenticate claim ownership.
		dependencies = {
			decode: vi.fn(async () => ({
				mint: MINT,
				amount: 10,
				unit: 'sat',
				proofs: [{ id: 'keyset', amount: 10, secret: 'secret', C: 'point' }]
			})),
			wallet: vi.fn(
				async () =>
					({
						checkProofsStates: vi.fn(async () => [{ state: 'UNSPENT' }]),
						getMintInfo: () => ({ isSupported: () => ({ supported: true }) })
					}) as unknown as Wallet
			),
			identities: vi.fn(async () => [`${MINT}#proof` as ProofIdentity]),
			condition: vi.fn(async () => ({
				target: `02${'c'.repeat(64)}`,
				primaryKeys: [`02${'c'.repeat(64)}`],
				refundKeys: [],
				locktime: null,
				nSigs: 1,
				nSigsRefund: 1,
				sigFlag: 'SIG_INPUTS'
			})),
			issuance: vi.fn(async () => 'valid' as const),
			now: () => NOW
		};
	});

	function expectNoTokenWork() {
		for (const name of ['decode', 'wallet', 'identities', 'condition', 'issuance'] as const) {
			expect(dependencies[name]).not.toHaveBeenCalled();
		}
	}

	it('uses policy version 2 with no current claim authorization producer', () => {
		expect(CASHU_TOKEN_VERIFICATION_POLICY_VERSION).toBe(2);
		expect(PROOF_CLAIM_AUTHORIZATION_AVAILABLE).toBe(false);
	});

	it.each([undefined, false, true])(
		'assigns zero authority to otherwise-valid claims with consent %s',
		async (consent) => {
			const source = pledge();
			const output = payout();
			expect(
				(await verifyPledgesForBounty(bounty, [source], dependencies, consent)).get(source.id)
			).toEqual({ pledgeId: source.id, ...unavailable });
			expect(
				(await verifyPayoutsForBounty(bounty, [output], dependencies, consent)).get(output.id)
			).toEqual({ ...unavailable, p2pkTarget: null });
			expectNoTokenWork();
		}
	);

	it('does not inspect attacker token/mint getters, even with explicit consent', async () => {
		const source = pledge();
		const output = payout();
		for (const claim of [source, output]) {
			for (const field of ['cashuToken', 'mintUrl', 'paymentPubkey']) {
				Object.defineProperty(claim, field, {
					get() {
						throw new Error('must not inspect');
					}
				});
			}
		}
		expect(
			(await verifyPledgesForBounty(bounty, [source], dependencies, true)).get(source.id)
		).toMatchObject(unavailable);
		expect(
			(await verifyPayoutsForBounty(bounty, [output], dependencies, true)).get(output.id)
		).toMatchObject(unavailable);
		expect(await buildGlobalProofOwnership([source], [output], dependencies)).toEqual(new Map());
		expectNoTokenWork();
	});

	it('copied, backdated, cross-identity and cross-bounty claims never acquire or poison ownership', async () => {
		const source = pledge();
		const copy = {
			...pledge('6'.repeat(64)),
			cashuToken: source.cashuToken,
			pubkey: SOLVER,
			bountyAddress: `${ADDRESS}-other`,
			createdAt: NOW - 10_000
		};
		const output = { ...payout(), cashuToken: source.cashuToken };
		for (const claims of [[source], [source, copy], [copy, source]]) {
			const owners = await buildGlobalProofOwnership(claims, [output], dependencies);
			expect(owners.size).toBe(0);
			expect(owners.has(`${MINT}#proof` as ProofIdentity)).toBe(false);
			const records = await verifyPledgesForBounty(bounty, claims, dependencies, true);
			expect(records.get(source.id)).toEqual({ pledgeId: source.id, ...unavailable });
			for (const record of records.values()) {
				expect(record.reasons).not.toContain('duplicate_proof');
			}
		}
		expectNoTokenWork();
	});

	it('caps result allocation and work without inspecting claims beyond the budget', async () => {
		const cap = SECURITY_LIMITS.maxFinancialClaims;
		const sources = Array.from({ length: cap }, (_, i) => pledge(`pledge-${i}`));
		const outputs = Array.from({ length: cap }, (_, i) => payout(`payout-${i}`));
		for (const claims of [sources, outputs]) {
			Object.defineProperty(claims, cap, {
				get() {
					throw new Error('over-budget access');
				}
			});
			claims.length = cap * 100;
		}
		const pledgeRecords = await verifyPledgesForBounty(bounty, sources, dependencies, true);
		const payoutRecords = await verifyPayoutsForBounty(bounty, outputs, dependencies, true);
		for (const records of [pledgeRecords, payoutRecords]) {
			expect(records.size).toBe(cap);
			for (const record of records.values()) {
				expect(record).toMatchObject({
					status: 'unavailable',
					validUntil: null,
					issuanceAuthentic: false,
					reasons: ['ownership_unverified', 'resource_limit']
				});
			}
		}
		expect(await buildGlobalProofOwnership(sources, outputs, dependencies)).toEqual(new Map());
		expectNoTokenWork();
	});

	it('accepts the exact claim budget without claiming resource exhaustion', async () => {
		const claims = Array.from({ length: SECURITY_LIMITS.maxFinancialClaims }, (_, i) =>
			pledge(`${i}`)
		);
		const records = await verifyPledgesForBounty(bounty, claims, dependencies);
		expect(records.size).toBe(SECURITY_LIMITS.maxFinancialClaims);
		expect(records.get('0')?.reasons).toEqual(['ownership_unverified']);
		expectNoTokenWork();
	});

	it('returns empty maps for empty inputs', async () => {
		expect(await verifyPledgesForBounty(bounty, [], dependencies)).toEqual(new Map());
		expect(await verifyPayoutsForBounty(bounty, [], dependencies)).toEqual(new Map());
		expect(await buildGlobalProofOwnership([], [], dependencies)).toEqual(new Map());
		expectNoTokenWork();
	});
});
