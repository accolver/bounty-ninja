# Security scan validation and remediation plan

Date: 2026-10-08  
Reviewed revision: `b07966df6f4369346ae4bd0b308f1e1c0390ae90`  
Original scope: validate the supplied report against application code and installed
dependencies, then plan fixes. Sections 1–4 preserve that original assessment.

**Implementation follow-up:** the findings and line references below record the
original reviewed revision. The remediation is now implemented in the working
tree; see section 5 for outcomes, verification, and the remaining wallet capability
limitation.

## Executive assessment

The report is primarily a threat model with hypothetical attack paths, rather
than a set of demonstrated vulnerabilities. Several central claims describe an
older implementation. The reported unsanitized Markdown and missing signature
gate are **not present in the reviewed source**.

The review identified six actionable findings: two high-priority financial-state
integrity/availability issues and four medium-severity issues. No critical XSS,
identity-signature forgery, or unauthorized Cashu spend was demonstrated.

Payment writes default disabled, and the supported UI uses manual Minibits
handoffs. The findings can still affect read-only integrity, privacy, and
availability. Fixing them does not by itself satisfy the existing production
payment-enablement requirements in `LAUNCH_CHECKLIST.md`.

## 1. Validation of the supplied report

| Report claim | Current verdict | Evidence / qualification |
| --- | --- | --- |
| Milkdown renders untrusted Markdown without DOMPurify | **Obsolete** | `src/lib/components/shared/MarkdownViewer.svelte:7-13` runs `marked.parse` through `sanitizeHtml` before the only `{@html}` sink found under `src`. The editor is now a textarea. `src/lib/utils/sanitize.ts:75-113` strips dangerous markup and hardens URLs. Component and sanitizer tests passed. |
| Some ingestion paths may admit unsigned events through `mapEventsToStore` | **Not reproduced; current gates exist** | `src/lib/nostr/event-ingestion.ts:14-37` validates resources, tags, and signatures. Relay, search, profile, cache, and local publication paths use it. `src/lib/nostr/event-store.ts:5` also configures a signature verifier. No application `mapEventsToStore` call remains. Malformed-object handling and completeness have different defects: F1/F5. |
| Inbound deliverable URLs are not validated | **Obsolete** | `src/lib/nostr/tag-validator.ts:204-207` validates incoming `r` tags. `src/lib/components/solution/DeliverableLink.svelte:4-21` also applies `safeEventUrl`. That helper permits only absolute HTTPS URLs without credentials. |
| Profile image URLs can inject arbitrary schemes | **Mitigated** | `src/lib/components/auth/ProfileAvatar.svelte:49,82-96` uses `safeEventUrl`, defaults remote images off, and uses `no-referrer` for enabled images. Ordinary HTTPS phishing/tracking remains possible; HTTPS is not a reputation guarantee. |
| Invalid Cashu tokens can inflate funding or meet fee requirements | **Partly applicable, but report misses current architecture** | Funding/consensus use `financial-verifier.ts`, `pledge-verification.ts`, and `financial-state.ts`, with issuance, exact amount/mint, lock-policy, spend-state, freshness, and replay checks. The badge uses a weaker separate validator (F3). The replay policy introduces F2. Production solutions are fee-free; the old fee helper is not called by the current form. |
| Payout authorization is only an optional parser check | **Incomplete description** | `src/lib/bounty/payout-validation.ts:20-119` additionally binds each accepted payout to its source owner, amount, mint, unique winning solution, payment key, spent source, authenticated output, and replay ownership. Retractions also have domain authorization. These client-side checks are the correct place for authorization in this architecture. |
| Nsec login and payout/reclaim forms handle pasted private keys | **Obsolete** | `src/lib/nostr/account.svelte.ts:26` supports NIP-07 and bunker only. `PayoutTrigger.svelte` uses manual wallet tokens and public payment keys. `escrow.ts` retains lower-level wallet-capability helpers; those are not evidence of private-key inputs in the supported UI. |
| Local storage stores bunker connection information | **Not true of current account persistence** | `account.svelte.ts:75-97,158-162` persists a remembered public key and keeps bunker connection setup in memory. A remembered key does not establish authentication (`:61-65`). Payment recovery material is separately stored in the payment journal; public-key-only account persistence does not mean the entire browser contains no sensitive data. |
| NIP-46 connection hijacking | **Unsubstantiated hypothesis** | No exploit is supplied or established here. Current publication checks active signer identity and verifies returned event signatures (`signer.svelte.ts:151-181`). This is not an exhaustive audit of the remote-signer protocol or lifecycle. |
| Relay spam can exhaust memory/CPU | **Confirmed residual issue: F6** | Per-event limits and IndexedDB eviction exist, but do not bound total EventStore residency, network verification work, or global financial-history loading. |
| Malicious mints can lie or refuse withdrawals | **Valid trust assumption** | DLEQ verification authenticates issuance relative to a mint's keys; it cannot establish mint solvency or honest spend-state responses. App-side network consent is also bypassed by one UI path (F4). |
| Cache loading validates events; service worker avoids financial-response caching | **Substantially correct** | `cache.ts:128-143` validates cached events and deletes rejected records, subject to F5's thrown-exception gap. `service-worker.ts:18-23,53-74` precaches the shell/assets and does not write runtime mint responses into the cache. |
| Client-side rate limiting is not a security boundary | **Correct** | Attackers can publish through other Nostr clients. Rate limiting must not be treated as spam prevention or authorization. |
| Price-feed manipulation, local settings tampering, server-side injection | **Threat-model observations, not demonstrated new vulnerabilities** | Price data is display-only; local compromise is already inside the browser trust boundary. There is no application backend to support the reported server-side attack classes. |

