## ADDED Requirements

### Requirement: TaskForm Component

The system SHALL provide a `TaskForm.svelte` component at
`src/lib/components/task/TaskForm.svelte` for creating new tasks. The
form SHALL use Svelte 5 runes (`$state`, `$derived`) for all reactive state. The
form SHALL collect: title, markdown description, reward target (sats), category
tags, optional deadline, and optional mint URL preference. Bounty creation SHALL
NOT collect or publish an anti-spam submission fee; solutions are fee-free.

#### Scenario: Form field validation — title

- **WHEN** the user submits the form with an empty title
- **THEN** the form SHALL display a validation error: "Title is required"
- **AND** SHALL prevent submission

#### Scenario: Form field validation — reward amount

- **WHEN** the user enters a reward amount of 0 or a negative number
- **THEN** the form SHALL display a validation error: "Reward must be a positive
  number of sats"
- **AND** SHALL prevent submission

#### Scenario: Fee-free bounty creation

- **WHEN** the user creates a bounty
- **THEN** no submission fee or public bearer fee token SHALL be requested
- **AND** the event SHALL contain no `fee` tag

#### Scenario: Form field validation — deadline in the past

- **WHEN** the user sets a deadline that is in the past
- **THEN** the form SHALL display a validation error: "Deadline must be in the
  future"
- **AND** SHALL prevent submission

#### Scenario: Successful form submission

- **WHEN** all form fields are valid and the user clicks "Create Task"
- **THEN** the form SHALL construct a Kind 37300 event using the task
  blueprint from `src/lib/bounty/blueprints.ts`
- **AND** SHALL sign the event via the active matching NIP-07 or NIP-46 signer
- **AND** SHALL publish to all connected relays
- **AND** SHALL perform an optimistic local update to the `EventStore`
- **AND** SHALL display a success toast: "Task created!"
- **AND** SHALL navigate the user to the newly created task's detail page at
  `/task/<naddr>`

### Requirement: Kind 37300 Event Tag Structure

The TaskForm MUST construct a Kind 37300 Parameterized Replaceable Event
(NIP-33) with the following tag structure:

**Required tags:**

- `["d", "<unique-task-id>"]` — NIP-33 identifier, generated as a UUID or slug
- `["title", "<task title>"]` — human-readable title
- `["reward", "<amount>"]` — target reward amount in sats
- `["client", "bounty.ninja"]` — application identifier

**Optional tags (included when user provides values):**

- `["t", "<tag>"]` — repeatable category tags (e.g., `["t", "development"]`,
  `["t", "design"]`)
- `["expiration", "<unix-timestamp>"]` — NIP-40 deadline timestamp
- `["mint", "<cashu-mint-url>"]` — preferred Cashu mint URL

**Content field:** Markdown description of the task requirements.

#### Scenario: All required tags present

- **WHEN** a task event is constructed
- **THEN** the event MUST contain `d`, `title`, `reward`, and `client` tags
- **AND** the `d` tag value SHALL be unique per creator pubkey

#### Scenario: Optional tags included conditionally

- **WHEN** the user provides category tags, a deadline, or a mint URL
- **THEN** the corresponding optional tags SHALL be included in the event
- **AND** when the user omits optional fields, those tags SHALL NOT be present
  in the event

#### Scenario: Multiple category tags

- **WHEN** the user enters multiple category tags (e.g., "development",
  "lightning", "hardware")
- **THEN** each tag SHALL produce a separate `["t", "<tag>"]` entry in the event
  tags array

### Requirement: Create Task Page Route

The system SHALL provide a create task page at
`src/routes/task/new/+page.svelte` that renders the `TaskForm` component.
This page SHALL require an active matching NIP-07 or NIP-46 signer; a remembered
public identity alone is not authentication.

#### Scenario: Authenticated user visits /task/new

- **WHEN** an authenticated user navigates to `/task/new`
- **THEN** the page SHALL render the `TaskForm` component

#### Scenario: Unauthenticated user visits /task/new

- **WHEN** an unauthenticated user navigates to `/task/new`
- **THEN** the page SHALL display a prompt: "Sign in with a Nostr extension to
  create a task"
- **AND** SHALL render the `LoginButton` component

### Requirement: Task d-Tag Generation

The system SHALL generate a unique `d` tag value for each new task. The `d`
tag combined with the creator's pubkey forms the NIP-33 address
(`<kind>:<pubkey>:<d-tag>`). The `d` tag MUST be unique within the creator's
pubkey namespace.

#### Scenario: Unique d-tag generation

- **WHEN** a new task is created
- **THEN** the system SHALL generate a `d` tag value using a combination of a
  URL-safe slug derived from the title and a random suffix (e.g.,
  `lightning-vending-machine-a1b2c3`)
- **AND** the resulting NIP-33 address `37300:<pubkey>:<d-tag>` SHALL be
  globally unique

### Requirement: Post-Creation Navigation

After successful task creation, the system SHALL encode the new task's
NIP-33 address as an `naddr` (NIP-19) and navigate the user to
`/task/<naddr>`.

#### Scenario: Navigation after creation

- **WHEN** a task is successfully published
- **THEN** the system SHALL encode the task address using
  `nip19.naddrEncode()` from `nostr-tools`
- **AND** SHALL navigate to `/task/<naddr>` using SvelteKit's `goto()`
