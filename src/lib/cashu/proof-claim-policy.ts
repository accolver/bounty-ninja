/**
 * Ordinary Minibits P2PK exports prove issuance/locking, not authorization to
 * attribute a public proof to a Nostr identity and bounty. There is currently no
 * supported external-wallet ownership attestation. Do not infer one from public
 * payment tags, token possession, timestamps, or SIG_INPUTS spend witnesses.
 *
 * Enable a future protocol only with a verified wallet producer, authenticated
 * claim/proof/source binding, a migration policy, and adversarial replay tests.
 */
export const PROOF_CLAIM_POLICY_VERSION = 2;
export const PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false;

export const PROOF_CLAIM_UNAVAILABLE_MESSAGE =
	'Funding is unavailable: the supported Minibits export cannot prove that a public token belongs to this bounty identity. Existing claims remain visible but do not count toward funding, voting, or settlement.';

export function assertProofClaimAuthorizationAvailable(): void {
	if (!PROOF_CLAIM_AUTHORIZATION_AVAILABLE) {
		throw new Error(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
	}
}
