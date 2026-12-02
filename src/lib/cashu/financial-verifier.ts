import type { HasKeysetKeys, Proof, Wallet } from '@cashu/cashu-ts';
import type { Bounty, Payout, Pledge } from '$lib/bounty/types';
import { decodeToken } from './token';
import { getWallet } from './mint';
import { getProofIdentities } from './proof-identity';
import { inspectP2PKProof } from './pledge-verification';
import type { CashuTokenVerification, PledgeVerification, ProofIdentity } from './types';
import { getCashu } from './lazy';
import {
	PROOF_CLAIM_AUTHORIZATION_AVAILABLE,
	PROOF_CLAIM_POLICY_VERSION
} from './proof-claim-policy';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { BoundedAsyncExecutor, type AsyncWorkContext } from '$lib/utils/bounded-async';

export const CASHU_TOKEN_VERIFICATION_POLICY_VERSION = PROOF_CLAIM_POLICY_VERSION;

/** Kept compatible with callers and manual diagnostic dependency injection. */
export interface FinancialVerifierDependencies {
	decode: typeof decodeToken;
	wallet: typeof getWallet;
	identities: typeof getProofIdentities;
	condition: typeof inspectP2PKProof;
	issuance: (proof: Proof, wallet: Wallet) => Promise<'valid' | 'missing' | 'invalid'>;
	now: () => number;
}

const defaultDependencies: FinancialVerifierDependencies = {
	decode: decodeToken,
	wallet: getWallet,
	identities: getProofIdentities,
	condition: inspectP2PKProof,
	issuance: verifyProofIssuance,
	now: () => Math.floor(Date.now() / 1000)
};

// A flag change alone must not activate the old issuance-as-ownership inference.
function assertUnsupportedClaimPolicy(): void {
	if (PROOF_CLAIM_AUTHORIZATION_AVAILABLE) {
		throw new Error('No public proof-claim authorization verifier is implemented');
	}
}

function unavailableEvidence(
	checkedAt: number,
	resourceLimited: boolean
): Omit<PledgeVerification, 'pledgeId'> {
	return {
		status: 'unavailable',
		policyVersion: PROOF_CLAIM_POLICY_VERSION,
		checkedAt,
		validUntil: null,
		normalizedMint: null,
		decodedAmount: null,
		proofIdentities: [],
		issuanceAuthentic: false,
		proofState: 'unavailable',
		reasons: resourceLimited ? ['ownership_unverified', 'resource_limit'] : ['ownership_unverified']
	};
}

/**
 * No supported wallet producer authenticates these public claims. An ownership
 * index must contain only authenticated attribution, never sightings of bearer
 * material. In particular, copied or backdated events cannot acquire ownership
 * OR poison another claimant's entry. Return an empty index in constant work,
 * even for over-budget inputs; do not decode, hash, sort, or retain any claim.
 */
export async function buildGlobalProofOwnership(
	_pledges: readonly Pledge[],
	_payouts: readonly Payout[],
	_dependencies: Pick<FinancialVerifierDependencies, 'decode' | 'identities'> = defaultDependencies
): Promise<Map<ProofIdentity, string | null>> {
	assertUnsupportedClaimPolicy();
	return new Map();
}

/**
 * Public token checks cannot supply missing ownership authority. Short-circuit
 * before even reading a token, regardless of mint consent or payment-write flags.
 * Bound the result as well as work: over-budget batches mark every returned
 * record resource-limited; omitted records have no verification/authority.
 * Local malformed-token diagnostics remain in decodeToken/manual-token-verifier.
 */
export async function verifyPledgesForBounty(
	_bounty: Bounty,
	pledges: readonly Pledge[],
	dependencies: FinancialVerifierDependencies = defaultDependencies,
	_allowMintContact = false
): Promise<Map<string, PledgeVerification>> {
	assertUnsupportedClaimPolicy();
	const resourceLimited = pledges.length > SECURITY_LIMITS.maxFinancialClaims;
	const count = Math.min(pledges.length, SECURITY_LIMITS.maxFinancialClaims);
	const checkedAt = dependencies.now();
	const records = new Map<string, PledgeVerification>();
	for (let i = 0; i < count; i++) {
		const pledgeId = pledges[i].id;
		records.set(pledgeId, { pledgeId, ...unavailableEvidence(checkedAt, resourceLimited) });
	}
	return records;
}

/** Same fail-closed policy for outputs, including genuinely issued/spent ones. */
export async function verifyPayoutsForBounty(
	_bounty: Bounty,
	payouts: readonly Payout[],
	dependencies: FinancialVerifierDependencies = defaultDependencies,
	_allowMintContact = false
): Promise<Map<string, CashuTokenVerification>> {
	assertUnsupportedClaimPolicy();
	const resourceLimited = payouts.length > SECURITY_LIMITS.maxFinancialClaims;
	const count = Math.min(payouts.length, SECURITY_LIMITS.maxFinancialClaims);
	const checkedAt = dependencies.now();
	const records = new Map<string, CashuTokenVerification>();
	for (let i = 0; i < count; i++) {
		const evidence = unavailableEvidence(checkedAt, resourceLimited);
		records.set(payouts[i].id, {
			...evidence,
			p2pkTarget: null,
			reasons: resourceLimited
				? ['ownership_unverified', 'resource_limit']
				: ['ownership_unverified']
		});
	}
	return records;
}

