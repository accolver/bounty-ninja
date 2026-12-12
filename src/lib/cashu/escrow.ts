/**
 * Escrow operations for the Bounty.ninja bounty lifecycle.
 *
 * These low-level SDK swap helpers are not the supported manual Minibits UI
 * handoff. New pledge/release swaps are independently blocked by the unavailable
 * proof-claim authorization policy, even when payment writes are enabled.
 * Pledgers control their payment keys; the bounty creator never controls funds.
 * Reclaim remains subject to payment-write, mint-access, and payment-signer
 * checks. Existing outputs and exact signed events recover through the journal
 * without starting another pledge/release swap.
 */

import { config } from '$lib/config';
import type { Proof, Token } from '@cashu/cashu-ts';
import type { NostrEvent } from 'nostr-tools';
import type { DecodedPledge, MintResult, SwapResult } from './types';
import { DoubleSpendError } from './types';
import { decodeToken, encodeToken, getProofsAmount } from './token';
import { assertNut11Support, createP2PKLock } from './p2pk';
import { getWallet, MintProofSpentError } from './mint';
import { requestP2PKSignatures, type CashuPaymentSigner } from './payment-signer';
import { assertPaymentWritesEnabled } from '$lib/utils/env';
import type { MintAccess } from './mint-access';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { assertProofClaimAuthorizationAvailable } from './proof-claim-policy';

export interface EscrowMintResult extends MintResult {
	keepProofs?: Proof[];
}

function isProofSpentError(err: unknown): boolean {
	if (typeof MintProofSpentError === 'function' && err instanceof MintProofSpentError) {
		return true;
	}
	if (err instanceof Error && err.name === 'MintProofSpentError') {
		return true;
	}
	const message = err instanceof Error ? err.message : String(err);
	const lower = message.toLowerCase();
	return lower.includes('already spent') || lower.includes('token already spent');
}

function boundedProofs(proofs: Proof[]): boolean {
	return (
		proofs.length <= SECURITY_LIMITS.maxTokenProofs &&
		proofs.every((proof) => Number.isSafeInteger(proof.amount) && proof.amount > 0)
	);
}

/**
 * Create a P2PK-locked pledge token for a bounty.
 *
 * The pledger locks tokens to their payment pubkey (self-custody). Only the
 * pledger can spend these tokens at the mint. The bounty creator has no
 * control over the funds.
 * Unavailable under the current proof-claim policy; enabling writes alone is insufficient.
 *
 * @param proofs - The pledger's spendable proofs to lock.
 * @param paymentPubkey - Compressed Cashu payment public key.
 * @param mintUrl - Optional mint URL override. Uses default mint if omitted.
 * @returns MintResult with the P2PK-locked proofs on success.
 */
export async function createPledgeToken(
	proofs: Proof[],
	paymentPubkey: string,
	mintUrl?: string,
	access?: MintAccess
): Promise<EscrowMintResult> {
	assertPaymentWritesEnabled();
	assertProofClaimAuthorizationAvailable();
	if (proofs.length === 0) {
		return { success: false, proofs: [], error: 'No proofs provided' };
	}
	if (proofs.length > SECURITY_LIMITS.maxTokenProofs) {
		return { success: false, proofs: [], error: 'Too many token proofs' };
	}

	const amount = getProofsAmount(proofs);
	if (!Number.isSafeInteger(amount) || amount <= 0 || !boundedProofs(proofs)) {
		return { success: false, proofs: [], error: 'Proofs have zero total amount' };
	}

	try {
		const wallet = await getWallet(mintUrl, access);
		assertNut11Support(wallet);
		const p2pkOptions = createP2PKLock(paymentPubkey);
		const fees = wallet.getFeesForProofs(proofs);
		const sendAmount = amount - fees;

		if (sendAmount <= 0) {
			return {
				success: false,
				proofs: [],
				error: `Insufficient amount after fees: ${amount} sats - ${fees} fee = ${sendAmount} sats`
			};
		}

		const { keep, send } = await wallet.send(sendAmount, proofs, undefined, {
			send: {
				type: 'p2pk',
				options: p2pkOptions
			}
		});

		if (keep.length > 0) {
			return {
				success: false,
				proofs: send,
				keepProofs: keep,
				error: 'Unexpected change proofs returned; refusing to discard bearer change'
			};
		}

		return { success: true, proofs: send };
	} catch {
		return { success: false, proofs: [], error: 'Pledge token creation failed' };
	}
}

