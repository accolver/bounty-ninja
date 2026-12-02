## Requirements

### Requirement: Pledger-Controlled Manual Release

New release starts SHALL be blocked under proof-claim policy version 2 while
`PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`. Ordinary public pledge and payout
claims cannot authorize consensus or settlement. Existing journal recovery and
eligible exact-event retries SHALL be preserved without restoring authority.
See `token-validation` and
[Public Proof-Claim Authorization](../../../docs/PROOF-CLAIM-AUTHORIZATION.md).

The manual release model requires exactly one solution with authorized consensus;
each owner may release only their unreleased validated source pledge. The bounty
creator has no authority over another pledger's proofs.

#### Scenario: Manual release model after reviewed authorization enablement

- **WHEN** a future reviewed authorization policy permits a new release and one
  source has satisfied all financial prerequisites
- **THEN** the application SHALL journal the intent before wallet handoff
- **AND** instruct the pledger to redeem the exact source in the same Minibits
  wallet and create an exact-amount, no-locktime permanent P2PK token to the
  winner's declared payment key
- **AND** preserve exact-source/output checks and journal safeguards
- **AND** neither source spend nor output issuance SHALL establish the missing
  claim authorization or confer settlement authority

#### Scenario: Recovery under the current unavailable policy

- **WHEN** an existing journal contains an exact signed payout event
- **THEN** eligible retry SHALL reuse that event under payment-write, matching
  signer, and journal checks without another wallet spend
- **AND** unsigned release operations SHALL retain recovery data but SHALL NOT
  continue into replacement-token creation or new event signing/publication

#### Scenario: Manual limitation

- **WHEN** the wallet swap is required
- **THEN** Bounty.ninja SHALL NOT claim to perform or sign that swap
- **AND** loss of the controlling wallet or pledger non-cooperation SHALL be
  disclosed as unrecoverable by the application

### Requirement: Source-Bound Payout Event

The payout model is one Kind 7304 event per source pledge. It SHALL include the
bounty address, exactly one winning solution reference, exactly one source
pledge reference marked `source`, solver pubkey, amount, mint, token,
`['payment','cashu','<winner-compressed-key>']`, and client tag. The author SHALL own
the source pledge.

Duplicate sources, wrong authors, ambiguous winners, key redirection, wrong
mint/amount, unspent sources, and invalid output tokens SHALL not affect release
progress or reputation. Payout outputs reused by any pledge or payout across
bounties, including overlap with their own source pledge, SHALL be invalid.

Source spend and payout spend are historical state observations, not evidence of
claim ownership or source-to-output authorization. Only a future reviewed binding
could make an exact source-bound payout authoritative; ordinary public payouts
currently confer no release, completion, or reputation value. Spent source state
alone SHALL never imply reclaim or automatically publish a retraction.

### Requirement: Solver Claim

The solver-claim model directs the authenticated winner to the backed-up Minibits
wallet matching their solution payment key to redeem the exact payout token.
Generic wallets SHALL NOT be implied able to spend the lock. Under the current
policy, ordinary public payouts cannot establish an authorized winner or payout;
preserved wallet recovery material SHALL NOT be labeled verified settlement.

Production release and reclaim writes SHALL remain disabled until the payment
launch gates are evidenced and the enablement change is separately reviewed.

### Requirement: Manual Reclaim

Reclaim SHALL instruct the pledger to use Minibits **Revert** on the original
pending send and warn against first importing the public source token. A pledge
retraction SHALL remain blocked until the mint reports every source proof spent.
No automatic or deadline-triggered reclaim is supported.
