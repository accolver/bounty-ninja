/**
 * P2PK (Pay-to-Public-Key) locking/unlocking helpers per NUT-11.
 *
 * Enables locking Cashu proofs to a specific Nostr pubkey so that
 * only the holder of the corresponding private key can spend them.
 * This is the foundation of the bounty escrow mechanism.
 *
 * In @cashu/cashu-ts v3.x, P2PK is supported via:
 * - `OutputType` with `type: 'p2pk'` and `P2PKOptions`
 * - `wallet.send()` with `OutputConfig` for P2PK-locked outputs
 * - `createP2PKsecret()` for low-level secret construction
 */

import type { Proof, P2PKOptions, Wallet } from '@cashu/cashu-ts';
import type { P2PKLockParams, SwapResult } from './types';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { assertProofClaimAuthorizationAvailable } from './proof-claim-policy';

/** Payment events preserve the complete compressed SEC1 key, including parity. */
export function isCompressedPubkey(pubkeyHex: string): boolean {
	return /^(02|03)[0-9a-f]{64}$/.test(pubkeyHex);
}

/** Legacy event-key syntax. New payment events must not use it. */
export function isXOnlyPubkey(pubkeyHex: string): boolean {
	return /^[0-9a-f]{64}$/.test(pubkeyHex);
}

export function assertCompressedPubkey(pubkeyHex: string): void {
	if (!isCompressedPubkey(pubkeyHex)) {
		throw new Error('Invalid payment pubkey: expected lowercase compressed secp256k1 hex');
	}
}

/** Extract an x-coordinate from a valid x-only or compressed NUT-11 key. */
export function nut11KeyXCoordinate(pubkeyHex: string): string {
	const key = pubkeyHex.toLowerCase();
	if (/^[0-9a-f]{64}$/.test(key)) return key;
	if (/^(02|03)[0-9a-f]{64}$/.test(key)) return key.slice(2);
	throw new Error('Invalid NUT-11 pubkey: expected x-only or compressed secp256k1 hex');
}

/** Compare a NUT-11 key to a canonical lowercase compressed SEC1 payment key, preserving parity. */
export function nut11KeyMatchesXOnly(nut11Key: string, paymentPubkey: string): boolean {
	assertCompressedPubkey(paymentPubkey);
	return nut11Key.toLowerCase() === paymentPubkey;
}

/**
 * Validate and lowercase an already-compressed SEC1 public key as required by NUT-11.
 *
 * Parity-less 32-byte x-only keys are rejected because inventing an `02` prefix
 * can redirect an odd-parity (`03`) payment key.
 *
 * @param pubkeyHex - Hex-encoded compressed SEC1 public key (66 hex chars with 02 or 03 prefix).
 * @returns Lowercase compressed public key in hex (66 chars with 02/03 prefix).
 * @throws If the key is not a valid 33-byte compressed SEC1 hex string.
 */
export function toCompressedPubkey(pubkeyHex: string): string {
	const key = pubkeyHex.toLowerCase();
	if (!/^[0-9a-f]+$/.test(key)) {
		throw new Error('Invalid pubkey: expected hexadecimal characters');
	}
	if (key.length === 66 && (key.startsWith('02') || key.startsWith('03'))) {
		return key;
	}
	throw new Error(
		`Invalid pubkey: expected 33-byte compressed SEC1 key (66 hex), got ${pubkeyHex.length} chars`
	);
}

/**
 * Create P2PK spending condition options for @cashu/cashu-ts.
 *
 * Translates our domain P2PKLockParams into the library's P2PKOptions format.
 * The resulting options can be used with `wallet.send()` or `OutputType`.
 * Pubkeys are normalized to compressed SEC1 format per NUT-11.
 *
 * @param pubkeyHex - Hex-encoded compressed SEC1 public key (33-byte / 66 hex chars).
 * @param refundLocktimeUnix - Optional Unix timestamp after which refund keys can spend.
 * @param refundKeys - Refund public keys required whenever a locktime is set.
 * @returns P2PKOptions suitable for @cashu/cashu-ts operations.
 */