Other factual corrections:

- Current related event kinds are `7301`, `7302`, `7304`, `7305`, `7306`, not
  `73001`, `73002`, `73004`, `73005`, `73006` (`src/lib/bounty/kinds.ts`).
- Installed application dependencies include `marked`, DOMPurify 3.4.11,
  Applesauce Relay 5.1.0, and Cashu TS 3.4.1. Milkdown is no longer in
  `package.json`.
- Source behavior takes precedence over stale comments and older specs. There
  are still contradictory fee and kind references in some OpenSpec documents.

## 2. Confirmed findings

### F1 — Synthetic EOSE is mistaken for financial-data completeness

**Severity: High — financial-state integrity. Priority: P1.**

Evidence:

- `src/lib/nostr/loaders/related-events-loader.ts:24-38` marks a relay complete
  whenever its subscription emits the string `EOSE`.
- Installed `node_modules/applesauce-relay/dist/relay.js:128-129,483-488` defaults
  to a 10-second initial-response timeout which emits **the same `EOSE` value**
  when the relay has sent no response. This is not a wire EOSE.
- `src/lib/stores/bounty-detail.svelte.ts:245-258` and
  `src/lib/stores/bounties.svelte.ts:114-118,136-143` promote those callbacks to
  financial completeness. The loader's completion callback has no invalidation
  channel for subsequent disconnection or loss of coverage.

A slow/silent relay can therefore make partially cached or partially received
history appear complete. Missing retractions, votes, or conflicting proof claims
can affect the projected winner or financial controls. This is not signature
forgery or an automatic Cashu release.

**Reproduction:** instantiate the installed `Relay`, substitute an inert Subject
transport and `NEVER` watchtower, subscribe to financial kinds, and advance fake
timers by 10,001 ms. The subscriber receives `EOSE` without any incoming message.
The current application loader cannot distinguish this value from wire EOSE.

Even genuine EOSE means that a relay has finished its stored response. It does
not cryptographically prove that the relay disclosed every event, or that all
financial events in the Nostr network have been found.

### F2 — An unauthenticated proof claim can invalidate legitimate funding

**Severity: High — financial-state denial/manipulation. Priority: P1.**

Evidence:

- `src/lib/cashu/financial-verifier.ts:84-98` builds the global proof-owner map
  from decoded claims, without requiring claim authorization or valid pledge /
  payout verification. A second occurrence sets ownership to `null` for everyone.
- `src/lib/cashu/financial-verifier.ts:60-65,152-158` also treats every decoded
  same-bounty duplicate as grounds for rejection before validating the claim.
- `src/lib/bounty/financial-state.ts:78-85` excludes the original pledge when its
  proof owner is no longer its event ID. Payouts similarly depend on this map in
  `src/lib/bounty/payout-validation.ts:87-94`.

Pledge tokens are public. An attacker can copy a victim's token into a separately
signed pledge, including one without a payment tag or associated with another
bounty. Once loaded, that claim poisons ownership of the original proof. The
attacker does not need the victim's Nostr or Cashu key. Selectively removing
funding/voting weight can alter consensus, and copying payout outputs can erase
apparent completion. This does not let the attacker spend the locked proofs.

**Reproduction:** two independently signed, ingestion-accepted pledge events with
the same synthetic token produce `[null]` in the owner map; the original alone
produces `[original.id]`. Real token decoding and proof-identity derivation were
used, with no mint traffic. Downstream exclusion follows directly from the
projection check above.

This is also a **protocol-policy defect**, not merely a coding mismatch:
`openspec/specs/token-validation/spec.md:34-38` explicitly excludes every claimant
of a replayed proof. Filtering obviously invalid claims is useful but not a
complete solution: an attacker can also copy the public payment key and otherwise
valid fields. Nostr signatures authenticate the publisher, not control of the
declared Cashu key. Neither attacker-controlled timestamps nor local first-seen
ordering safely establish ownership.

### F3 — Pledge rows can label invalid tokens “Verified”

**Severity: Medium — misleading payment assurance. Priority: P1.**

Evidence:

- `src/lib/components/bounty/BountyDetailView.svelte:252-259` passes all parsed
  pledges to the list, including financially invalid ones.
- `src/lib/components/pledge/PledgeItem.svelte:35-55` requests a separate token
  check and labels its positive result “Verified”.
- `src/lib/cashu/token-validator.svelte.ts:211-288` lacks the canonical verifier's
  DLEQ, exact declared amount, unit, permanent P2PK, and ownership checks.
- Its state response check uses `states.every(...)`; an empty array passes.
- `:45-51,147-158,180-187` caches by a 32-bit token hash, omitting the expected
  mint and all pledge context. TTL expiry changes the read result to pending but
  does not itself schedule a fresh verification in the component.

**Reproductions:** an unlocked token without DLEQ is marked verified when a mocked
mint reports `UNSPENT`; an empty state response also marks it verified; reusing the
same token with a different expected mint preserves the cached verified result.

The canonical funding/consensus code does **not** consume this badge cache, so
these reproductions alone do not show inflated voting weight or payouts.

### F4 — Pledge-row verification bypasses mint-contact consent

**Severity: Medium — privacy and attacker-directed browser requests. Priority: P1.**

Evidence:

- `bounty-detail.svelte.ts:289-295` deliberately requires consent before
  verification contacts a nonconfigured public mint.
- Every displayed `PledgeItem` independently calls `tokenValidator.verify`.
  `token-validator.svelte.ts:278-288` passes the event mint to `getWallet`.
- `src/lib/cashu/mint.ts:113-145` does not enforce consent or the public-network
  URL policy itself.
- The event tag URL check accepts HTTPS private-network hosts; it is a link
  safety check, not the stricter policy in `network-policy.ts`.

An attacker can publish a decodable token and matching mint tag pointing at their
HTTPS endpoint. Viewing the pledge causes wallet initialization/check requests
without the consent required by the main store. A private-network HTTPS address
also reaches the wallet-provider boundary. Actual private-network access depends
on the browser's network restrictions, TLS, and CORS; this is not backend SSRF.