/**
 * Extract and decode Cashu tokens from Kind 7302 pledge events.
 *
 * Parses the `cashu` tag from each pledge event, decodes the token,
 * and returns structured DecodedPledge objects. Invalid tokens are
 * skipped with a warning.
 *
 * @param pledgeEvents - Array of Kind 7302 Nostr events.
 * @returns Array of successfully decoded pledges.
 */
export async function collectPledgeTokens(pledgeEvents: NostrEvent[]): Promise<DecodedPledge[]> {
	const decoded: DecodedPledge[] = [];

	for (const event of pledgeEvents) {
		const cashuTag = event.tags.find((t) => t[0] === 'cashu');
		const tokenStr = cashuTag?.[1];

		if (!tokenStr) {
			console.warn(`[cashu/escrow] Pledge event ${event.id} has no cashu tag, skipping`);
			continue;
		}

		const tokenInfo = await decodeToken(tokenStr);
		if (!tokenInfo) {
			console.warn(`[cashu/escrow] Pledge event ${event.id} has invalid cashu token, skipping`);
			continue;
		}

		const token: Token = {
			mint: tokenInfo.mint,
			proofs: tokenInfo.proofs,
			unit: tokenInfo.unit,
			memo: tokenInfo.memo
		};

		decoded.push({
			token,
			mint: tokenInfo.mint,
			amount: tokenInfo.amount,
			proofs: tokenInfo.proofs,
			eventId: event.id,
			pledgerPubkey: event.pubkey
		});
	}

	return decoded;
}

/**
 * Release a pledger's self-locked tokens to the winning solver.
 *
 * Called by a pledger after vote consensus is reached. Their configured
 * payment signer authorizes the P2PK proofs without exposing secret material,
 * then the proofs are swapped and re-locked to the solver's payment pubkey.
 * This starts a new spend and is blocked by the current proof-claim policy.
 * Recovery of already-created outputs must not call this helper again.
 *
 * @param pledge - The decoded pledge to release.
 * @param paymentSigner - Wallet-scoped capability for authorizing P2PK proofs.
 * @param solverPaymentPubkey - Compressed payment key declared by the winning solution.
 * @returns MintResult with solver-locked proofs on success.
 */
export async function releasePledgeToSolver(
	pledge: DecodedPledge,
	paymentSigner: CashuPaymentSigner,
	solverPaymentPubkey: string,
	access?: MintAccess
): Promise<EscrowMintResult> {
	assertPaymentWritesEnabled();
	assertProofClaimAuthorizationAvailable();
	if (pledge.proofs.length === 0) {
		return { success: false, proofs: [], error: 'No proofs to release' };
	}
	if (pledge.proofs.length > SECURITY_LIMITS.maxTokenProofs) {
		return { success: false, proofs: [], error: 'Too many token proofs' };
	}

	const totalAmount = getProofsAmount(pledge.proofs);
	if (!Number.isSafeInteger(totalAmount) || totalAmount <= 0 || !boundedProofs(pledge.proofs)) {
		return { success: false, proofs: [], error: 'Pledge proofs have zero total amount' };
	}

	try {
		const wallet = await getWallet(pledge.mint, access);
		assertNut11Support(wallet);

		const signedProofs = await requestP2PKSignatures(paymentSigner, {
			mintUrl: pledge.mint,
			proofs: pledge.proofs,
			purpose: 'release'
		});
		const p2pkOptions = createP2PKLock(solverPaymentPubkey);
		const swapFees = wallet.getFeesForProofs(signedProofs);
		const swapAmount = totalAmount - swapFees;

		if (swapAmount <= 0) {
			return {
				success: false,
				proofs: [],
				error: `Insufficient amount after swap fees: ${totalAmount} sats - ${swapFees} fee`
			};
		}

		// One atomic swap consumes the authorized pledge and creates solver-locked outputs.
		const { keep, send: solverProofs } = await wallet.send(swapAmount, signedProofs, undefined, {
			send: {
				type: 'p2pk',
				options: p2pkOptions
			}
		});

		if (keep.length > 0) {
			return {
				success: false,
				proofs: solverProofs,
				keepProofs: keep,
				error: 'Unexpected change proofs returned; refusing to discard bearer change'
			};
		}

		return { success: true, proofs: solverProofs };
	} catch (err) {
		// Detect double-spend from the mint
		if (isProofSpentError(err)) {
			throw new DoubleSpendError('Pledge tokens already spent');
		}

		return { success: false, proofs: [], error: 'Pledge release failed' };
	}
}

