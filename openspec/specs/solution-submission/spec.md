## ADDED Requirements

### Requirement: SolutionForm Component

The system SHALL provide a `SolutionForm.svelte` component at
`src/lib/components/solution/SolutionForm.svelte` for submitting solutions to
bounties. The form SHALL collect: markdown description (proof of work), optional
safe deliverable URL, and the solver's compressed Minibits public payment key.
It SHALL NOT accept private keys. The form SHALL use Svelte 5
runes for all reactive state.

#### Scenario: SolutionForm visibility based on task status

- **WHEN** the task status is `open` or `in_review` and the user is
  authenticated
- **THEN** the SolutionForm SHALL be visible on the task detail page

#### Scenario: SolutionForm hidden for non-interactive states

- **WHEN** the task status is `draft`, `completed`, `expired`, or `cancelled`
- **THEN** the SolutionForm SHALL NOT be rendered

#### Scenario: SolutionForm hidden for unauthenticated users

- **WHEN** the user has no active matching NIP-07 or NIP-46 signer
- **THEN** the SolutionForm SHALL NOT be rendered
- **AND** a message SHALL display: "Sign in with a Nostr extension to submit a
  solution"

### Requirement: Fee-Free Solution Submission

Solutions SHALL be fee-free. The form and blueprint SHALL NOT create, require,
or publish public bearer anti-spam tokens. A historical bounty `fee` tag SHALL
NOT require a payment. Fee-free Nostr solution submission SHALL remain available
when payment writes or proof-claim authorization are unavailable, subject to
normal authentication, lifecycle, connectivity, and rate-limit checks.

#### Scenario: Submission while payments are unavailable

- **WHEN** an authenticated solver submits a valid solution to an eligible bounty
- **THEN** no mint mutation or Cashu fee SHALL be required
- **AND** the event SHALL contain no bearer fee token
- **AND** the payment-key declaration SHALL NOT be treated as proof ownership or
  a promise that funding/release is available

### Requirement: Kind 7301 Solution Event Construction

The system SHALL construct a Kind 7301 event using
`src/lib/bounty/blueprints.ts` with the following tag structure:

**Required tags:**

- `["a", "37300:<task-creator-pubkey>:<d-tag>", "<relay-hint>"]` — task
  reference
- `["p", "<task-creator-pubkey>"]` — for notifications to the task creator
- `["payment", "cashu", "<compressed-key>"]` — solver's declared payment key
- `["client", "bounty.ninja"]` — application identifier

**Optional tags:**

- `["r", "<url>"]` — deliverable URL (e.g., PR link, file link)

**Content field:** Markdown description of the solution with proof of work.

#### Scenario: Complete solution event with all required tags

- **WHEN** a solution event is constructed
- **THEN** the event MUST contain `a`, `p`, `payment`, and `client` tags
- **AND** the `a` tag SHALL reference the task's NIP-33 address
- **AND** the `p` tag SHALL contain the task creator's pubkey

#### Scenario: Solution with deliverable URL

- **WHEN** the solver provides a deliverable URL (e.g., a GitHub PR link)
- **THEN** the event SHALL include an `["r", "<url>"]` tag

#### Scenario: Solution without deliverable URL

- **WHEN** the solver does not provide a deliverable URL
- **THEN** the `r` tag SHALL NOT be present in the event

### Requirement: Solution Form Field Validation

The SolutionForm SHALL validate all inputs before allowing submission.

#### Scenario: Empty description

- **WHEN** the user submits a solution with an empty description
- **THEN** the form SHALL display a validation error: "Solution description is
  required"
- **AND** SHALL prevent submission

#### Scenario: Invalid deliverable URL

- **WHEN** the user enters a deliverable URL that is not a valid URL
- **THEN** the form SHALL display a validation error: "Please enter a valid URL"
- **AND** SHALL prevent submission

### Requirement: Solution Publishing and Optimistic Update

After event construction, the system SHALL sign the event via the active matching
NIP-07 or NIP-46 signer, publish to configured relays, and optimistically update the
local `EventStore`.

#### Scenario: Successful solution submission end-to-end

- **WHEN** the user submits a valid fee-free solution
- **THEN** the system SHALL construct the Kind 7301 event, sign via NIP-07 or
  NIP-46, validate and add it to `EventStore`, and publish to configured relays
- **AND** the solution SHALL appear in the `SolutionList` component immediately
- **AND** the task's `solutionCount` SHALL increment
- **AND** success SHALL be reported only after at least one relay accepts

#### Scenario: Task status transition on first solution

- **WHEN** a task in `open` status receives its first solution
- **THEN** the task's derived status SHALL transition to `in_review`
- **AND** the `TaskStatusBadge` SHALL update accordingly
