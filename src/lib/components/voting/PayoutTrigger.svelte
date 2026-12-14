<script lang="ts">
	import type { Solution, Pledge, Payout } from '$lib/bounty/types';
	import { payoutBlueprint } from '$lib/bounty/blueprints';
	import { accountState } from '$lib/nostr/account.svelte';
	import { signEventTemplate } from '$lib/nostr/signer.svelte';
	import { paymentJournal, type PaymentOperationRecord } from '$lib/cashu/payment-journal';
	import { publishJournaledEvent } from '$lib/cashu/publish-journaled-event';
	import { verifyManualP2PKToken, verifySourceProofsSpent } from '$lib/cashu/manual-token-verifier';
	import { arePaymentWritesEnabled } from '$lib/utils/env';
	import { toastStore } from '$lib/stores/toast.svelte';
	import { Button } from '$lib/components/ui/button/index.js';
	import PaymentUnavailable from '$lib/components/shared/PaymentUnavailable.svelte';
	import {
		PROOF_CLAIM_AUTHORIZATION_AVAILABLE,
		PROOF_CLAIM_UNAVAILABLE_MESSAGE,
		assertProofClaimAuthorizationAvailable
	} from '$lib/cashu/proof-claim-policy';

	let {
		bountyAddress,
		winningSolution,
		pledges,
		recoveryPledges = pledges,
		payouts = [],
		financialDataComplete
	}: {
		bountyAddress: string;
		winningSolution: Solution | undefined;
		pledges: Pledge[];
		/** Parsed sources for finding saved operations only; never authorizes a new release. */
		recoveryPledges?: Pledge[];
		payouts: Payout[];
		financialDataComplete: boolean;
	} = $props();

	const paymentWritesEnabled = arePaymentWritesEnabled();
	let operation = $state<PaymentOperationRecord | null>(null);
	let selectedPledge = $state<Pledge | null>(null);
	let payoutToken = $state('');
	let busy = $state(false);
	let error = $state('');
	let sourceCopied = $state(false);

	const myPledges = $derived.by(() =>
		accountState.pubkey ? pledges.filter((pledge) => pledge.pubkey === accountState.pubkey) : []
	);
	const releasedPledgeIds = $derived(
		new Set(payouts.map((payout) => payout.sourcePledgeId).filter(Boolean))
	);
	const unreleased = $derived(myPledges.filter((pledge) => !releasedPledgeIds.has(pledge.id)));
	const uniquePledgers = $derived(new Set(pledges.map((pledge) => pledge.pubkey)).size);
	const releasedPledgers = $derived(new Set(payouts.map((payout) => payout.pubkey)).size);
	const totalPledged = $derived(pledges.reduce((sum, pledge) => sum + pledge.amount, 0));
	const totalReleased = $derived(payouts.reduce((sum, payout) => sum + payout.amount, 0));
	const releasePercent = $derived(
		totalPledged > 0 ? Math.min(100, Math.round((totalReleased / totalPledged) * 100)) : 0
	);

	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	let lastScope = '';

	$effect(() => () => {
		clearTimeout(copyTimer);
	});

	$effect(() => {
		const scope = `${accountState.pubkey ?? ''}|${bountyAddress}`;
		if (scope !== lastScope) {
			lastScope = scope;
			operation = null;
			selectedPledge = null;
			payoutToken = '';
			error = '';
		}
	});

	$effect(() => {
		const pubkey = accountState.pubkey;
		const address = bountyAddress;
		const currentPledges = recoveryPledges.filter(
			(pledge) => pledge.pubkey === pubkey && pledge.bountyAddress === address
		);
		if (!pubkey || operation) return;
		let current = true;
		void paymentJournal.listPendingForAccount(pubkey).then((pending) => {
			if (!current || accountState.pubkey !== pubkey || bountyAddress !== address || operation)
				return;
			const existing = pending.find(
				(item) =>
					item.intent.kind === 'release' &&
					(item.signedEvent
						? item.signedEvent.pubkey === pubkey &&
							item.signedEvent.tags.some((tag) => tag[0] === 'a' && tag[1] === address)
						: currentPledges.some((pledge) => item.intent.sourceEventIds.includes(pledge.id)))
			);
			if (!existing) return;
			operation = existing;
			selectedPledge =
				currentPledges.find((pledge) => existing.intent.sourceEventIds.includes(pledge.id)) ?? null;
			payoutToken = existing.recovery?.token ?? '';
		});
		return () => {
			current = false;
		};
	});

	async function begin(pledge: Pledge) {
		if (busy) return;
		try {
			assertProofClaimAuthorizationAvailable();
		} catch {
			error = PROOF_CLAIM_UNAVAILABLE_MESSAGE;
			toastStore.error(error);
			return;
		}
		if (!winningSolution?.paymentPubkey || !paymentWritesEnabled || !financialDataComplete) return;
		busy = true;
		selectedPledge = pledge;
		error = '';
		try {
			const created = await paymentJournal.create({
				kind: 'release',
				sourceEventIds: [pledge.id],
				mintUrl: pledge.mintUrl,
				amount: pledge.amount,
				requiresWalletHandoff: false,
				targetPaymentPubkey: winningSolution.paymentPubkey,
				accountPubkey: accountState.pubkey ?? undefined
			});
			operation = await paymentJournal.transition(created.id, 'awaiting-wallet');
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Failed to start release';
			toastStore.error(error);
		} finally {
			busy = false;
		}
	}

	async function copySourceToken() {
		if (!PROOF_CLAIM_AUTHORIZATION_AVAILABLE || !selectedPledge) return;
		try {
			await navigator.clipboard.writeText(selectedPledge.cashuToken);
			sourceCopied = true;
			clearTimeout(copyTimer);
			copyTimer = setTimeout(() => (sourceCopied = false), 2000);
		} catch {
			toastStore.error('Could not copy source token to clipboard');
		}
	}

	async function publishRecorded(record: PaymentOperationRecord) {
		if (!record.signedEvent) throw new Error('The exact signed payout event is unavailable');
		operation = await publishJournaledEvent(record);
		toastStore.success('Source-bound payout published');
	}

	async function submitRelease() {
		if (!paymentWritesEnabled || !operation || busy) return;
		if (!accountState.isAuthenticated || !accountState.pubkey) return;
		const actingPubkey = accountState.pubkey;
		busy = true;
		error = '';
		try {
			if (operation.signedEvent) {
				if (operation.signedEvent.pubkey !== actingPubkey) return;
				if (operation.status === 'published') {
					operation = await paymentJournal.transition(operation.id, 'confirmed');
				} else {
					await publishRecorded(operation);
				}
				return;
			}
			assertProofClaimAuthorizationAvailable();
			const targetPledge = selectedPledge;
			const targetSolution = winningSolution;
			const targetPaymentPubkey = targetSolution?.paymentPubkey;
			if (!financialDataComplete || !targetPledge || !targetSolution || !targetPaymentPubkey)
				return;
			if (
				operation.intent.targetPaymentPubkey &&
				operation.intent.targetPaymentPubkey.toLowerCase() !== targetPaymentPubkey.toLowerCase()
			) {
				throw new Error('Winning solution payment key no longer matches this release operation');
			}

			const isTargetStillValid = () =>
				accountState.isAuthenticated &&
				accountState.pubkey === actingPubkey &&
				winningSolution?.id === targetSolution.id &&
				winningSolution?.paymentPubkey === targetPaymentPubkey &&
				selectedPledge?.id === targetPledge.id;

			const token = operation.recovery?.token ?? payoutToken.trim();
			const verified = await verifyManualP2PKToken(token, {
				mintUrl: targetPledge.mintUrl,
				amount: targetPledge.amount,
				paymentPubkey: targetPaymentPubkey
			});
			if (!isTargetStillValid())
				throw new Error('Consensus or active session changed during verification');
			if (!verified.valid) throw new Error(verified.error ?? 'Replacement token is invalid');
			if (operation.status === 'awaiting-wallet') {
				operation = await paymentJournal.transition(operation.id, 'token-verified', {
					recovery: { token }
				});
			}
			const source = await verifySourceProofsSpent(targetPledge.cashuToken, targetPledge.mintUrl);
			if (!isTargetStillValid())
				throw new Error('Consensus or active session changed during release');
			if (!source.spent) throw new Error(source.error ?? 'Source proofs are not spent');
			if (operation.status === 'token-verified') {
				operation = await paymentJournal.transition(operation.id, 'source-spent');
			}

			if (!isTargetStillValid() || !selectedPledge) {
				throw new Error('Consensus or active session changed during release');
			}
			const signedEvent = await signEventTemplate(
				payoutBlueprint({
					bountyAddress,
					solutionId: targetSolution.id,
					sourcePledgeId: selectedPledge.id,
					solverPubkey: targetSolution.pubkey,
					paymentPubkey: targetPaymentPubkey,
					amount: selectedPledge.amount,
					cashuToken: token,
					mintUrl: selectedPledge.mintUrl
				})
			);
			if (!isTargetStillValid())
				throw new Error('Consensus or active session changed during signing');
			operation = await paymentJournal.transition(operation.id, 'event-signed', { signedEvent });
			await publishRecorded(operation);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Release failed';
			toastStore.error(error);
		} finally {
			busy = false;
		}
	}
