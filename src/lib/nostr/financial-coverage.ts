import type { FinancialProjection } from '$lib/bounty/types';

/** Retain display data while withdrawing funding, voting, and release authority synchronously. */
export function incompleteProjection(projection: FinancialProjection): FinancialProjection {
	return {
		...projection,
		financialDataComplete: false,
		globalProofSetComplete: false,
		validatedPledges: [],
		activePledges: [],
		validatedFunding: 0,
		validPayouts: [],
		votingPowerByPubkey: new Map(),
		releaseProgress: {
			requiredPledgeIds: new Set(),
			releasedPledgeIds: new Set(),
			releasedAmount: 0,
			totalAmount: 0,
			complete: false
		},
		consensus: {
			state: 'incomplete',
			reason: 'Financial relay coverage or verification is incomplete',
			tallies: new Map()
		}
	};
}
