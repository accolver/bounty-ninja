# NUT-11 Pledge Policy

Bounty.ninja uses the NUT-11 `P2PK` condition implemented by
`@cashu/cashu-ts` 3.4.1. Payment writes remain disabled. Independently,
proof-claim policy version 2 sets `PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`:
new pledge/release starts are blocked and ordinary public token claims have zero
trusted financial authority. Existing recovery is preserved. See
[Public Proof-Claim Authorization](PROOF-CLAIM-AUTHORIZATION.md) for the exact
Minibits version, evidence, and future review requirements.

## Required Conditions

Every pledge and payout proof must contain:

- Exactly one primary compressed public key, including its `02`/`03` parity.
- No additional `pubkeys`.
- No `locktime`.
- No `refund` keys.
- `n_sigs`: 1.
- `sigflag`: `SIG_INPUTS`.

Validation parses the raw NUT-11 secret. Duplicate policy tags, duplicate
additional keys, non-canonical integer strings, unknown tags, and conflicting
refund/locktime policy are rejected rather than normalized by convenience
accessors.

This is a permanent lock. A bounty deadline never changes Cashu authorization.
Parity-less x-only keys and npubs are rejected because inventing an `02` prefix
can redirect an odd-parity Minibits key.

## Mint Contract

The mint must advertise NUT-11 support through `MintInfo.isSupported(11)` for
the P2PK flow. Missing or negative support fails closed. In the supported manual
handoff, Minibits creates the outputs; Bounty.ninja validates the exported token.
Every proof must carry NUT-12 DLEQ evidence and cashu-ts must verify it against
the exact mint keyset. NUT-07 `UNSPENT` is only
mutable spend state and never proves mint issuance.

These checks establish issuance and lock policy, not authorization to attribute
public proofs to a Nostr identity and bounty. The pinned Minibits export lacks
that binding. A matching public payment tag, token memo, timestamp, first-seen
order, or `SIG_INPUTS` spend witness cannot substitute for it. Passing all token
checks or receiving real scoped relay EOSE therefore does not make a public claim
financially authoritative under the current policy.

## Verification

`src/tests/integration/nut11-policy.test.ts` creates real cashu-ts `OutputData`
and verifies permanent signature behavior. `issuance-evidence.test.ts` verifies
a real NUT-12 fixture and rejects fabricated proof signatures.

Canonical protocol: `https://github.com/cashubtc/nuts/blob/main/11.md`.