</script>

{#if payouts.length > 0}
	<div class="space-y-2 text-sm text-muted-foreground">
		<p>
			{releasedPledgers} of {uniquePledgers} pledgers released ({releasePercent}% of declared funds)
		</p>
		<div class="h-1.5 w-full rounded-full bg-muted">
			<div
				class="h-full rounded-full bg-success/70 transition-all"
				style="width: {releasePercent}%"
			></div>
		</div>
	</div>
{/if}
{#if accountState.isAuthenticated && operation?.signedEvent}
	<section class="space-y-3 border-t border-border pt-4" aria-label="Saved release recovery">
		<h3 class="font-medium text-foreground">Saved release event</h3>
		<p class="text-sm text-muted-foreground">
			Retry the exact signed event without creating another token. Publication does not make an
			unverified funding claim trusted.
		</p>
		{#if !paymentWritesEnabled}<PaymentUnavailable action="Release event retry" />{/if}
		{#if error}<p class="text-xs text-destructive" role="alert">{error}</p>{/if}
		<Button
			onclick={submitRelease}
			disabled={busy ||
				!paymentWritesEnabled ||
				operation.signedEvent.pubkey !== accountState.pubkey ||
				operation.status === 'confirmed'}
			>{busy
				? 'Retrying...'
				: operation.status === 'confirmed'
					? 'Recovery confirmed'
					: 'Retry exact signed event'}</Button
		>
	</section>
{:else if !PROOF_CLAIM_AUTHORIZATION_AVAILABLE && (winningSolution || operation || payouts.length > 0)}
	<div class="space-y-2 border-t border-border pt-4">
		<p class="text-sm text-warning" role="status">{PROOF_CLAIM_UNAVAILABLE_MESSAGE}</p>
		<p class="text-xs text-muted-foreground">
			New releases are unavailable. Do not create a replacement token. Saved recovery data is
			preserved; you can still manage existing funds in your original Minibits wallet.
		</p>
		{#if operation}
			<Button onclick={submitRelease} disabled>Unsigned release cannot continue</Button>
		{:else}
			{#each unreleased as pledge (pledge.id)}
				<Button variant="outline" onclick={() => begin(pledge)} disabled
					>New release unavailable</Button
				>
			{/each}
		{/if}
	</div>
{:else if accountState.isAuthenticated && myPledges.length > 0 && winningSolution}
	{#if !paymentWritesEnabled}<PaymentUnavailable action="Fund release" />{/if}
	{#if !winningSolution.paymentPubkey}
		<p class="text-sm text-destructive">
			Release blocked: the winning solution has no Minibits payout key.
		</p>
	{:else if unreleased.length === 0}
		<p class="text-sm font-medium text-success" role="status">You released every source pledge.</p>
	{:else if operation && selectedPledge}
		<section class="border-t border-border pt-4 space-y-3" aria-labelledby="manual-release-title">
			<h3 id="manual-release-title" class="font-medium text-foreground">
				Release pledge of {selectedPledge.amount.toLocaleString()} sats
			</h3>
			<ol class="list-decimal space-y-1 pl-5 text-sm text-foreground/80">
				<li>
					In the SAME backed-up Minibits wallet, import/redeem the exact source token from this
					pledge.
				</li>
				<li>
					Create an exact {selectedPledge.amount.toLocaleString()} sat P2PK token to
					<span class="break-all font-mono text-xs">{winningSolution.paymentPubkey}</span>.
				</li>
				<li>
					Use no locktime and keep SIG_INPUTS. Paste the new token below. Do not create another
					token when retrying a saved operation.
				</li>
			</ol>
			<Button variant="outline" onclick={copySourceToken}
				>{sourceCopied ? 'Source token copied' : 'Copy exact source token'}</Button
			>
			<textarea
				bind:value={payoutToken}
				rows={3}
				disabled={busy || operation.signedEvent !== undefined}
				placeholder="cashuA... or cashuB..."
				aria-label="Solver-locked Minibits payout token"
				class="font-mono text-xs border-border bg-input dark:bg-input/30 flex w-full rounded-md border px-3 py-2 outline-none transition-[color,box-shadow] focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
			></textarea>
			{#if error}<p class="text-xs text-destructive" role="alert">{error}</p>{/if}
			<Button
				onclick={submitRelease}
				disabled={busy || (!payoutToken.trim() && !operation.signedEvent)}
				>{busy
					? 'Verifying...'
					: operation.signedEvent
						? 'Retry exact signed event'
						: 'Verify and publish payout'}</Button
			>
		</section>
	{:else}
		<div class="space-y-2 border-t border-border pt-4">
			<p class="text-sm text-foreground">
				Release each pledge separately. The operation is saved before Minibits handoff.
			</p>
			{#each unreleased as pledge (pledge.id)}
				<Button
					variant="outline"
					onclick={() => begin(pledge)}
					disabled={busy || !paymentWritesEnabled || !financialDataComplete}
					>Release {pledge.amount.toLocaleString()} sats</Button
				>
			{/each}
		</div>
	{/if}
{/if}
