/**
 * Pledge token spendability monitor.
 *
 * Detects when pledge tokens have been spent at the mint without a corresponding
 * Kind 7305 retraction event.
 * Spend state is informational only. It never implies reclaim or authorizes a
 * retraction because a legitimate release consumes the same source proofs.
 */

import { decodeToken } from './token';
import { getWallet } from './mint';
import type { Pledge, Retraction } from '$lib/bounty/types';
import { validatePledgeRetraction } from '$lib/bounty/retraction-validation';
import { assertMintAccess, normalizeMintAccessUrl, type MintAccess } from './mint-access';
import { hasCompleteProofStates } from './proof-states';
import { AsyncWorkAbortedError, BoundedAsyncExecutor } from '$lib/utils/bounded-async';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

const checks = new BoundedAsyncExecutor();

/** Pledges whose tokens have been spent but no retraction event exists */
type SpentPledgeId = string;

export interface SpendMonitorOptions {
	signal?: AbortSignal;
	/** Optional consent for this scan's exact mint; automatic callers never create consent. */
	access?: MintAccess;
}

function assertActive(signal?: AbortSignal): void {
	if (signal?.aborted) throw new AsyncWorkAbortedError();
}

/**
 * Check if any of a pledge's tokens have been spent at the mint.
 *
 * This is a direct mint query — more authoritative than the cached
 * token validator status. Returns true if ANY proof is spent.
 */
async function areTokensSpent(
	cashuToken: string,
	mintUrl: string,
	options: SpendMonitorOptions
): Promise<boolean> {
	try {
		assertActive(options.signal);
		return await checks.submit(
			async (context) => {
				context.throwIfStale();
				const mint = assertMintAccess(mintUrl, options.access);
				const tokenInfo = await decodeToken(cashuToken);
				context.throwIfStale();
				if (
					!tokenInfo ||
					tokenInfo.proofs.length === 0 ||
					tokenInfo.proofs.length > SECURITY_LIMITS.maxTokenProofs
				)
					return false;
				if (normalizeMintAccessUrl(tokenInfo.mint) !== mint) return false;
				// Never attach a scan's abort signal to a shared wallet initialization.
				const wallet = await getWallet(mint, options.access);
				context.throwIfStale();
				// cashu-ts 3.4.1 checkProofsStates has no per-call signal and internally
				// chunks at 100. Submit one chunk at a time to stop between SDK requests.
				// In-flight requests retain this slot until the mint transport deadline.
				let anySpent = false;
				for (let offset = 0; offset < tokenInfo.proofs.length; offset += 100) {
					context.throwIfStale();
					assertMintAccess(mint, options.access);
					const batch = tokenInfo.proofs.slice(offset, offset + 100);
					const states = await wallet.checkProofsStates(batch);
					context.throwIfStale();
					if (!hasCompleteProofStates(states, batch.length)) return false;
					if (states.some((s) => s.state === 'SPENT')) {
						anySpent = true;
						break;
					}
				}
				return anySpent;
			},
			{ signal: options.signal }
		);
	} catch {
		assertActive(options.signal);
		// Can't reach mint — assume not spent (fail-safe)
		return false;
	}
}

/**
 * Detect pledges whose tokens are spent but have no retraction event.
 *
 * @param pledges - Active pledges for a bounty
 * @param retractions - Known retraction events for this bounty
 * @returns Array of pledge IDs that are spent but unretracted
 */
export async function detectSpentUnretractedPledges(
	pledges: Pledge[],
	retractions: Retraction[],
	options: SpendMonitorOptions = {}
): Promise<SpentPledgeId[]> {
	assertActive(options.signal);
	// An incomplete oversized scan must not suggest an authoritative spend result.
	if (
		pledges.length > SECURITY_LIMITS.maxFinancialClaims ||
		retractions.length > SECURITY_LIMITS.maxFinancialClaims
	)
		return [];
	const pledgesById = new Map(pledges.map((pledge) => [pledge.id, pledge]));
	const retractedIds = new Set<string>();
	for (const retraction of retractions) {
		assertActive(options.signal);
		if (retraction.type !== 'pledge' || !retraction.pledgeEventId) continue;
		const targetPledge = pledgesById.get(retraction.pledgeEventId);
		if (
			targetPledge &&
			validatePledgeRetraction(retraction, targetPledge, targetPledge.bountyAddress).valid
		) {
			retractedIds.add(targetPledge.id);
		}
	}

	const spentUnretracted: SpentPledgeId[] = [];

	for (const pledge of pledges) {
		assertActive(options.signal);
		// Skip already-retracted pledges
		if (retractedIds.has(pledge.id)) continue;

		// Check if tokens are spent at the mint
		const spent = await areTokensSpent(pledge.cashuToken, pledge.mintUrl, options);
		assertActive(options.signal);
		if (spent) {
			spentUnretracted.push(pledge.id);
		}
	}

	return spentUnretracted;
}