/**
 * Reclaim a pledger's self-locked tokens.
 *
 * Since the pledger controls the primary P2PK payment signer, reclaim is a
 * simple authorized swap for unlocked proofs. No refund path is needed.
 *
 * Supported permanent P2PK tokens have no locktime or refund path. Reclaim
 * requires the controlling payment signer and enabled writes, but does not
 * establish public claim ownership or require new pledge/release authorization.
 *
 * @param pledge - The decoded pledge to reclaim.
 * @param paymentSigner - Wallet-scoped capability for authorizing P2PK proofs.
 * @returns SwapResult with the reclaimed (unlocked) proofs.
 */
export async function reclaimPledge(
	pledge: DecodedPledge,
	paymentSigner: CashuPaymentSigner,
	access?: MintAccess
): Promise<SwapResult> {
	assertPaymentWritesEnabled();
	if (pledge.proofs.length === 0) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'No proofs to reclaim'
		};
	}
	if (pledge.proofs.length > SECURITY_LIMITS.maxTokenProofs) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'Too many token proofs'
		};
	}

	const totalAmount = getProofsAmount(pledge.proofs);
	if (!Number.isSafeInteger(totalAmount) || totalAmount <= 0 || !boundedProofs(pledge.proofs)) {
		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'Pledge proofs have zero total amount'
		};
	}

	try {
		const wallet = await getWallet(pledge.mint, access);
		const fees = wallet.getFeesForProofs(pledge.proofs);
		const receiveAmount = totalAmount - fees;

		if (receiveAmount <= 0) {
			return {
				success: false,
				sendProofs: [],
				keepProofs: [],
				fees,
				error: `Insufficient amount after fees: ${totalAmount} sats - ${fees} fee`
			};
		}

		const signedProofs = await requestP2PKSignatures(paymentSigner, {
			mintUrl: pledge.mint,
			proofs: pledge.proofs,
			purpose: 'reclaim'
		});
		// A keyset override forces cashu-ts to swap exact-match inputs instead of
		// returning the still-locked proofs through its offline send fast path.
		const { keep, send } = await wallet.send(receiveAmount, signedProofs, {
			keysetId: wallet.keysetId
		});

		return {
			success: true,
			sendProofs: send,
			keepProofs: keep,
			fees
		};
	} catch (err) {
		if (isProofSpentError(err)) {
			throw new DoubleSpendError('Pledge tokens already spent — cannot reclaim');
		}

		return {
			success: false,
			sendProofs: [],
			keepProofs: [],
			fees: 0,
			error: 'Pledge reclaim failed'
		};
	}
}

/**
 * Encode payout proofs as a Cashu token string for inclusion in a
 * Kind 7304 payout Nostr event.
 *
 * @param proofs - The P2PK-locked payout proofs.
 * @param mintUrl - The mint URL these proofs belong to.
 * @returns Encoded Cashu token string.
 */
export async function encodePayoutToken(proofs: Proof[], mintUrl: string): Promise<string> {
	return encodeToken(proofs, mintUrl, `${config.app.nameCaps} bounty payout`);
}
