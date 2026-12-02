## Requirements

### Requirement: Manual Pledge Input

The manual handoff model uses a Minibits public payment key, exact positive
integer amount, manually created P2PK token with verifiable DLEQ issuance
evidence, optional message, and bearer-risk acknowledgement. It SHALL instruct
the user to use the bounty mint, the same
payment key, no locktime, no refund keys, and permanent `SIG_INPUTS`.

New pledge starts SHALL be blocked while proof-claim policy version 2 has
`PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`, even with payment writes enabled.
The form SHALL explain that the supported Minibits export cannot authenticate
the public token's claimant/bounty binding, while preserving existing journal
recovery. See `token-validation` for the canonical authority gate.

#### Scenario: Token passes issuance and lock checks

- **WHEN** every token proof is unspent, unique, exact amount, correct mint,
  locked to the entered key, and satisfies the permanent policy
- **THEN** those checks SHALL NOT authorize a new pledge operation
- **AND** the application SHALL NOT start wallet handoff or publish a new pledge
  while claim authorization is unavailable
- **AND** an ordinary public Kind 7302 claim, including its
  `['payment','cashu','<compressed-key>']` tag, SHALL remain unverified with zero
  trusted financial authority

#### Scenario: Invalid or unavailable pledge

- **WHEN** decoding, NUT-11 support, proof-state, amount, mint, key, signature
  policy, or duplicate-proof validation fails or is unavailable
- **THEN** no pledge event SHALL be published
- **AND** its declared amount SHALL not enter trusted financial state

### Requirement: Durable Publication

The operation journal SHALL be written before publication. A relay-rejected
operation SHALL preserve retry/recovery state and SHALL reuse its exact signed
event rather than creating a second pledge or token. Existing recovery SHALL
remain subject to payment-write, signer, and journal checks. Unsigned pledge
operations SHALL retain recovery material but SHALL NOT continue to new signing
or publication while claim authorization is unavailable. Relay acceptance SHALL
NOT upgrade the claim's financial authority.

### Requirement: Disabled Payment State

When payment writes are disabled, pledging SHALL be unavailable without
preventing fee-free solution or other Nostr-only flows. Public bearer solution
fees are not part of the production protocol.