**Reproduction:** a token for `https://127.0.0.1` reaches a mocked `getWallet`
without consent. No request to a real private-network service was made.

### F5 — Malformed events throw across the ingestion boundary

**Severity: Medium — stream/cache availability. Priority: P2.**

Evidence:

- `src/lib/nostr/event-ingestion.ts:14-32` accepts a TypeScript `NostrEvent` but
  does not validate the runtime object shape or contain exceptions.
- `src/lib/nostr/tag-validator.ts:429-441` accesses `content.length`,
  `tags.length`, and nested tag values before structural validation.
- The installed relay's `req` maps EVENT message payloads directly to subscribers
  (`relay.js:445-479`); a type annotation does not constrain network JSON.
- `onlyValidEvents` also runs cryptographic validation before the shared
  resource gate in many pipelines, and has no exception containment.

**Reproductions:** `{kind: 37300, content: null, tags: []}` makes `ingestEvent`
throw. Passing it through `ingestEventsFrom` errors the RxJS stream, preventing
later events from being processed. A malformed cache record can likewise abort
the restore loop before later records load. Callback-based loaders can surface
uncaught asynchronous errors instead of clean rejection.

No acceptance of an invalid signature was demonstrated. The defect is failure to
reject malformed input without disrupting processing.

### F6 — Work and retained state remain unbounded under relay spam

**Severity: Medium — availability. Priority: P2.**

Evidence:

- `related-events-loader.ts:62-89` opens live, unbounded related/global-history
  subscriptions. A relay-side `limit`, where used elsewhere, is not a client
  security budget.
- `event-store.ts:5` has no application residency budget. Normal cache eviction
  deletes IndexedDB entries, not EventStore entries (`cache-eviction.ts:113-161`).
- `bounty-detail.svelte.ts:167-209,263-296` rebuilds against global proof claims
  on updates. Version checks suppress stale results but do not cancel all work.
- `financial-verifier.ts:153-185,236-281` uses unbounded `Promise.all` fan-out.
  `mint.ts:113-145` caches initialized wallets but does not coalesce initialization
  already in flight for the same mint.
- Current resource limits are per field, not an aggregate byte budget. A solution
  may contain 16 `cashu` tags of 262,144 characters each, despite production
  solutions being fee-free (`tag-validator.ts:438-449`).
- Routine IndexedDB eviction is scheduled at startup/settings changes; quota
  fallback exists, but neither is continuous memory/work admission control.

This finding is established by source inspection. No destructive flood or browser
memory-exhaustion test was run, and no measured exhaustion threshold is claimed.

## 3. Implementation plan

### Step 1 — Restore truthful financial-loading state (F1)

Files: `src/lib/nostr/loaders/related-events-loader.ts`,
`src/lib/nostr/relay-pool.ts`, `src/lib/stores/bounty-detail.svelte.ts`,
`src/lib/stores/bounties.svelte.ts`, and the financial-completeness types/UI.

1. Introduce an application relay adapter that preserves **wire EOSE provenance**
   separately from local timeout/disconnect. Use a supported upstream option if
   available, otherwise a small protocol-level adapter or upstream patch with
   regression coverage. Do not edit installed `node_modules` or rely on a longer
   timeout to make synthetic EOSE trustworthy.
2. Replace one-way completion callbacks with explicit loading / ready / timed-out
   / disconnected / truncated states, keyed by subscription generation and relay.
3. Recompute and invalidate financial readiness on reconnect, coverage loss, and
   budget exhaustion. Discard old-generation callbacks. Keep cached content
   available with stale/incomplete status.
4. Define readiness as completion of the selected relay/query scope, not proof of
   global truth. Document relay withholding as a residual trust limitation.

Acceptance tests:

- Installed-library/inert-transport test: silence past 10 seconds never grants
  financial readiness.
- One actual EOSE plus one timeout/error remains incomplete; empty relay sets,
  stale callbacks, reconnects, and duplicate EOSE are handled deterministically.