interface KeysetScope {
	wallet: Wallet;
	id: string;
}

const issuanceWork = new BoundedAsyncExecutor();
// Wallet identity scopes keys to the exact authorized mint; a keyset ID alone
// is NOT a cross-mint cache key. Only immutable public keys are retained, not
// proofs, secrets, spend state, claimant identities, or financial authority.
const keysetCache = new Map<KeysetScope, HasKeysetKeys>();
const keysetRequests = new Map<KeysetScope, Promise<HasKeysetKeys>>();

function findScope<T>(entries: Map<KeysetScope, T>, wallet: Wallet, id: string) {
	for (const scope of entries.keys()) {
		if (scope.wallet === wallet && scope.id === id) return scope;
	}
	return undefined;
}

async function issuanceKeys(
	wallet: Wallet,
	id: string,
	context: AsyncWorkContext
): Promise<HasKeysetKeys> {
	context.throwIfStale();
	const cachedScope = findScope(keysetCache, wallet, id);
	if (cachedScope) {
		const cached = keysetCache.get(cachedScope)!;
		keysetCache.delete(cachedScope);
		keysetCache.set(cachedScope, cached);
		return cached;
	}
	const existing = findScope(keysetRequests, wallet, id);
	if (existing) return keysetRequests.get(existing)!;
	const scope = { wallet, id };
	const request = (async () => {
		const keyset = await wallet.keyChain.ensureKeysetKeys(id);
		context.throwIfStale();
		if (keyset.id !== id) throw new Error('Mint keyset mismatch');
		const entries = Object.entries(keyset.keys);
		if (entries.length === 0 || entries.length > SECURITY_LIMITS.maxTokenProofs) {
			throw new Error('Invalid mint keyset size');
		}
		if (
			entries.some(
				([amount, key]) =>
					!Number.isSafeInteger(Number(amount)) ||
					Number(amount) <= 0 ||
					typeof key !== 'string' ||
					!/^0[23][0-9a-f]{64}$/i.test(key)
			)
		) {
			throw new Error('Invalid mint keyset keys');
		}
		const snapshot = Object.freeze({ id, keys: Object.freeze(Object.fromEntries(entries)) });
		keysetCache.set(scope, snapshot);
		while (keysetCache.size > SECURITY_LIMITS.maxMintCacheEntries) {
			keysetCache.delete(keysetCache.keys().next().value!);
		}
		return snapshot;
	})();
	keysetRequests.set(scope, request);
	try {
		return await request;
	} finally {
		keysetRequests.delete(scope);
	}
}

/**
 * Manual recovery/diagnostics only: verify NUT-12 issuance against an authorized
 * wallet's exact keyset. Issuance says nothing about ownership or mutable spend
 * state. Callers acquire the wallet via the scoped getWallet access policy.
 * Admission/crypto/keyset work is bounded; queue/reset failures fail closed.
 */
export async function verifyProofIssuance(
	proof: Proof,
	wallet: Wallet
): Promise<'valid' | 'missing' | 'invalid'> {
	if (!proof.dleq?.e || !proof.dleq.s || !proof.dleq.r) return 'missing';
	const { e, s, r } = proof.dleq;
	const parts = [proof.id, proof.secret, proof.C, e, s, r];
	if (
		!Number.isSafeInteger(proof.amount) ||
		proof.amount <= 0 ||
		parts.some((part) => typeof part !== 'string' || part.length === 0) ||
		parts.reduce((length, part) => length + part.length, 0) > SECURITY_LIMITS.maxTokenCharacters
	) {
		return 'invalid';
	}
	// Snapshot the exact evidence before queueing; callers cannot mutate a queued
	// proof into different evidence. No proof/result cache retains bearer material.
	const snapshot: Proof = {
		id: proof.id,
		amount: proof.amount,
		secret: proof.secret,
		C: proof.C,
		dleq: { e, s, r }
	};
	try {
		return await issuanceWork.submit(async (context) => {
			const { hasValidDleq } = await getCashu();
			context.throwIfStale();
			const keyset = await issuanceKeys(wallet, snapshot.id, context);
			context.throwIfStale();
			return hasValidDleq(snapshot, keyset) ? 'valid' : 'invalid';
		});
	} catch {
		// Never return or log decoder, network, or cryptographic error payloads.
		return 'invalid';
	}
}

/** Reset manual issuance work without allowing late keysets/results to survive. */
export function clearProofIssuanceCache(): void {
	issuanceWork.reset();
	keysetCache.clear();
	keysetRequests.clear();
}
