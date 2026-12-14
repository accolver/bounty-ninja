import type { ProofIdentity } from '$lib/cashu/types';
import {
	PROOF_CLAIM_AUTHORIZATION_AVAILABLE,
	PROOF_CLAIM_POLICY_VERSION
} from '$lib/cashu/proof-claim-policy';
import { compareEventOrder } from './event-order';
import { deriveConsensus } from './voting';
import { validatePayout } from './payout-validation';
import {
	getBountyAddress,
	validateBountyRetraction,
	validatePledgeRetraction
} from './retraction-validation';
import type {
	BountyStatus,
	FinancialProjection,
	FinancialProjectionInput,
	Payout,
	Pledge,
	Retraction,
	Solution
} from './types';

export const FINANCIAL_PROJECTION_POLICY_VERSION = PROOF_CLAIM_POLICY_VERSION;

function deriveProjectedStatus(
	input: FinancialProjectionInput,
	cancelled: boolean,
	validatedFunding: number,
	solutionCount: number,
	consensusState: FinancialProjection['consensus']['state'],
	releasedCount: number,
	releaseComplete: boolean
): BountyStatus {
	if (releaseComplete) return 'completed';
	if (releasedCount > 0) return 'releasing';
	if (cancelled) return 'cancelled';
	if (validatedFunding === 0) return 'draft';
	if (input.bounty.deadline !== null && input.bounty.deadline <= input.now) return 'expired';
	if (consensusState === 'unique') return 'consensus_reached';
	if (solutionCount > 0) return 'in_review';
	return 'open';
}

function isCurrentVerification(
	verification: FinancialProjectionInput['pledgeVerifications'] extends ReadonlyMap<string, infer V>
		? V
		: never,
	now: number
): boolean {
	return (
		PROOF_CLAIM_AUTHORIZATION_AVAILABLE &&
		verification.policyVersion === PROOF_CLAIM_POLICY_VERSION &&
		verification.status === 'valid' &&
		verification.validUntil !== null &&
		verification.validUntil > now
	);
}