- Partial cache data cannot enable vote/release controls that require complete
  financial data. Loading timeout can end the spinner without granting readiness.

### Step 2 — Use one authoritative pledge status and network policy (F3/F4)

Files: `BountyDetailView.svelte`, `PledgeList.svelte`, `PledgeItem.svelte`,
`src/lib/bounty/types.ts`, the financial stores/verifier, `mint.ts`, and
`network-policy.ts`.

1. Expose per-pledge verification records/reasons from the canonical financial
   projection and pass them into pledge rows. Remove the row's independent mint
   effect and retire `token-validator.svelte.ts` once no consumers remain.
2. Render verified, invalid, unavailable, pending, stale, retracted, released,
   and conflicting states consistently with the funding/voting calculation.
   Network failure or withheld consent must not be presented as cryptographic
   proof of invalidity. Preserve zero trusted value until verification succeeds.
3. Centralize automatic mint reads behind explicit configured-mint or scoped
   consent authorization. Enforce URL policy at that boundary, not only in UI
   callers. Audit all `getWallet` callers, including spent monitoring and manual
   verification, for intentional contact authorization.
4. Bind any remaining verification cache to token identity, expected mint,
   amount, payment key, policy version, and freshness. Use full equality or a
   collision-resistant digest rather than a 32-bit hash. Reject empty/missing/
   mismatched mint states and invalidate stale asynchronous results.

Acceptance tests:

- A no-DLEQ, wrong-mint, wrong-unit, wrong-amount, duplicate, unlocked, or wrong-key
  pledge never receives a verified badge or funding/voting authority.
- Mount an actual pledge list with an unknown/private mint: no wallet/fetch call
  occurs before appropriate consent, including when writes are disabled.
- Configured mint and explicitly consented public mint still work; navigating to
  a different bounty does not transfer consent or stale verification results.
- Rows, totals, consensus, and release controls agree after expiry and refresh.

### Step 3 — Make ingestion a nonthrowing runtime boundary (F5)

Files: `event-ingestion.ts`, `event-validator.ts`, `tag-validator.ts`,
`valid-events.ts`, `cache.ts`, and relay/search/profile loaders.

1. Accept `unknown` at external ingestion and validate object shape, scalar
   types, integral kind/timestamp, string arrays, and bounded ID/key/signature
   formats before field access or cryptographic work.
2. Use one ordering: cheap shape checks, resource budgets, signature verification,
   domain tag validation, then insertion. Remove/delegate duplicate
   `onlyValidEvents` gates so oversized data is not hashed first.
3. Catch validation exceptions per event and return structured rejection reasons.
   Ensure a bad cache record does not abort loading later records; delete it when
   an identifiable record key is available.
4. Bound/rate-limit rejection diagnostics and avoid printing untrusted tag values,
   token contents, or raw third-party error payloads.

Acceptance tests:

- Table-driven malformed JSON objects, missing/null fields, nonarray tags,
   nonstring tag elements, invalid numeric fields, and cryptographic exceptions
   are rejected without thrown/unhandled errors.
- A bad event followed by a valid real-signed event leaves relay/search/profile
   streams alive and restores subsequent cache entries.
- Oversized inputs are rejected before signature hashing/token decoding; invalid
   events reach neither EventStore nor IndexedDB.

### Step 4 — Bound ingestion, retention, and verification work (F6)

Files: `tag-validator.ts`, relay adapter/loaders, `event-store.ts`, `cache.ts`,
`cache-eviction.ts`, `financial-verifier.ts`, `mint.ts`, and financial stores.

1. Define explicit aggregate event-byte, event-count, per-query/per-relay,
   queued-work, and memory-residency budgets. Starting candidates to benchmark:
   512 KiB aggregate event size, 10,000 resident events or 64 MiB estimated event
   data (whichever comes first), and four concurrent mint verification jobs.
   Include decoded-proof limits and a bounded queue; final values belong in
   centralized configuration with boundary tests.
