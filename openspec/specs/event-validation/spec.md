## ADDED Requirements

### Requirement: Nostr Event Signature Verification

All Nostr events retrieved from relays or loaded from the IndexedDB cache MUST
have their signatures verified before being rendered in any UI component.
Signature verification SHALL use `verifyEvent()` from `nostr-tools`. Events that
fail signature verification MUST be silently discarded and SHALL NOT be inserted
into the Applesauce `EventStore`.

#### Scenario: Valid event passes verification

- **WHEN** a Nostr event is received from a relay WebSocket subscription
- **THEN** `verifyEvent(event)` from `nostr-tools` SHALL be called
- **AND** a valid signature SHALL be necessary but insufficient for admission:
  structural, tag, and resource-budget checks SHALL also pass before insertion
  into `EventStore` or persistence to IndexedDB

#### Scenario: Event with invalid signature is rejected

- **WHEN** a Nostr event is received whose `sig` field does not match the `id`
  and `pubkey`
- **THEN** `verifyEvent(event)` SHALL return `false`
- **AND** the event SHALL NOT be added to the `EventStore`
- **AND** the event SHALL NOT be persisted to IndexedDB
- **AND** a warning SHALL be logged to the console:
  `"Rejected event with invalid signature: <event.id>"`

#### Scenario: Event loaded from IndexedDB cache is re-verified

- **WHEN** events are loaded from the `nostr-idb` IndexedDB cache on application
  startup
- **THEN** each event SHALL be verified with `verifyEvent()` before being added
  to the `EventStore`
- **AND** any cached events that fail verification SHALL be deleted from
  IndexedDB

### Requirement: Required Tag Validation for Task Events

Kind 37300 task events MUST be validated for required tags before being parsed
and displayed. A task event MUST contain at minimum: a `d` tag, a `title` tag
(or `subject` tag), and a `reward` tag with a valid numeric amount. Events
missing any required tag SHALL be skipped and not displayed.

#### Scenario: Task event missing required d tag

- **WHEN** a Kind 37300 event is received that has no `d` tag
- **THEN** the event SHALL NOT be parsed into a `Task` object
- **AND** a warning SHALL be logged:
  `"Skipping task event missing 'd' tag: <event.id>"`

#### Scenario: Task event with invalid reward amount

- **WHEN** a Kind 37300 event has a `reward` tag whose value is not a positive
  integer (e.g., `"abc"`, `"-100"`, `"0"`)
- **THEN** the event SHALL NOT be parsed into a `Task` object
- **AND** a warning SHALL be logged:
  `"Skipping task event with invalid reward: <event.id>"`

#### Scenario: Valid task event with all required tags

- **WHEN** a Kind 37300 event has valid `d`, `title`, and `reward` tags and
  passes signature verification
- **THEN** it SHALL be parsed into a `Task` object and displayed in the UI

### Requirement: Required Tag Validation for Pledge Events

Kind 7302 pledge events MUST contain: an `a` tag referencing a valid task
address (format `37300:<pubkey>:<d-tag>`), an `amount` tag with a positive
integer, a `cashu` tag with a non-empty value, and a `mint` tag with a valid
URL.

#### Scenario: Pledge event missing task reference

- **WHEN** a Kind 7302 event has no `a` tag or an `a` tag that does not match
  the format `37300:<hex-pubkey>:<d-tag>`
- **THEN** the event SHALL NOT be parsed into a `Pledge` object
- **AND** it SHALL NOT appear in any pledge list

#### Scenario: Pledge event with empty cashu tag

- **WHEN** a Kind 7302 event has a `cashu` tag with an empty string value
- **THEN** the event SHALL NOT be parsed into a `Pledge` object

### Requirement: Required Tag Validation for Solution Events

Kind 7301 solution events MUST contain: an `a` tag referencing a valid task
address and non-empty `content` field.

#### Scenario: Solution event with empty content

- **WHEN** a Kind 7301 event has an empty `content` field
- **THEN** the event SHALL NOT be displayed in the solution list

### Requirement: Required Tag Validation for Vote Events

Kind 1018 vote events MUST contain: an `a` tag referencing a valid task
address, an `e` tag referencing a solution event ID, and a `vote` tag with value
`"approve"` or `"reject"`.

#### Scenario: Vote event with invalid vote value

- **WHEN** a Kind 1018 event has a `vote` tag with a value other than
  `"approve"` or `"reject"`
- **THEN** the vote SHALL be ignored and not counted in the tally

#### Scenario: Vote from non-pledger is ignored

- **WHEN** a Kind 1018 vote event is received from a pubkey with no authorized,
  validated Kind 7302 funding for the referenced task
- **THEN** the vote SHALL have zero weight in the tally
- **AND** it SHALL NOT be displayed in the vote count

### Requirement: Payout Event Authorization

Kind 7304 payouts SHALL reference the bounty via `a`, exactly one winning
solution via an `e` tag marked `solution`, and exactly one source pledge via an
`e` tag marked `source`. The author SHALL match the source pledger, not gain
authority merely by being the bounty creator. Mint, amount, solver identity,
payment key, output proofs, and authenticated source binding SHALL also match.
Nostr signatures and well-formed tags alone SHALL NOT establish financial
authority. See `payout-orchestration` and `token-validation`.

#### Scenario: Payout author differs from source pledger

- **WHEN** a Kind 7304 event is received whose `pubkey` does not match the
  source pledge author's pubkey
- **THEN** the payout SHALL confer no settlement or reputation authority
- **AND** it SHALL NOT affect the task's status

#### Scenario: Public payout lacks claim authorization

- **WHEN** an ordinary public Kind 7304 event passes structural, issuance, and
  lock-policy checks but has no supported claim authorization
- **THEN** it SHALL remain unavailable/unverified under claim policy version 2
- **AND** it SHALL NOT advance release, completion, or payment-derived reputation

### Requirement: Parsing Is Not Proof Ownership

Ordinary public Kind 7302 and 7304 claims SHALL have zero trusted financial
authority while `PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`. Payment tags
declare public keys; they do not authenticate the claimant's control of them.
Missing or malformed payment keys SHALL fail closed for financial use. Cached
events SHALL be re-evaluated under the current claim policy, with no legacy
grandfathering. Fee-free Kind 7301 solutions SHALL NOT require a Cashu fee token.
