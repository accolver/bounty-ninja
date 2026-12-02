## ADDED Requirements

### Requirement: VoteButton Component

The system SHALL provide a `VoteButton.svelte` component at
`src/lib/components/voting/VoteButton.svelte` that allows pledgers to cast
approve or reject votes on solutions. The component SHALL render two buttons:
"Approve" and "Reject". The component SHALL use Svelte 5 runes for all reactive
state. Financial eligibility SHALL use the shared authorized projection, not
raw pledge event presence. Under claim policy version 2, ordinary public token
claims are unavailable/unverified and have zero voting power; they cannot enable
voting or consensus. The eligible scenarios below require authorization that is
currently unavailable for those claims.

#### Scenario: VoteButton for eligible pledger

- **WHEN** an authenticated user with positive authorized, validated Kind 7302
  funding and complete scoped financial coverage views an eligible solution
- **THEN** the VoteButton SHALL render enabled "Approve" and "Reject" buttons
- **AND** the user's trusted vote weight SHALL be displayed

#### Scenario: VoteButton for non-pledger

- **WHEN** an authenticated user who has NOT pledged to the task views a
  solution
- **THEN** the VoteButton SHALL render disabled buttons
- **AND** SHALL display a tooltip: "Only funders can vote"

#### Scenario: VoteButton for unauthenticated user

- **WHEN** an unauthenticated user views a solution
- **THEN** the VoteButton SHALL render disabled buttons
- **AND** SHALL display a tooltip: "Sign in and fund this task to vote"

#### Scenario: VoteButton after user has already voted

- **WHEN** a user who has already voted on a solution views the VoteButton
- **THEN** the button corresponding to their current vote SHALL be visually
  highlighted (active state)
- **AND** while still eligible, clicking the opposite button SHALL allow a vote change
  (publish a new Kind 1018 event)

### Requirement: Voting Eligibility Enforcement

Only pubkeys with positive authorized funding in the shared financial projection
for the specific bounty SHALL be eligible. A Kind 7302 event, matching public
payment key, issuance evidence, or scoped relay EOSE is insufficient to establish
claim ownership. See `token-validation` for the current fail-closed policy.

**Note:** Relays will accept any Kind 1018 event regardless of pledger status.
Eligibility enforcement is client-side only — the app validates on read by
ignoring votes from non-pledgers when computing tallies. This is a known
limitation documented in PRD Section 22.1.

#### Scenario: Pledger eligibility check

- **WHEN** a Kind 1018 vote event is received
- **THEN** the system SHALL look up the voter's pubkey in the authorized voting
  power projection for the referenced bounty
- **AND** if the voter has no trusted funding, the vote SHALL be assigned zero
  weight and excluded from the tally

#### Scenario: Multiple pledges from same pubkey

- **WHEN** a voter has multiple Kind 7302 pledges for the same bounty
- **THEN** only authorized, active validated funding SHALL be summed
- **AND** the vote weight SHALL be `totalPledgeAmount` (linear)

### Requirement: Kind 1018 Vote Event Construction

The system SHALL construct a Kind 1018 event with the following tag structure as
defined in PRD Section 6.5:

**Required tags:**

- `["a", "37300:<task-creator-pubkey>:<d-tag>", "<relay-hint>"]` — task
  reference
- `["e", "<solution-event-id>", "<relay-hint>"]` — reference to the solution
  being voted on
- `["p", "<solution-author-pubkey>"]` — for notifications to the solution author
- `["vote", "approve"]` or `["vote", "reject"]` — the vote choice
- `["client", "bounty.ninja"]` — application identifier

**Content field:** Optional comment explaining the vote.

#### Scenario: Approve vote event

- **WHEN** a pledger clicks "Approve" on a solution
- **THEN** the event SHALL include `["vote", "approve"]`
- **AND** the `e` tag SHALL reference the solution's event ID
- **AND** the `a` tag SHALL reference the task's NIP-33 address

#### Scenario: Reject vote event

- **WHEN** a pledger clicks "Reject" on a solution
- **THEN** the event SHALL include `["vote", "reject"]`

### Requirement: Vote Deduplication

Each pubkey MAY vote once per solution. If a pubkey publishes multiple Kind 1018
events for the same solution, the latest event by deterministic `(created_at, id)`
ordering SHALL be the canonical vote. Earlier votes SHALL be superseded. This
vote ordering SHALL NOT determine proof ownership.

#### Scenario: Voter changes their vote

- **WHEN** a pledger who previously voted "approve" now votes "reject" on the
  same solution
- **THEN** a new Kind 1018 event SHALL be published with `["vote", "reject"]`
- **AND** the tally computation SHALL use only the latest vote (highest
  `created_at`) per pubkey per solution
- **AND** the previous "approve" weight SHALL be removed and replaced with
  "reject" weight

#### Scenario: Duplicate vote same choice

- **WHEN** a pledger votes "approve" on a solution they already approved
- **THEN** the system SHOULD prevent publishing a redundant event
- **AND** SHALL display a toast: "You have already voted to approve this
  solution"

### Requirement: Linear Weighted Vote Tally

Vote weight SHALL be calculated from authorized funding in sats (linear:
1 trusted sat = 1 vote weight). The tally SHALL use `tallyVotes()` from
`src/lib/bounty/voting.ts`, never raw public claimed amounts.

#### Scenario: Vote weight calculation

- **WHEN** a voter has 10,000 sats of authorized funding in the projection
- **THEN** their vote weight SHALL be `10000`

#### Scenario: Zero pledge amount

- **WHEN** a voter has 0 sats pledged (non-pledger)
- **THEN** their vote weight SHALL be 0
- **AND** their vote SHALL be excluded from the tally

#### Scenario: Quorum determination

- **WHEN** authorized projected funding is 40,000 sats with the default 66% quorum
- **THEN** the quorum threshold SHALL be `40000 * 0.66` = 26400
- **AND** a solution is "approved" when total approve weight > total reject
  weight AND total approve weight >= 26400

### Requirement: Real-Time Vote Tally Updates

The `VoteProgress` component SHALL update in real-time as new Kind 1018 events
arrive in the `EventStore`. The tally SHALL be recomputed reactively using
Svelte 5 `$derived` runes.

#### Scenario: New vote arrives via relay

- **WHEN** a new Kind 1018 vote event is received from a relay subscription
- **THEN** the event SHALL be added to the `EventStore`
- **AND** the `task-detail.svelte.ts` store SHALL reactively recompute the
  vote tally
- **AND** the `VoteProgress` component SHALL re-render with updated
  approve/reject weights and quorum percentage

#### Scenario: Consensus reached

- **WHEN** exactly one solution meets quorum using authorized voting power and
  complete scoped financial coverage
- **THEN** release SHALL be pledger-controlled, one source at a time
- **AND** the creator SHALL NOT gain control of another pledger's proofs
- **AND** unavailable claim authorization or ambiguous consensus SHALL block
  release starts

### Requirement: Vote Publishing and Optimistic Update

After event construction, the system SHALL sign via an active matching NIP-07 or NIP-46 signer,
publish to all connected relays, and optimistically update the local
`EventStore`.

#### Scenario: Successful vote submission

- **WHEN** a pledger casts a vote
- **THEN** the system SHALL: (1) construct the Kind 1018 event, (2) sign via
  NIP-07 or NIP-46, (3) add to `EventStore` optimistically, (4) publish to all relays
- **AND** the vote tally SHALL update immediately in the UI
- **AND** a success toast SHALL display: "Vote submitted!"