2. Bound raw transport messages before JSON parsing where the adapter permits,
   and always enforce cheap postparse budgets. Stop scanning rejected oversized
   tag collections early. Define explicit handling for legacy solution fee tags.
3. Coalesce in-flight wallet initialization, deduplicate immutable DLEQ work,
   batch proof-state reads where supported, and cancel/ignore stale generations.
   Debounce detail rebuilds and cap concurrent/queued work across stores.
4. Add active-scope-aware EventStore retention and incremental IndexedDB
   maintenance. Protect recovery/journal data independently of public event cache
   eviction. Do not materialize the entire DB merely to estimate/evict it.
5. If a bound prevents loading all required financial evidence, mark the scope
   truncated/incomplete. Never count a truncated history as financially complete.
   A bounded-history protocol ultimately depends on Step 5's ownership design.

Acceptance tests:

- Controlled in-process floods of valid signed and invalid events keep resident
  counts, estimated bytes, queued work, and active requests within configured caps.
- A large number of simultaneous proofs causes at most the configured concurrency
  and one in-flight wallet initialization per mint.
- Budget exhaustion preserves UI interaction and recovery material, surfaces
  incomplete state, and blocks completeness-dependent financial actions.
- Navigate/destroy during verification: old jobs cannot update the new scope.

### Step 5 — Repair proof-claim authorization and replay semantics (F2)

Start the design work alongside Step 1; complete implementation only after the
protocol rule is established. This is the largest and least mechanical change.

Files/specs: `financial-verifier.ts`, `pledge-verification.ts`,
`financial-state.ts`, `payout-validation.ts`, proof identity/types, blueprints and
tag validation if an event change is required, and
`openspec/specs/token-validation/spec.md` plus affected payment specs.

1. Add adversarial fixtures for copied pledge tokens and payout outputs, including
   attacker-signed claims without payment tags, with copied valid payment tags,
   across bounties, and with backdated timestamps.
2. Separate decoded proof sightings from **authorized claims**. Invalid or
   unauthorized sightings must not alter another claim's funding, voting power,
   or historical settlement. Apply this to both local duplicate detection and
   the global index.
3. Define a verifiable binding of proof commitment, Nostr identity, bounty/source,
   and payment-key control. Investigate a domain-separated payment-key ownership
   attestation supported by the external wallet, or another cryptographically
   authenticated binding compatible with the manual Minibits workflow. A public
   key string or Nostr signature alone is insufficient.
4. Verify the selected binding against an actual supported Minibits version. Do
   not assume arbitrary-message signing exists; do not expose spend-authorizing
   `SIG_INPUTS` witnesses as an ownership proof. Do not fall back to requesting
   payment private keys in the browser.
5. Specify deterministic treatment of genuinely conflicting authorized claims
   and migration of legacy unbound events. Legacy ambiguity should remain
   unverified/conflicted; it must not poison authenticated claims. Increment the
   verification/projection policy version and rebuild derived caches while
   preserving payment journals and signed-event retry data.

Acceptance tests:

- Any third party may copy all publicly visible token/event fields without
  changing the original authenticated pledge's weight or payout completion.
- A pledger cannot get two units of credit from one proof, including cross-bounty
  or pledge/payout reuse. Unauthorized claims contribute zero value.
- Reordered relay arrivals and attacker timestamps cannot select ownership.
- Claimed-complete and incomplete datasets, spent source/payout history, manual
  release/reclaim, and recovery retry behavior remain correct.

If the existing wallet handoff cannot supply a secure binding, record that
protocol limitation and keep affected financial claims untrusted. Do not close
F2 with “first event wins” or simply remove replay rejection.

### Step 6 — Regression coverage and documentation closure

1. Keep the existing sanitizer, URL, real-signature ingestion, strict Cashu, and
   account-auth regressions. Add browser tests for malicious Markdown/deliverables,
   mint-contact consent, and incomplete financial readiness using a local relay
   and mocked mint/signer.
