import type { FinancialProjection } from '$lib/bounty/types';

/** Retain display data while withdrawing voting/release authority synchronously. */
export function incompleteProjection(projection: FinancialProjection): FinancialProjection {
	return {
		...projection,
		financialDataComplete: false,
		globalProofSetComplete: false,
		votingPowerByPubkey: new Map(),
		consensus: {
			state: 'incomplete',
			reason: 'Financial relay coverage or verification is incomplete',
			tallies: new Map()
		}
	};
}
