## ADDED Requirements

### Requirement: EventFactory Initialization

The system SHALL initialize an Applesauce `EventFactory` instance configured
with the active NIP-07 or NIP-46 signer from `$lib/nostr/signer.svelte.ts`.
Blueprints construct unsigned templates; `EventFactory` mediates signing. The
factory SHALL be created lazily on first write operation, not at app startup.

#### Scenario: Factory creation with authenticated user

- **WHEN** a user has an active matching NIP-07 or NIP-46 signer and initiates a write
  operation
- **THEN** an `EventFactory` instance SHALL be created with the active signer
  from `applesauce-signers`
- **AND** the factory SHALL be reused for all subsequent write operations in the
  session

#### Scenario: Factory creation without authentication

- **WHEN** a write operation is attempted without an active matching signer
- **THEN** the system SHALL reject the operation and require authentication
- **AND** no `EventFactory` SHALL be instantiated

### Requirement: Event Blueprint Registration

The system SHALL define event template blueprints in
`src/lib/bounty/blueprints.ts` for Kind 37300 (bounty), Kind 7302 (pledge),
Kind 7301 (solution), Kind 1018 (vote), Kind 7304 (payout), Kind 7305 (retraction),
and Kind 7306 (reputation). Each blueprint MUST produce an unsigned Nostr event
with the correct `kind`, `tags`, and `content` fields. Constructing a template
SHALL NOT bypass the claim-authorization gate for financial publication.

#### Scenario: Task blueprint produces correct event structure

- **WHEN** the task blueprint is invoked with title, description, reward,
  tags, deadline, and mint URL
- **THEN** the resulting unsigned event SHALL have `kind: 37300`
- **AND** SHALL include tags: `["d", "<unique-id>"]`, `["title", "<title>"]`,
  `["reward", "<amount>"]`, `["client", "bounty.ninja"]`
- **AND** SHALL include optional tags when provided: `["t", "<tag>"]`
  (repeatable), `["expiration", "<unix-timestamp>"]`, `["mint", "<url>"]`
- **AND** SHALL NOT publish a submission `fee` tag or public bearer solution fee
- **AND** the `content` field SHALL contain the markdown description

#### Scenario: Blueprint for each event kind

- **WHEN** any blueprint is invoked
- **THEN** the resulting event MUST include the `["client", "bounty.ninja"]` tag as
  specified in PRD Section 6

### Requirement: External Nostr Signing Flow

The system SHALL sign events via an active NIP-07 browser extension or NIP-46
bunker through `applesauce-signers`. It SHALL NOT accept nsec or identity/payment
private-key input. A remembered public identity is display/reconnect state only;
writes require a ready matching signer. Bunker connection credentials SHALL
remain session-only. Returned events SHALL have their signature and author
verified before local ingestion and publication.

#### Scenario: Successful signing

- **WHEN** an unsigned event is passed to the active signer
- **THEN** the extension or bunker SHALL be invoked to sign the event
- **AND** the signed event SHALL include a valid `sig` field and computed `id`

#### Scenario: User rejects signing

- **WHEN** the user rejects the NIP-07 signing prompt
- **THEN** the system SHALL catch the rejection error
- **AND** SHALL display a toast notification: "Signing cancelled"
- **AND** SHALL NOT publish any event or perform optimistic updates

#### Scenario: Signer timeout

- **WHEN** the NIP-07 signer does not respond within 30 seconds
- **THEN** the system SHALL abort the signing attempt
- **AND** SHALL display a toast notification: "Signer timed out. Please try
  again."

### Requirement: Multi-Relay Broadcasting

The system SHALL publish signed events to all connected relays simultaneously
via the Applesauce `RelayPool` from `$lib/nostr/relay-pool.ts`. A publish
operation SHALL be considered successful if at least one relay confirms receipt
(OK message). See PRD Section 11.2.

#### Scenario: Successful multi-relay publish

- **WHEN** a signed event is published to the relay pool
- **THEN** the event SHALL be sent to every relay in `pool.relays`
- **AND** the operation SHALL resolve as successful when at least one relay
  returns an OK confirmation

#### Scenario: All relays reject the event

- **WHEN** every connected relay rejects or fails to acknowledge the event
- **THEN** the system SHALL display a toast notification with the error: "Failed
  to publish event. Check relay connectivity."
- **AND** the validated local event SHALL remain available for retry; relay
  rejection SHALL NOT be reported as publication success

#### Scenario: Partial relay failure

- **WHEN** some relays accept and some reject the event
- **THEN** the publish SHALL be considered successful
- **AND** failures SHALL be logged to the console for debugging

### Requirement: Optimistic Local Updates

The system SHALL insert signed events into the Applesauce `EventStore`
immediately after signing and before relay confirmation. This ensures the UI
updates instantly without waiting for relay round-trips. See PRD Section 7.4.

#### Scenario: Optimistic insert on publish

- **WHEN** an event is successfully signed
- **THEN** the event SHALL pass local ingestion validation before insertion into
  `EventStore`
- **AND** the Svelte 5 rune-based stores (`tasks.svelte.ts`,
  `task-detail.svelte.ts`) SHALL reactively update
- **AND** the UI SHALL reflect the new event within the same render cycle

#### Scenario: Retain exact event on total publish failure

- **WHEN** all relays reject the published event
- **THEN** the validated local event SHALL be retained and failure reported
- **AND** a recoverable payment journal SHALL retain the exact signed event for
  retry rather than generating another token or event
- **AND** neither local insertion nor relay acceptance SHALL establish proof-claim
  authorization or trusted financial value
