## Requirements

### Requirement: Fail-Closed Financial Verification

Kind 7302 pledge and Kind 7304 payout tokens SHALL be checked for unit, positive
proof amounts, sum, normalized mint, exact keyset/proof identities, observed
replay, mint proof state, cryptographic DLEQ issuance evidence, NUT-11 support,
declared payment key, and permanent P2PK policy. Token validity alone SHALL NOT
confer financial authority: authenticated proof-claim authorization is a separate
prerequisite. `pending`, `unavailable`, and `invalid` results SHALL contribute
zero trusted value.

NUT-07 state SHALL NOT establish issuance authenticity. Missing or unverifiable
DLEQ evidence against the proof's exact mint keyset SHALL be invalid.

### Requirement: Unavailable Proof-Claim Authorization

`src/lib/cashu/proof-claim-policy.ts` SHALL enforce
`PROOF_CLAIM_POLICY_VERSION = 2` and
`PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`. The supported manual Minibits
export has no authenticated claimant/bounty/proof binding. Ordinary public
claims SHALL remain unavailable/unverified with zero trusted funding, voting,
consensus, settlement, completion, or payment-derived reputation authority.
New pledge/release starts SHALL be blocked independently of the payment-write
flag. Existing journal recovery SHALL be preserved without granting authority.

The pinned wallet evidence and future, non-deployable review requirements are
in [Public Proof-Claim Authorization](../../../docs/PROOF-CLAIM-AUTHORIZATION.md).
A public payment tag, Nostr signature, token possession, memo, timestamp,
first-seen ordering, or `SIG_INPUTS` spend witness SHALL NOT establish ownership.

#### Scenario: Genuine public token copied by another claimant

- **WHEN** a claimant publishes an issued, correctly locked, unspent token
- **THEN** issuance and lock checks SHALL NOT authenticate that claimant
- **AND** the claim SHALL have zero trusted financial authority even if no
  duplicate has yet been observed

#### Scenario: Legacy verified result

- **WHEN** a legacy event or cached verification result is loaded
- **THEN** it SHALL be evaluated under the current claim policy
- **AND** old validity or completion SHALL NOT be grandfathered into authority
- **AND** recovery material SHALL be retained

#### Scenario: Mint unavailable

- **WHEN** proof state cannot be established
- **THEN** the pledge SHALL remain visible as unavailable/unverified
- **AND** it SHALL not contribute financial state or authorize an action

#### Scenario: Unsupported locktime token

- **WHEN** a new pledge proof contains a locktime or refund key
- **THEN** it SHALL be invalid under the permanent Minibits policy
- **AND** no reclaim promise SHALL be inferred from its timestamp

### Requirement: Mutable Proof State

Proof-state results SHALL be freshness-bounded and revalidated for financial
actions because a previously unspent proof can later be spent. Spend state is
separate from issuance authenticity and claim authorization. A spent source
alone SHALL NOT prove release or reclaim. Historical source/payout spend may
only support settlement after authenticated source/winner/output binding and
all other validation; those prerequisites are unavailable for ordinary public
claims under the current policy.

Replay checks SHALL be mint-scoped across pledge and payout outputs in all
loaded bounties; observed reuse and payout/source identity overlap SHALL fail
closed. Duplicate rejection SHALL NOT select a rightful claimant. Financial
relay readiness SHALL require real wire EOSE for the current subscription
generation from every selected relay, without truncation or admission loss.
This covers only selected relays and filters, not network-wide truth or proof
ownership. No amount of scoped coverage SHALL override unavailable authorization.