2. Align `SolutionForm.svelte:65-73` with the existing HTTPS URL helper so the form
   does not accept HTTP/credentialed URLs that ingestion rejects after signing.
   This is consistency cleanup, not an open link-injection bypass.
3. Correct stale nsec/Milkdown/fee/kind descriptions in `AGENTS.md`, relevant specs,
   and validator comments. Explicitly document wire EOSE's limited meaning and
   the selected proof-ownership policy.
4. Run `bun run check`, `bun run lint`, `bun run test:unit`, and
   `bun run test:integration`. Run targeted `bun run test:e2e` coverage with its
   local services, then the existing build/header/deployment smoke checks for the
   release. Preserve `PUBLIC_PAYMENT_WRITES_ENABLED=false` unless the separately
   established production-readiness process authorizes a different build.

Suggested change grouping: one reviewable change per numbered step; F3/F4 share
one change because replacing the duplicate validator addresses both. Step 4 must
use Step 1's explicit incomplete/truncated state. Step 5 is a versioned protocol
change and must include its specification/migration, not just an index tweak.

## 4. Validation performed

Read-only source/dependency inspection and targeted local Vitest execution were
performed. No production deployment, public relay publication, real mint request,
real wallet signing, or browser exploitation was used.

**Existing regression suites: 14 passed, 187 tests passed.**

```sh
bun run test src/tests/integration/event-ingestion.test.ts src/tests/unit/markdown-viewer.test.ts src/tests/unit/sanitize.test.ts src/tests/unit/safe-event-url.test.ts src/tests/unit/tag-validator.test.ts src/tests/unit/financial-verifier.test.ts src/tests/unit/pledge-verification.test.ts src/tests/unit/financial-state.test.ts src/tests/unit/payout-validation.test.ts src/tests/unit/account-auth.test.ts src/tests/unit/related-events-loader.test.ts src/tests/unit/network-policy.test.ts src/tests/unit/token-validator.test.ts src/tests/integration/manual-payment-workflow.test.ts
```

**Temporary vulnerability characterization: 8 tests passed**, asserting the
current problematic behavior for F1–F5. They covered malformed-ingestion throw,
stream termination, no-DLEQ/unlocked badge verification, empty mint states,
expected-mint cache reuse, unauthorized private-mint provider access, signed
duplicate-claim poisoning, and synthetic EOSE. Mint access was mocked, actual
token decoding/proof hashing and the installed relay timeout were exercised.
The temporary test file was removed after validation; Step 1–5 acceptance tests
must assert the corrected behavior rather than freeze these bugs into the suite.

The first temporary-suite import required a mock for SvelteKit's
`$env/dynamic/public`; after adding that test-environment setup all eight cases
passed. The existing 187 regressions passed on the initial run.

Limits: this was not a complete dependency advisory audit, exhaustive cryptographic
protocol review, real-browser flood benchmark, or verification of deployed
Cloudflare headers/build contents. The conclusions apply to the reviewed checkout.

## 5. Implementation outcomes

### Findings addressed

- **F1:** `financial-relay.ts` observes real wire messages on the existing
  Applesauce connection. Per-generation coverage distinguishes loading, ready,
  timeout, disconnect, and truncation. Stores immediately withdraw financial
  readiness while evidence changes or verification is pending. Reconnects require
  fresh wire EOSE; selected-relay coverage does not establish network-wide truth.
- **F2:** policy version 2 fails closed. The researched Minibits release has no
  supported claimant/bounty ownership-attestation producer. Public proof sightings
  therefore never enter an authoritative ownership index; ordinary claims carry
  zero funding, voting, settlement, completion, or payment-derived reputation
  authority. New pledge/release starts are blocked in both UI and lower-level
  operation entry points independently of the payment-write flag. Existing
  journals, already-created outputs, exact signed-event retries, and reclaim
  remain recoverable. This is the plan's safe fallback, not a newly invented
  wallet protocol. See [PROOF-CLAIM-AUTHORIZATION.md](PROOF-CLAIM-AUTHORIZATION.md)
  for the pinned upstream evidence and prerequisites for future enablement.
