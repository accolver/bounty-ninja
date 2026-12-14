import type { Proof, Wallet } from '@cashu/cashu-ts';
import { getWallet } from './mint';
import {
	createMintAccess,
	MintAccessDeniedError,
	normalizeMintAccessUrl,
	revokeMintAccess,
	type MintAccess
} from './mint-access';
import { hasCompleteProofStates } from './proof-states';
import { getProofIdentities } from './proof-identity';
import { inspectP2PKProof } from './pledge-verification';
import { isCompressedPubkey } from './p2pk';
import { verifyProofIssuance } from './financial-verifier';
import { assertPaymentWritesEnabled } from '$lib/utils/env';
import { decodeToken } from './token';
import type { TokenInfo } from './types';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { BoundedAsyncExecutor } from '$lib/utils/bounded-async';

const manualChecks = new BoundedAsyncExecutor();
class ManualTokenError extends Error {}

function assertManualPaymentWrites(): void {
	try {
		assertPaymentWritesEnabled();
	} catch {
		throw new ManualTokenError('Payment writes are disabled in this build');
	}
}

export interface ManualTokenVerification {
	valid: boolean;
	error?: string;
	tokenInfo?: TokenInfo;
	paymentPubkey?: string;
}

interface ManualVerificationWallet {
	checkProofsStates(proofs: Proof[]): Promise<Array<{ state: string }>>;
	getMintInfo(): { isSupported(nut: number): { supported: boolean } };
}

type WalletProvider = (mintUrl: string, access?: MintAccess) => Promise<ManualVerificationWallet>;

/** Normalize a Minibits public payment key without ever requesting its private key. */
export function normalizeMinibitsPaymentPubkey(value: string): string {
	const input = value.trim().toLowerCase();
	if (!input) throw new ManualTokenError('Minibits wallet public key is required');
	if (!isCompressedPubkey(input)) {
		throw new ManualTokenError('Enter the complete 02/03 compressed Minibits public key');
	}
	return input;
}

function stateError(
	states: ReadonlyArray<{ state: string }>,
	expected: 'UNSPENT' | 'SPENT'
): string | null {
	if (states.some((state) => state.state === 'PENDING')) return 'Mint reports a pending proof';
	if (states.some((state) => state.state !== expected)) {
		return expected === 'UNSPENT'
			? 'Every token proof must be unspent'
			: 'Minibits Revert is not complete; every source proof must be spent';
	}
	return null;
}

