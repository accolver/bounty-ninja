## Requirements

### Requirement: Event Kind Constants

`src/lib/bounty/kinds.ts` SHALL export these current protocol constants:

```typescript
export const BOUNTY_KIND = 37300;
export const SOLUTION_KIND = 7301;
export const PLEDGE_KIND = 7302;
export const VOTE_KIND = 1018;
export const PAYOUT_KIND = 7304;
export const RETRACTION_KIND = 7305;
export const REPUTATION_KIND = 7306;
```

#### Scenario: Constants are used as filter kinds

- **WHEN** a Nostr filter uses `kinds: [PLEDGE_KIND, PAYOUT_KIND]`
- **THEN** it SHALL query kinds 7302 and 7304

### Requirement: Bounty Type Definitions

`src/lib/bounty/types.ts` SHALL define the parsed bounty-domain models. Raw
`event` fields SHALL use `NostrEvent` from `nostr-tools`. The exported
`BountyStatus` union SHALL include `draft`, `open`, `in_review`,
`consensus_reached`, `releasing`, `completed`, `expired`, and `cancelled`.

- `Bounty` represents Kind 37300, including title, description, reward, tags,
  deadline, mint, status, totals, and its raw event.
- `BountySummary` is the list projection without the raw event or description.
- `Pledge` represents Kind 7302, including `bountyAddress`, `amount`,
  `cashuToken`, `mintUrl`, and nullable declared `paymentPubkey`.
- `Solution` represents Kind 7301, including `bountyAddress`, description,
  optional deliverable URL, and nullable declared `paymentPubkey`.
- `Vote` represents Kind 1018, including `bountyAddress`, `solutionId`, choice,
  and derived pledge amount/weight.
- `Payout` represents Kind 7304, including `bountyAddress`, `solutionId`,
  `solverPubkey`, amount, token, and nullable `paymentPubkey`, `sourcePledgeId`,
  and `mintUrl`. Missing legacy binding fields SHALL NOT imply trusted settlement.
- `BountyDetail` extends `Bounty` with `pledges`, `solutions`,
  `votesBySolution`, `payouts`, and `creatorProfile`.
- `Retraction` and `ReputationEvent` represent kinds 7305 and 7306. Their
  `taskAddress` field is a retained internal name for the bounty address.

The retained `submissionFee`, `antiSpamTokens`, and `antiSpamAmount` fields are
legacy parsing compatibility, not a production fee requirement. New bounty and
solution blueprints SHALL NOT publish fees or public bearer fee tokens; solutions
are fee-free.

#### Scenario: Legacy public payment claim

- **WHEN** a legacy pledge or payout parses successfully
- **THEN** parsed fields SHALL remain display data, not proof ownership
- **AND** missing authorization SHALL yield zero trusted financial authority

### Requirement: Tag Parsing Helpers

`src/lib/bounty/helpers.ts` SHALL export `parseBountySummary`,
`parseBountyDetail`, `parsePledge`, `parseSolution`, `parseVote`, `parsePayout`,
`parseRetraction`, and `parseReputationEvent`. Structural parsing SHALL remain
separate from signature admission and financial projection. Parsers SHALL return
`null` for rejected structure rather than treating malformed required fields as
financially valid defaults.

Current tag meanings:

- `d`: addressable bounty identifier.
- `title`: display title, with helper fallback to `subject`, first content line,
  or `Untitled Bounty`; fallback does not bypass ingestion validation.
- `reward`: target amount in sats. The blueprint emits `["reward", "<amount>"]`.
- `a`: bounty address `37300:<pubkey>:<d-tag>`; an optional relay hint is metadata.
- `e`: solution reference for votes; payout references use `solution` and `source`
  markers to distinguish the winner from the exact source pledge.
- `t`: repeatable topic tags.
- `expiration`: optional bounty deadline, not a Cashu unlock timer.
- `mint`: declared mint URL.
- `amount`: declared sats for pledges/payouts, not trusted funding by itself.
- `cashu`: serialized public token for pledges/payouts.
- `payment`: `["payment", "cashu", "<compressed-key>"]`; preserves full key parity,
  and is a declaration, not an ownership attestation.
- `vote`: `approve` or `reject`.
- `r`: optional solution deliverable URL, subject to safe URL handling.
- `p`: referenced Nostr pubkey.
- `client`: the application identifier from `config.nostr.clientTag` / `CLIENT_TAG`.

#### Scenario: Event ID and bounty address are distinct

- **WHEN** `parseBountySummary` processes a Kind 37300 event
- **THEN** the summary's `id` SHALL be the event ID
- **AND** related events SHALL reference `37300:<pubkey>:<d-tag>` via `a`, not
  interchange it with that event ID

#### Scenario: Parse pledge references

- **WHEN** `parsePledge` receives a structurally valid Kind 7302 event
- **THEN** `bountyAddress` SHALL come from its `a` tag and `paymentPubkey` from
  its payment declaration (or `null` for a legacy missing declaration)
- **AND** parsing SHALL NOT authenticate control of that payment key

### Requirement: Separate Trusted Financial Projection

`FinancialProjection` SHALL carry validated funding, voting power, consensus,
release progress, payout validation, and lifecycle state separately from raw
parsed claims. Under proof-claim policy version 2,
`PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`: ordinary public claims are
unavailable/unverified with zero trusted funding, voting, consensus, settlement,
completion, or payment-derived reputation authority. See `token-validation`.

Coverage fields such as `globalProofSetComplete` SHALL mean only the selected
relay/filter scope completed with current-generation real wire EOSE. They SHALL
NOT mean global Nostr truth or authenticate a proof owner. Legacy cached validity
SHALL NOT bypass the current claim policy; recovery material SHALL be preserved.
