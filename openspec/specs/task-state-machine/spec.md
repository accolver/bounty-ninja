## Requirements

### Requirement: Trusted Bounty Lifecycle

All routes and actions SHALL derive lifecycle from the shared validated
financial projection, not raw event presence or declared amounts.

Proof-claim policy version 2 has `PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`.
Ordinary public token claims SHALL remain unavailable/unverified and contribute
zero trusted financial authority. Thus they cannot drive the financial stages
below, even with genuine issuance, unspent proofs, or ready scoped relay coverage.

#### Scenario: Main progression

- **WHEN** projected events change
- **THEN** status SHALL be derived from validated prerequisites for `draft`,
  `open`, `in_review`, `consensus_reached`, `releasing`, and `completed`
- **AND** `completed` SHALL require one valid source-bound payout for every
  active validated source pledge

#### Scenario: Trusted inputs

- **WHEN** a pledge is invalid, replayed, retracted, unavailable, or spent
  without a valid source-bound settlement
- **THEN** it SHALL not create funding, voting weight, consensus, release
  authority, completion, or reputation

#### Scenario: Legacy settlement without authorization

- **WHEN** a legacy spent source has an apparently source-bound public payout
- **THEN** spend state and old validity SHALL NOT preserve financial authority
  without authenticated claim/source/output binding
- **AND** history and recovery material SHALL remain available as unverified

#### Scenario: Ambiguous consensus

- **WHEN** multiple solutions meet quorum
- **THEN** no winner SHALL be selected and release SHALL remain blocked

### Requirement: Side States

An authorized creator Kind 7305 bounty retraction SHALL produce `cancelled`.
An expired deadline before completion SHALL produce `expired`, but SHALL not
unlock Cashu proofs. Unauthorized and cross-bounty retractions SHALL be ignored.
Latest-event choices SHALL use deterministic `(created_at, id)` ordering; this
ordering SHALL NOT select proof ownership or authorize a financial claim.