/** Strictly verify a manually-created permanent Minibits P2PK token before publication. */
async function verifyManualP2PKTokenNow(
	token: string,
	expected: { mintUrl: string; amount: number; paymentPubkey: string },
	walletProvider: WalletProvider = getWallet,
	issuanceVerifier: typeof verifyProofIssuance = verifyProofIssuance
): Promise<ManualTokenVerification> {
	let access: MintAccess | undefined;
	try {
		assertManualPaymentWrites();
		const paymentPubkey = normalizeMinibitsPaymentPubkey(expected.paymentPubkey);
		const tokenInfo = await decodeToken(token);
		if (
			!tokenInfo ||
			tokenInfo.proofs.length === 0 ||
			tokenInfo.proofs.length > SECURITY_LIMITS.maxTokenProofs
		)
			throw new ManualTokenError('Invalid or empty Cashu token');
		if (tokenInfo.unit !== 'sat') throw new ManualTokenError('Token unit must be sat');
		if (
			tokenInfo.proofs.some((proof) => !Number.isSafeInteger(proof.amount) || proof.amount <= 0)
		) {
			throw new ManualTokenError('Every token proof must have a positive integer amount');
		}
		if (!Number.isSafeInteger(expected.amount) || expected.amount <= 0) {
			throw new ManualTokenError('Expected amount must be a positive integer');
		}
		if (tokenInfo.amount !== expected.amount) {
			throw new ManualTokenError(
				`Token must contain exactly ${expected.amount.toLocaleString()} sats`
			);
		}
		if (normalizeMintAccessUrl(tokenInfo.mint) !== normalizeMintAccessUrl(expected.mintUrl)) {
			throw new ManualTokenError('Token mint does not match the bounty mint');
		}
		let identities: readonly string[];
		try {
			identities = await getProofIdentities(tokenInfo.mint, tokenInfo.proofs);
		} catch {
			throw new ManualTokenError('Token contains invalid proof identities');
		}
		if (new Set(identities).size !== tokenInfo.proofs.length) {
			throw new ManualTokenError('Token contains duplicate proofs');
		}

		const conditions = [];
		for (const proof of tokenInfo.proofs) {
			const hasWitness =
				typeof proof.witness === 'string'
					? proof.witness.trim().length > 0
					: proof.witness !== undefined && proof.witness !== null;
			if (hasWitness || proof.p2pk_e !== undefined) {
				throw new ManualTokenError('Token proofs must not include pre-attached spend witnesses');
			}
			conditions.push(await inspectP2PKProof(proof.secret));
		}
		if (conditions.some((condition) => condition === null)) {
			throw new ManualTokenError('Every proof must use a NUT-11 P2PK lock');
		}
		for (const condition of conditions) {
			if (!condition || condition.target.toLowerCase() !== paymentPubkey) {
				throw new ManualTokenError('Token is not locked to the entered Minibits public key');
			}
			if (condition.locktime !== null || condition.refundKeys.length > 0) {
				throw new ManualTokenError('Token must have no locktime or refund keys');
			}
			if (
				condition.primaryKeys.length !== 1 ||
				condition.sigFlag !== 'SIG_INPUTS' ||
				condition.nSigs !== 1
			) {
				throw new ManualTokenError('Token must permanently require one SIG_INPUTS signature');
			}
		}

		// This helper is an explicit user-triggered verification, after local checks.
		access = createMintAccess({ expectedMint: expected.mintUrl, allowMintContact: true });
		const wallet = await walletProvider(expected.mintUrl, access);
		if (!wallet.getMintInfo().isSupported(11).supported) {
			throw new ManualTokenError('Mint does not advertise NUT-11 support');
		}
		const states = await wallet.checkProofsStates(tokenInfo.proofs);
		if (!hasCompleteProofStates(states, tokenInfo.proofs.length))
			throw new ManualTokenError('Mint returned incomplete or invalid proof states');
		const proofStateError = stateError(states, 'UNSPENT');
		if (proofStateError) throw new ManualTokenError(proofStateError);
		// Sequential per-proof keyset work avoids a 256-request Promise.all burst.
		for (const proof of tokenInfo.proofs) {
			const issuance = await issuanceVerifier(proof, wallet as Wallet);
			if (issuance === 'missing') {
				throw new ManualTokenError('Every proof must include verifiable DLEQ issuance evidence');
			}
			if (issuance !== 'valid')
				throw new ManualTokenError('A proof has invalid mint issuance evidence');
		}

		return { valid: true, tokenInfo, paymentPubkey };
	} catch (error) {
		return {
			valid: false,
			error:
				error instanceof ManualTokenError || error instanceof MintAccessDeniedError
					? error.message
					: 'Token verification failed'
		};
	} finally {
		if (access) revokeMintAccess(access);
	}
}

/** Confirm that an external-wallet release or Revert consumed every source proof. */
async function verifySourceProofsSpentNow(
	token: string,
	mintUrl: string,
	walletProvider: WalletProvider = getWallet
): Promise<{ spent: boolean; error?: string }> {
	let access: MintAccess | undefined;
	try {
		assertManualPaymentWrites();
		const tokenInfo = await decodeToken(token);
		if (
			!tokenInfo ||
			tokenInfo.proofs.length === 0 ||
			tokenInfo.proofs.length > SECURITY_LIMITS.maxTokenProofs
		)
			throw new ManualTokenError('Invalid source token');
		if (normalizeMintAccessUrl(tokenInfo.mint) !== normalizeMintAccessUrl(mintUrl)) {
			throw new ManualTokenError('Source token mint mismatch');
		}
		access = createMintAccess({ expectedMint: mintUrl, allowMintContact: true });
		const wallet = await walletProvider(mintUrl, access);
		const states = await wallet.checkProofsStates(tokenInfo.proofs);
		if (!hasCompleteProofStates(states, tokenInfo.proofs.length))
			throw new ManualTokenError('Mint returned incomplete or invalid proof states');
		const error = stateError(states, 'SPENT');
		return error ? { spent: false, error } : { spent: true };
	} catch (error) {
		return {
			spent: false,
			error:
				error instanceof ManualTokenError || error instanceof MintAccessDeniedError
					? error.message
					: 'Source check failed'
		};
	} finally {
		if (access) revokeMintAccess(access);
	}
}

/** Explicit manual action; local checks precede short-lived, single-mint consent. */
export async function verifyManualP2PKToken(
	...args: Parameters<typeof verifyManualP2PKTokenNow>
): Promise<ManualTokenVerification> {
	try {
		return await manualChecks.submit(() => verifyManualP2PKTokenNow(...args));
	} catch {
		return { valid: false, error: 'Token verification unavailable' };
	}
}

/** Explicit manual release/Revert check, subject to the same admission budget. */
export async function verifySourceProofsSpent(
	...args: Parameters<typeof verifySourceProofsSpentNow>
): Promise<{ spent: boolean; error?: string }> {
	try {
		return await manualChecks.submit(() => verifySourceProofsSpentNow(...args));
	} catch {
		return { spent: false, error: 'Source check unavailable' };
	}
}
