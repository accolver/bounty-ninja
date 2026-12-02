## ADDED Requirements

### Requirement: Financial Authority Comes From The Shared Projection

Raw parsed pledges and payouts are display data. Funding totals, voting power,
consensus, release progress, completion, and payment-derived reputation SHALL
use the shared financial projection and current claim policy, not a sum of
declared amounts or event presence. Under proof-claim policy version 2, ordinary
public claims are unavailable/unverified and contribute zero trusted authority.
Historical records and recovery SHALL remain visible. Coverage readiness SHALL
mean only real wire EOSE from every selected relay for the active filter and
generation, never global truth or ownership. See `token-validation`.

### Requirement: TaskListStore — Class-Based Svelte 5 Rune Store

The module at `src/lib/stores/tasks.svelte.ts` SHALL export a singleton
`TaskListStore` class that bridges Applesauce `EventStore` RxJS Observables to
Svelte 5 runes. The file MUST use the `.svelte.ts` extension to enable rune
syntax.

The store MUST use `$state` for mutable reactive fields and MUST NOT use legacy
Svelte stores (`writable()`, `readable()`, `derived()`).

```typescript
class TaskListStore {
  #items: TaskSummary[]; // $state
  #loading: boolean; // $state
  #error: string | null; // $state

  get items(): TaskSummary[];
  get loading(): boolean;
  get error(): string | null;
  get popular(): TaskSummary[]; // sorted by totalPledged descending
}

export const taskList: TaskListStore;
```

#### Scenario: Store initializes with loading state

- **WHEN** the `TaskListStore` is first instantiated
- **THEN** `loading` MUST be `true`, `items` MUST be `[]`, and `error` MUST be
  `null`

#### Scenario: Store receives events from EventStore timeline

- **WHEN** the `EventStore.timeline()` Observable emits an array of Kind 37300
  events
- **THEN** `items` MUST be updated with `TaskSummary` objects parsed via
  `parseTaskSummary()`
- **AND** `loading` MUST transition to `false`

#### Scenario: Store handles subscription errors

- **WHEN** the `EventStore.timeline()` Observable emits an error
- **THEN** `error` MUST be set to the error message string
- **AND** `loading` MUST transition to `false`

#### Scenario: Popular tasks sorted by total pledged

- **WHEN** `popular` is accessed
- **THEN** it MUST return a copy of `items` sorted by `totalPledged` in
  descending order (highest first)

#### Scenario: Singleton export

- **WHEN** `taskList` is imported from multiple modules
- **THEN** the same instance MUST be returned (singleton pattern)

---

### Requirement: TaskDetailStore — Class-Based Svelte 5 Rune Store

The module at `src/lib/stores/task-detail.svelte.ts` SHALL export a class
`TaskDetailStore` that manages the full detail view for a single task,
including its pledges, solutions, votes, and payout. The file MUST use the
`.svelte.ts` extension.

The store MUST subscribe to multiple EventStore queries (one per related event
kind) and compose them into a `TaskDetail` object. The store MUST use `$state`
for all reactive fields.

```typescript
class TaskDetailStore {
  #task: TaskDetail | null; // $state
  #loading: boolean; // $state
  #error: string | null; // $state

  get task(): TaskDetail | null;
  get loading(): boolean;
  get error(): string | null;

  load(taskAddress: string, kind: number, pubkey: string, dTag: string): void;
  destroy(): void;
}
```

#### Scenario: Store loads task by address

- **WHEN** `load("37300:pubkey:task-1", 37300, "pubkey", "task-1")` is
  called
- **THEN** the store MUST initiate subscriptions for the task event, its
  pledges (Kind 7302), solutions (Kind 7301), votes (Kind 1018), and payouts
  (Kind 7304) filtered by the task address

#### Scenario: Store composes TaskDetail from related events

- **WHEN** events arrive for a task and its pledges, solutions, and votes
- **THEN** `task` MUST be a `TaskDetail` object with `pledges`, `solutions`,
  `votesBySolution`, and `payout` populated from the received events

#### Scenario: Status is derived, not stored

- **WHEN** the `TaskDetail` is composed
- **THEN** `status` MUST be computed by calling `deriveTaskStatus()` with the
  raw events — it MUST NOT be read from a tag on the task event

#### Scenario: Store cleans up on destroy

- **WHEN** `destroy()` is called
- **THEN** all relay subscriptions initiated by `load()` MUST be unsubscribed
- **AND** no further state updates MUST occur

#### Scenario: Loading a new task replaces the previous

- **WHEN** `load()` is called while a previous task is loaded
- **THEN** the previous subscriptions MUST be destroyed before new ones are
  created
- **AND** `loading` MUST reset to `true`

#### Scenario: VotesBySolution grouping

- **WHEN** votes arrive for multiple solutions of the same task
- **THEN** `votesBySolution` MUST be a `Map<string, Vote[]>` keyed by solution
  event ID

---

### Requirement: No Legacy Svelte Stores

All reactive store files in `src/lib/stores/` MUST use Svelte 5 runes (`$state`,
`$derived`, `$effect`) exclusively. The following patterns MUST NOT appear in
any store file:

- `import { writable } from 'svelte/store'`
- `import { readable } from 'svelte/store'`
- `import { derived } from 'svelte/store'`
- `$:` reactive declarations
- `$$props` or `$$restProps`

#### Scenario: No legacy imports in store files

- **WHEN** any `.svelte.ts` file in `src/lib/stores/` is inspected
- **THEN** it MUST NOT contain imports from `'svelte/store'`

#### Scenario: Rune syntax is used for reactivity

- **WHEN** a store class declares a reactive field
- **THEN** it MUST use `$state()` or `$derived()` rune syntax