/** Project one bounty from structurally parsed events plus explicit verification records. */
export function projectFinancialState(input: FinancialProjectionInput): FinancialProjection {
	const bountyAddress = getBountyAddress(input.bounty);
	const pendingPledges: Pledge[] = [];
	const unavailablePledges: Pledge[] = [];
	const invalidPledges: Pledge[] = [];
	const validatedPledges: Pledge[] = [];
	const proofOwners = new Map<ProofIdentity, string>();

	const sameBountyPledges = input.pledges
		.filter((pledge) => pledge.bountyAddress === bountyAddress)
		.sort(compareEventOrder);
	for (const pledge of sameBountyPledges) {
		const verification = input.pledgeVerifications.get(pledge.id);
		// Policy v1 treated public-token possession as ownership. Never restore that
		// authority from a cached/injected record, even if its old status says valid.
		if (!PROOF_CLAIM_AUTHORIZATION_AVAILABLE) {
			unavailablePledges.push(pledge);
			continue;
		}
		if (!verification || verification.status === 'pending') {
			pendingPledges.push(pledge);
			continue;
		}
		if (verification.status === 'invalid' || verification.pledgeId !== pledge.id) {
			invalidPledges.push(pledge);
			continue;
		}
		if (verification.status === 'unavailable' || !isCurrentVerification(verification, input.now)) {
			unavailablePledges.push(pledge);
			continue;
		}
		if (verification.proofIdentities.length === 0) {
			invalidPledges.push(pledge);
			continue;
		}
		if (!input.globalProofSetComplete || !input.relatedEventsComplete) {
			unavailablePledges.push(pledge);
			continue;
		}
		if (
			verification.proofIdentities.some(
				(identity) => input.globalProofOwners.get(identity) !== pledge.id
			)
		) {
			invalidPledges.push(pledge);
			continue;
		}
		if (verification.proofIdentities.some((identity) => proofOwners.has(identity))) {
			invalidPledges.push(pledge);
			continue;
		}
		validatedPledges.push(pledge);
		for (const identity of verification.proofIdentities) proofOwners.set(identity, pledge.id);
	}

	const pledgesById = new Map(validatedPledges.map((pledge) => [pledge.id, pledge]));
	const authorizedBountyRetractions: Retraction[] = [];
	const validPledgeRetractions: Retraction[] = [];
	const earliestRetractionByPledgeId = new Map<string, Retraction>();
	let cancelled = false;
	for (const retraction of [...input.retractions].sort(compareEventOrder)) {
		if (retraction.type === 'bounty') {
			if (validateBountyRetraction(retraction, input.bounty).valid) {
				authorizedBountyRetractions.push(retraction);
				cancelled = true;
			}
			continue;
		}
		const pledge = retraction.pledgeEventId ? pledgesById.get(retraction.pledgeEventId) : undefined;
		if (pledge && validatePledgeRetraction(retraction, pledge, bountyAddress).valid) {
			validPledgeRetractions.push(retraction);
			if (!earliestRetractionByPledgeId.has(pledge.id)) {
				earliestRetractionByPledgeId.set(pledge.id, retraction);
			}
		}
	}

	const solutions = input.solutions
		.filter((solution) => solution.bountyAddress === bountyAddress)
		.sort(compareEventOrder);
	const solutionIds = new Set(solutions.map((solution) => solution.id));
	const votes = input.votes
		.filter((vote) => vote.bountyAddress === bountyAddress && solutionIds.has(vote.solutionId))
		.sort(compareEventOrder);
	const sortedPayouts = [...input.payouts].sort(compareEventOrder);
	const earliestBountyRetraction = authorizedBountyRetractions[0] ?? null;
	const earliestPayoutByPledgeId = new Map<string, Payout>();
	for (const payout of sortedPayouts) {
		if (payout.sourcePledgeId && !earliestPayoutByPledgeId.has(payout.sourcePledgeId)) {
			earliestPayoutByPledgeId.set(payout.sourcePledgeId, payout);
		}
	}
	const candidatePledges = validatedPledges.filter((pledge) => {
		const earliestRetraction = earliestRetractionByPledgeId.get(pledge.id);
		if (!earliestRetraction) return true;
		const earliestPayout = earliestPayoutByPledgeId.get(pledge.id);
		return Boolean(earliestPayout && compareEventOrder(earliestPayout, earliestRetraction) < 0);
	});
	let activePledges = candidatePledges.filter((pledge) => {
		const state = input.pledgeVerifications.get(pledge.id)?.proofState;
		return state === 'unspent' || state === 'spent';
	});

	const evaluate = (currentPledges: readonly Pledge[]) => {
		const validatedFunding = currentPledges.reduce((sum, pledge) => sum + pledge.amount, 0);
		const votingPowerByPubkey = new Map<string, number>();
		for (const pledge of currentPledges) {
			votingPowerByPubkey.set(
				pledge.pubkey,
				(votingPowerByPubkey.get(pledge.pubkey) ?? 0) + pledge.amount
			);
		}
		const currentConsensus = deriveConsensus(
			solutions,
			votes,
			votingPowerByPubkey,
			validatedFunding,
			input.relatedEventsComplete
		);
		const activePledgesById = new Map(currentPledges.map((pledge) => [pledge.id, pledge]));
		const validPayouts: Payout[] = [];
		const payoutValidations = [];
		const releasedPledgeIds = new Set<string>();
		const validPayoutByPledgeId = new Map<string, Payout>();
		let lockedWinner: Solution | null = null;
		let lockedConsensus: FinancialProjection['consensus'] | null = null;
		const canEvaluatePayoutConsensus =
			PROOF_CLAIM_AUTHORIZATION_AVAILABLE && validatedFunding > 0 && input.relatedEventsComplete;
		let voteCursor = 0;
		const votesUpToPayout: typeof votes = [];
		for (const payout of sortedPayouts) {
			while (voteCursor < votes.length && compareEventOrder(votes[voteCursor], payout) <= 0) {
				votesUpToPayout.push(votes[voteCursor]);
				voteCursor++;
			}
			const cancelledBeforePayout = Boolean(
				!lockedWinner &&
				earliestBountyRetraction &&
				compareEventOrder(earliestBountyRetraction, payout) <= 0
			);
			let consensusAtPayout: FinancialProjection['consensus'] | null = null;
			let winner: Solution | null;
			if (lockedWinner) {
				winner = lockedWinner;
			} else if (
				!canEvaluatePayoutConsensus ||
				cancelledBeforePayout ||
				!payout.sourcePledgeId ||
				!activePledgesById.has(payout.sourcePledgeId)
			) {
				winner = null;
			} else {
				consensusAtPayout = deriveConsensus(
					solutions,
					votesUpToPayout,
					votingPowerByPubkey,
					validatedFunding,
					input.relatedEventsComplete
				);
				winner = consensusAtPayout.state === 'unique' ? consensusAtPayout.winner : null;
			}
			const sourceRetraction = payout.sourcePledgeId
				? earliestRetractionByPledgeId.get(payout.sourcePledgeId)
				: undefined;
			const retractedBeforePayout = Boolean(
				sourceRetraction && compareEventOrder(sourceRetraction, payout) <= 0
			);
			const activePledgesForPayout =
				retractedBeforePayout && payout.sourcePledgeId
					? new Map([...activePledgesById].filter(([id]) => id !== payout.sourcePledgeId))
					: activePledgesById;
			const validation = validatePayout(payout, {
				bountyAddress,
				bountyMint: input.bounty.mintUrl ?? '',
				winner,
				activePledgesById: activePledgesForPayout,
				payoutTokenVerifications: input.payoutTokenVerifications,
				pledgeVerifications: input.pledgeVerifications,
				alreadyReleasedPledgeIds: releasedPledgeIds,
				globalProofOwners: input.globalProofOwners,
				globalProofSetComplete: input.globalProofSetComplete,
				now: input.now
			});
			payoutValidations.push(validation);
			if (validation.status === 'valid' && validation.sourcePledgeId) {
				validPayouts.push(payout);
				releasedPledgeIds.add(validation.sourcePledgeId);
				validPayoutByPledgeId.set(validation.sourcePledgeId, payout);
				if (!lockedWinner && consensusAtPayout && consensusAtPayout.state === 'unique') {
					lockedWinner = consensusAtPayout.winner;
					lockedConsensus = consensusAtPayout;
				}
			}
		}
		return {
			validatedFunding,
			votingPowerByPubkey,
			consensus: lockedConsensus ?? currentConsensus,
			validPayouts,
			payoutValidations,
			releasedPledgeIds,
			validPayoutByPledgeId
		};
	};

	let evaluated = evaluate(activePledges);
	for (let pass = 0; pass <= candidatePledges.length; pass++) {
		const currentIds = new Set(activePledges.map((pledge) => pledge.id));
		const nextPledges = candidatePledges.filter((pledge) => {
			const state = input.pledgeVerifications.get(pledge.id)?.proofState;
			const earliestRetraction = earliestRetractionByPledgeId.get(pledge.id);
			const validPayout = evaluated.validPayoutByPledgeId.get(pledge.id);
			if (earliestRetraction) {
				return Boolean(
					state === 'spent' &&
					currentIds.has(pledge.id) &&
					validPayout &&
					compareEventOrder(validPayout, earliestRetraction) < 0
				);
			}
			return (
				state === 'unspent' ||
				(state === 'spent' &&
					currentIds.has(pledge.id) &&
					evaluated.releasedPledgeIds.has(pledge.id))
			);
		});
		if (
			nextPledges.length === activePledges.length &&
			nextPledges.every((pledge, index) => pledge.id === activePledges[index]?.id)
		) {
			break;
		}
		activePledges = nextPledges;
		evaluated = evaluate(activePledges);
	}

	const {
		validatedFunding,
		votingPowerByPubkey,
		consensus,
		validPayouts,
		payoutValidations,
		releasedPledgeIds,
		validPayoutByPledgeId
	} = evaluated;
	const authorizedRetractions = [
		...authorizedBountyRetractions,
		...validPledgeRetractions.filter((retraction) => {
			const releasedPayout = retraction.pledgeEventId
				? validPayoutByPledgeId.get(retraction.pledgeEventId)
				: undefined;
			return !releasedPayout || compareEventOrder(retraction, releasedPayout) <= 0;
		})
	].sort(compareEventOrder);
	const requiredPledgeIds = new Set(activePledges.map((pledge) => pledge.id));
	const releasedAmount = validPayouts.reduce((sum, payout) => sum + payout.amount, 0);
	const releaseComplete =
		requiredPledgeIds.size > 0 && releasedPledgeIds.size === requiredPledgeIds.size;
	const releaseProgress = {
		requiredPledgeIds,
		releasedPledgeIds,
		releasedAmount,
		totalAmount: validatedFunding,
		complete: releaseComplete
	};

	return {
		policyVersion: FINANCIAL_PROJECTION_POLICY_VERSION,
		projectedAt: input.now,
		bountyAddress,
		validatedPledges,
		activePledges,
		pendingPledges,
		unavailablePledges,
		invalidPledges,
		proofOwners,
		globalProofSetComplete: input.globalProofSetComplete,
		financialDataComplete: input.globalProofSetComplete && input.relatedEventsComplete,
		validatedFunding,
		votingPowerByPubkey,
		solutions,
		consensus,
		authorizedRetractions,
		validPayouts,
		payoutValidations,
		releaseProgress,
		cancelled,
		status: deriveProjectedStatus(
			input,
			cancelled,
			validatedFunding,
			solutions.length,
			consensus.state,
			releasedPledgeIds.size,
			releaseComplete
		)
	};
}
