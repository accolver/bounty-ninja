import { SECURITY_LIMITS } from '$lib/utils/security-limits';

export type MutableProofState = 'UNSPENT' | 'SPENT' | 'PENDING';

/** Exact, nonempty response cardinality and a finite NUT-07 state vocabulary. */
export function hasCompleteProofStates(
	states: unknown,
	expectedCount: number
): states is Array<{ state: MutableProofState }> {
	return (
		Number.isInteger(expectedCount) &&
		expectedCount > 0 &&
		expectedCount <= SECURITY_LIMITS.maxTokenProofs &&
		Array.isArray(states) &&
		states.length === expectedCount &&
		Array.from(states).every(
			(entry) =>
				entry !== null &&
				typeof entry === 'object' &&
				(entry.state === 'UNSPENT' || entry.state === 'SPENT' || entry.state === 'PENDING')
		)
	);
}
