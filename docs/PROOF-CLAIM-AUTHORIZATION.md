# Public Proof-Claim Authorization

## Current decision: F2 fail-closed fallback

`src/lib/cashu/proof-claim-policy.ts` sets
`PROOF_CLAIM_POLICY_VERSION = 2` and
`PROOF_CLAIM_AUTHORIZATION_AVAILABLE = false`. No supported external-wallet
producer currently authenticates the attribution of an ordinary public Cashu
token to a Bounty.ninja Nostr identity and bounty.

Ordinary public pledge and payout claims therefore remain visible as
unavailable/unverified, with **zero trusted financial authority**: no funding,
vote weight, consensus, release progress, completion, or payment-derived
reputation. This applies even if the token is genuinely issued, correctly
locked, unspent, and appears only once in the loaded history. New pledge and
release starts are blocked independently of `PUBLIC_PAYMENT_WRITES_ENABLED`.
Changing that flag cannot supply missing authorization.

The supported wallet handoff remains **manual Minibits**. Existing operation
journals and recovery exports must be preserved. Already-signed events remain
eligible for exact-event retry under the payment-write, signer, and journal
checks; unsigned pledge/release operations cannot continue into new publication
while claim authorization is unavailable. Recovery must not start a second spend
or upgrade an unverified claim into financial authority. Minibits Revert recovery
depends on the original pending send and the controlling,
backed-up wallet; the application cannot recover a lost wallet or force release.

## Pinned wallet evidence

Reviewed version: **Minibits v0.4.4-beta.1**, commit
[`fd033a38ca7e726ca592aa3c6f765eb4414da014`](https://github.com/minibits-cash/minibits_wallet/tree/fd033a38ca7e726ca592aa3c6f765eb4414da014).
These conclusions concern that exact version, not a promise about future releases.

- [`NwcStore.ts`](https://github.com/minibits-cash/minibits_wallet/blob/fd033a38ca7e726ca592aa3c6f765eb4414da014/src/models/NwcStore.ts):
  `getSupportedMethods` and the request dispatcher offer invoice/balance/history
  operations, not `sign_message` or `sign_event`. Internal signing of NWC
  responses is not an application-accessible ownership attestation API.
- [`WalletStore.ts`](https://github.com/minibits-cash/minibits_wallet/blob/fd033a38ca7e726ca592aa3c6f765eb4414da014/src/models/WalletStore.ts):
  the send path's P2PK options contain `pubkey`, optional `locktime`, and optional
  `refundKeys`. They do not carry a Bounty.ninja claimant/bounty/source commitment.
  The app's accepted token policy still forbids locktime and refund keys.
- [`sendOperationApi.ts`](https://github.com/minibits-cash/minibits_wallet/blob/fd033a38ca7e726ca592aa3c6f765eb4414da014/src/services/wallet/operations/sendOperationApi.ts):
  `execute` adds `memo: tx.memo` in `getEncodedToken` after `walletStore.send`
  returns the issued proofs. A token memo is envelope metadata, not a commitment
  authenticated by issuance. Editing a memo cannot add ownership authorization.
- [Issue #169, “new feature: sign or verify message”](https://github.com/minibits-cash/minibits_wallet/issues/169)
  was open at review. A feature request is not a shipped signing interface, and
  generic message signing alone would not define the required claim binding.

## Three separate questions

1. **Issuance:** NUT-12 DLEQ verification against the exact mint/keyset establishes
   that the mint issued a proof. It does not identify the Nostr account entitled
   to attribute that public proof to a bounty.
2. **Spend policy and state:** NUT-11 establishes which payment key must authorize
   spending. NUT-07 reports mutable spend state. Neither `UNSPENT` nor `SPENT`
   establishes claimant ownership, bounty attribution, or a source-to-output
   settlement relationship.
3. **Claim authorization:** The application needs authenticated consent from the
   controlling wallet for this exact financial attribution. Public token
   possession, a copied `payment` tag, or a Nostr signature over copied material
   does not provide it. The signer has authenticated an assertion, not control of
   the payment key.

Rejecting every observed duplicate is useful replay defense but cannot choose a
legitimate claimant. A copied proof can also deny service to the genuine claimant
under an all-duplicates-invalid rule. Event timestamps, backdating, event-ID
ordering, local first-seen order, and relay arrival order MUST NOT determine
ownership. **NUT-11 `SIG_INPUTS` spend witnesses MUST NOT be requested, published,
or reused as ownership attestations**; they authorize spending and do not bind
the application's claim context.

## Relay evidence is scoped coverage

Financial loaders require actual wire `EOSE` matching the active subscription
ID and connection generation from every selected relay. Synthetic library EOSE,
silence/timeouts, clean stream completion, disconnects, `CLOSED`, late frames
from an old generation, and event/admission budget exhaustion do not establish
coverage. Reconnection requires fresh subscription evidence. A relay-count
threshold cannot substitute for evidence from every selected relay.

Ready means only that those relays reported the end of stored events for those
filters in that generation. Even a cross-bounty query without a result limit is
not global Nostr truth: relays can omit history, and other relays may hold unseen
claims. Names such as `globalProofSetComplete` describe the application's
selected-query scope, not a cryptographic ownership guarantee. Complete scoped
coverage never overrides the unavailable claim-authorization policy.

## Future wallet binding requirements — not a deployable protocol

The following are review requirements, **not a supported wire format, signing
recipe, wallet feature, or authorization to enable payments**. A future proposal
must identify a real, named-version external-wallet producer and independently
review both its production path and the application verifier. At minimum it must:

- Authenticate the controlling payment key's explicit consent without exporting
  any private key into Bounty.ninja, and preserve Nostr identity/payment-key
  separation.
- Use domain-separated, versioned, unambiguous commitments binding the claimant
  Nostr pubkey, bounty address, claim purpose (pledge or payout), exact mint/unit,
  amount, and complete proof set with exact keyset/proof identities and lock policy.
- For payouts, authenticate the exact source pledge, winning solution, solver
  identity/payment key, and output proof set. An observed source spend plus an
  unrelated solver-locked output is insufficient.
- Prevent cross-identity, cross-bounty, cross-mint, cross-kind, and cross-source
  replay, substitution, partial-proof reuse, and ambiguity. Specify conflict and
  duplicate handling without granting authority by timestamp or first arrival.
- Keep claim evidence distinct from spend authorization; do not expose reusable
  spend witnesses or request arbitrary signing that could authorize a mint spend.
- Define migration, cache invalidation, denial/recovery behavior, adversarial
  replay tests, and named-wallet/mint interoperability evidence before enablement.

There is no current protocol tag or memo that satisfies these requirements.

## Legacy migration and recovery

Legacy public events and locally cached verification results do not gain
authorization through grandfathering. Re-evaluate under claim policy version 2;
old `valid` results must not retain authority. Keep historical claims visible as
unverified and preserve recovery material rather than deleting events or tokens.
Neither a past completion label nor an old spend-state observation is sufficient
to restore funding, vote weight, settlement, or reputation.

Any future migration needs separately reviewed wallet-produced evidence and an
explicit policy for legacy proofs; it must not silently promote old claims.
Local journal acknowledgements or successful republication are recovery facts,
not proof-claim authorization.

See [NUT-11 policy](NUT11-POLICY.md), the canonical
[token-validation spec](../openspec/specs/token-validation/spec.md), and the
[payment launch checklist](../LAUNCH_CHECKLIST.md).