export function createP2PKLock(
	pubkeyHex: string,
	refundLocktimeUnix?: number,
	refundKeys?: string[]
): P2PKOptions {
	if (refundLocktimeUnix !== undefined) {
		if (!Number.isSafeInteger(refundLocktimeUnix) || refundLocktimeUnix <= 0) {
			throw new Error('P2PK locktime must be a positive Unix timestamp');
		}
		if (!refundKeys || refundKeys.length === 0) {
			throw new Error('P2PK locktime requires at least one refund key');
		}
	} else if (refundKeys && refundKeys.length > 0) {
		throw new Error('P2PK refund keys require a locktime');
	}

	const normalizedRefundKeys = refundKeys?.map(toCompressedPubkey);
	if (normalizedRefundKeys && new Set(normalizedRefundKeys).size !== normalizedRefundKeys.length) {
		throw new Error('P2PK refund keys must be unique');
	}

	const options: P2PKOptions = {
		pubkey: toCompressedPubkey(pubkeyHex),
		requiredSignatures: 1,
		sigFlag: 'SIG_INPUTS'
	};

	if (refundLocktimeUnix !== undefined) {
		options.locktime = refundLocktimeUnix;
	}

	if (normalizedRefundKeys && normalizedRefundKeys.length > 0) {
		options.refundKeys = normalizedRefundKeys;
		options.requiredRefundSignatures = 1;
	}

	return options;
}

/** Fail closed when a mint does not advertise NUT-11 P2PK support. */
export function assertNut11Support(wallet: Wallet): void {
	if (!wallet.getMintInfo().isSupported(11).supported) {
		throw new Error('Mint does not advertise NUT-11 P2PK support');
	}
}

/**
 * Create P2PKOptions from our domain lock params.
 *
 * Convenience wrapper that accepts a P2PKLockParams object.
 *
 * @param params - The P2PK lock parameters.
 * @returns P2PKOptions for @cashu/cashu-ts.
 */
export function createP2PKLockFromParams(params: P2PKLockParams): P2PKOptions {
	return createP2PKLock(params.pubkeyHex, params.refundLocktimeUnix, params.refundKeys);
}

/**
 * Swap proofs for new P2PK-locked proofs at the mint.
 *
 * This performs a swap operation where the input proofs are exchanged
 * for new proofs that are locked to the specified public key.
 * The mint validates the input proofs and returns new ones with
 * P2PK spending conditions embedded in their secrets.
 *
 * @param proofs - Input proofs to swap (must be spendable by the caller).
 * @param pubkeyHex - Hex-encoded public key to lock the new proofs to.
 * @param wallet - Initialized Wallet instance for the proofs' mint.
 * @param refundLocktimeUnix - Optional locktime for refund path.
 * @returns SwapResult with the new P2PK-locked proofs.
 */
export async function lockProofsToKey(
	proofs: Proof[],
	pubkeyHex: string,
	wallet: Wallet,
	refundLocktimeUnix?: number
): Promise<SwapResult> {
	const { assertPaymentWritesEnabled } = await import('$lib/utils/env');
	assertPaymentWritesEnabled();
	assertProofClaimAuthorizationAvailable();

	if (refundLocktimeUnix !== undefined) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'Permanent P2PK locks must not set a locktime'
		};
	}

	if (proofs.length === 0) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'No proofs to lock (zero amount)'
		};
	}

	if (proofs.length > SECURITY_LIMITS.maxTokenProofs) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'Too many token proofs'
		};
	}

	if (proofs.some((p) => !Number.isSafeInteger(p.amount) || p.amount <= 0)) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'Every proof must have a positive integer amount (zero amount not allowed)'
		};
	}

	const amount = proofs.reduce((sum, p) => sum + p.amount, 0);
	if (!Number.isSafeInteger(amount) || amount <= 0) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'Invalid total proof amount'
		};
	}

	const p2pkOptions = createP2PKLock(pubkeyHex);

	try {
		assertNut11Support(wallet);
		const fees = wallet.getFeesForProofs(proofs);
		const sendAmount = amount - fees;

		if (sendAmount <= 0) {
			return {
				success: false,
				sendProofs: [],
				keepProofs: [],
				fees,
				error: `Insufficient amount after fees: ${amount} sats - ${fees} fee = ${sendAmount} sats`
			};
		}

		const { keep, send } = await wallet.send(sendAmount, proofs, undefined, {
			send: {
				type: 'p2pk',
				options: p2pkOptions
			}
		});

		return {
			success: true,
			sendProofs: send,
			keepProofs: keep,
			fees
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);

		// Detect double-spend errors from the mint without exposing raw error bodies
		const isDoubleSpend =
			(err instanceof Error && err.name === 'MintProofSpentError') ||
			message.toLowerCase().includes('already spent') ||
			message.toLowerCase().includes('token already spent');

		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: isDoubleSpend
				? 'Token proofs have already been spent (double-spend)'
				: 'P2PK lock failed'
		};
	}
}