- **F3:** the duplicate token-validator store was retired. Pledge rows use the
  canonical financial projection, with distinct unavailable/incomplete/invalid
  states and authorized release/retraction evidence.
- **F4:** scoped, revocable mint-access capabilities protect unknown-mint reads.
  Wallet access checks authorization before cache hits, coalesced initialization,
  and queued work. Automatic pledge rows perform no wallet requests. Request
  transport constrains endpoint scope and disallows redirects and credentials.
- **F5:** ingestion accepts unknown data, produces immutable bounded wire
  snapshots, and validates shape/resources before cryptography and domain tags.
  Bad events are rejected individually without killing streams or cache restore.
  Rejection diagnostics are redacted and rate-limited.
- **F6:** residency, cache writes/scans, transport attempts, verification queues,
  wallet caches, proof counts, and mint response sizes have explicit limits.
  Financial truncation fails closed. Detail/feed rebuilds coalesce; obsolete
  spend scans are canceled across rebuild/navigation/destroy. In-flight work
  retains its concurrency slot until it settles, with finite transport deadlines.

A separate integration review found and closed three additional F6 paths:
unbounded inherited relay NOTICE retention, unlimited signature attempts on
ordinary subscriptions, and spent-proof scans continuing after navigation.
Browser testing also exposed a Svelte unsafe-state-mutation in reputation badge
reads; the getter is now side-effect-free.

### Enforced budgets

| Boundary | Limit / behavior |
| --- | --- |
| Canonical event | 512 KiB aggregate bytes |
| Raw relay frame | 516 KiB |
| Shared relay lifetime | 5,000 attempted EVENT frames; 32 MiB incoming bytes; 10,000 total frames |
| Relay exhaustion | Sticky across automatic reconnect; coverage becomes truncated; explicit new relay instance/page reload required |
| EventStore/public cache | 10,000 events / 64 MiB estimated retained event data |
| Cache maintenance | 64 records per cursor batch; no whole-database event materialization |
| Pending cache writes | 256 entries / 32 MiB |
| Async executor | 4 active / 256 pending jobs; cancellation removes pending jobs |
| Mint cache | 32 combined successful/failed entries; single-flight initialization |
| Cashu token | 262,144 characters / 256 proofs |
| Mint response | 1 MiB streamed body; 15-second fetch/body deadline |

These are bounded admission policies, not a claim that every browser can process
all limits at maximum rate. Browser DNS/private-network restrictions and mint
honesty remain external boundaries; no application backend was introduced.

### Final verification

| Check | Result |
| --- | --- |
| `bun run check` | 0 errors, 0 warnings |
| `bun run lint` | Passed |
| `bun run test:unit` | 96 files, 1,114 tests passed |
| `bun run test:integration` | 9 files, 89 tests passed |
| Playwright Chromium | 41 tests passed |
| Playwright offline cache | 1 test passed |
| Production build with payment writes disabled | Passed |
| `bun run check:bundle` | Passed: home 235.2 KiB / 270 KiB; total JS/CSS 400.5 KiB / 1,284 KiB |
| `bun run check:headers` | Passed |
| `git diff --check` | Passed |

Browser tests use local relays and mocked mint/signer traffic. They cover malicious
Markdown/deliverables, zero unknown-mint contact before consent and after reload,
explicit incomplete-history UI after withheld EOSE, blocked new handoffs even
with payment writes enabled, and preserved signed-event/unsigned-journal recovery.
The production build used `PUBLIC_PAYMENT_WRITES_ENABLED=false`.

The host's root temporary filesystem filled during validation. Final test runs
used `TMPDIR="$PWD/node_modules/.cache/pw-tmp"`; browser runs additionally used
the workspace-local browser-library/font runtime. No production deployment or
deployed-release smoke check was performed. Payment enablement still requires a
supported, independently reviewed proof-claim authorization protocol and the
existing launch gates.
