import type { ConsensusResult, Solution, Vote, VoteTally } from './types';
import { getVoteQuorumFraction } from '$lib/utils/env';
import { compareEventOrder } from './event-order';

/**
 * Calculate the voting weight for a given pledge amount.
 * Linear weighting: weight equals the pledge amount in sats.
 * Returns 0 for zero or negative amounts.
 */
export function calculateVoteWeight(pledgeAmountSats: number): number {
	return Number.isSafeInteger(pledgeAmountSats) && pledgeAmountSats > 0 ? pledgeAmountSats : 0;
}

/**
 * Tally votes for a specific solution.
 *
 * Rules:
 * - Deduplicate: if a pubkey voted multiple times, only the latest vote counts
 * - Non-pledger votes are ignored (pubkey must exist in pledgesByPubkey)
 * - Linear weighting: vote weight = pledge amount
 * - Quorum = totalPledgedSats * PUBLIC_VOTE_QUORUM_PERCENT/100 (default 66%)
 * - isApproved: approveWeight > rejectWeight AND approveWeight >= quorum
 * - isRejected: rejectWeight > approveWeight AND rejectWeight >= quorum
 */
export function tallyVotes(
	votes: Vote[],
	pledgesByPubkey: Map<string, number>,
	totalPledgedSats: number
): VoteTally {
	// Handle edge case: invalid, NaN, non-integer, or non-positive total pledged
	if (!Number.isSafeInteger(totalPledgedSats) || totalPledgedSats <= 0) {
		return {
			approveWeight: 0,
			rejectWeight: 0,
			quorum: 0,
			isApproved: false,
			isRejected: false,
			isTied: false,
			quorumPercent: 0
		};
	}

	const quorumFraction = getVoteQuorumFraction();
	const quorumThresholdPercent = Math.round(quorumFraction * 100);
	const quorum = totalPledgedSats * quorumFraction;

	// Deduplicate using the protocol's total event order.
	const latestVoteByPubkey = new Map<string, Vote>();
	for (const vote of votes) {
		const existing = latestVoteByPubkey.get(vote.pubkey);
		if (!existing || compareEventOrder(existing, vote) < 0) {
			latestVoteByPubkey.set(vote.pubkey, vote);
		}
	}

	let approveWeightBig = 0n;
	let rejectWeightBig = 0n;

	for (const vote of latestVoteByPubkey.values()) {
		// Non-pledger votes are ignored
		const pledgeAmount = pledgesByPubkey.get(vote.pubkey);
		if (pledgeAmount === undefined) continue;

		const weight = calculateVoteWeight(pledgeAmount);
		if (weight === 0) continue;

		if (vote.choice === 'approve') {
			approveWeightBig += BigInt(weight);
		} else {
			rejectWeightBig += BigInt(weight);
		}
	}

	const approveWeight = Number(approveWeightBig);
	const rejectWeight = Number(rejectWeightBig);
	const totalVoteWeight = approveWeight + rejectWeight;
	const quorumPercent = (totalVoteWeight / totalPledgedSats) * 100;

	// Tie: both sides have equal weight and both are > 0.
	// Ties favor rejection — a strict majority is required to approve.
	// However, a tie is not a rejection either — it indicates no consensus.
	const isTied = approveWeightBig === rejectWeightBig && approveWeightBig > 0n;
	const requiredWeighted = BigInt(totalPledgedSats) * BigInt(quorumThresholdPercent);
	const meetsApproveQuorum = approveWeightBig * 100n >= requiredWeighted;
	const meetsRejectQuorum = rejectWeightBig * 100n >= requiredWeighted;

	return {
		approveWeight,
		rejectWeight,
		quorum,
		isApproved: !isTied && approveWeightBig > rejectWeightBig && meetsApproveQuorum,
		isRejected: !isTied && rejectWeightBig > approveWeightBig && meetsRejectQuorum,
		isTied,
		quorumPercent
	};
}

const EMPTY_TALLY: VoteTally = Object.freeze({
	approveWeight: 0,
	rejectWeight: 0,
	quorum: 0,
	isApproved: false,
	isRejected: false,
	isTied: false,
	quorumPercent: 0
});

export function deriveConsensus(
	solutions: readonly Solution[],
	votes: readonly Vote[],
	votingPowerByPubkey: ReadonlyMap<string, number>,
	totalPledgedSats: number,
	relatedEventsComplete: boolean
): ConsensusResult {
	const tallies = new Map<string, VoteTally>();
	if (!relatedEventsComplete) {
		return { state: 'incomplete', reason: 'Related event loading is incomplete', tallies };
	}
	if (!Number.isSafeInteger(totalPledgedSats) || totalPledgedSats <= 0) {
		for (const solution of solutions) {
			tallies.set(solution.id, { ...EMPTY_TALLY });
		}
		return { state: 'none', tallies };
	}

	// Pre-group votes by solutionId in O(V) instead of O(S * V) filtering per solution.
	const votesBySolution = new Map<string, Vote[]>();
	for (const vote of votes) {
		let list = votesBySolution.get(vote.solutionId);
		if (!list) {
			list = [];
			votesBySolution.set(vote.solutionId, list);
		}
		list.push(vote);
	}

	const powerMap = new Map(votingPowerByPubkey);
	const approved: Solution[] = [];
	for (const solution of solutions) {
		const solutionVotes = votesBySolution.get(solution.id) ?? [];
		const tally = tallyVotes(solutionVotes, powerMap, totalPledgedSats);
		tallies.set(solution.id, tally);
		if (tally.isApproved) approved.push(solution);
	}

	if (approved.length === 0) return { state: 'none', tallies };
	if (approved.length === 1) return { state: 'unique', winner: approved[0], tallies };
	return {
		state: 'ambiguous',
		approvedSolutionIds: approved.map((solution) => solution.id).sort(),
		tallies
	};
}
