<script lang="ts">
	import type { Pledge } from '$lib/bounty/types';
	import { Button } from '$lib/components/ui/button/index.js';
	import { retractionBlueprint, reputationBlueprint } from '$lib/bounty/blueprints';
	import { accountState } from '$lib/nostr/account.svelte';
	import { publishEvent, signEventTemplate, signerState } from '$lib/nostr/signer.svelte';
	import { paymentJournal, type PaymentOperationRecord } from '$lib/cashu/payment-journal';
	import { publishJournaledEvent } from '$lib/cashu/publish-journaled-event';
	import { verifySourceProofsSpent } from '$lib/cashu/manual-token-verifier';
	import { arePaymentWritesEnabled } from '$lib/utils/env';
	import { connectivity } from '$lib/stores/connectivity.svelte';
	import XCircle from '@lucide/svelte/icons/x-circle';

	const {
		bountyAddress,
		pledge,
		hasSolutions,
		financialDataComplete
	}: {
		bountyAddress: string;
		pledge: Pledge;
		hasSolutions: boolean;
		financialDataComplete: boolean;
	} = $props();
	const paymentWritesEnabled = arePaymentWritesEnabled();
	let confirming = $state(false);
	let starting = $state(false);
	let publishing = $state(false);
	let operation = $state<PaymentOperationRecord | null>(null);
	let error = $state('');

	$effect(() => {
		const authenticated = accountState.isAuthenticated;
		const pubkey = accountState.pubkey;
		const pledgeId = pledge.id;
		operation = null;
		confirming = false;
		error = '';
		if (!authenticated || !pubkey) return;
		let current = true;

		void paymentJournal.listPendingForAccount(pubkey).then((pending) => {
			if (
				!current ||
				!accountState.isAuthenticated ||
				accountState.pubkey !== pubkey ||
				pledge.id !== pledgeId
			) {
				return;
			}
			const existing =
				pending.find(
					(item) =>
						item.intent.kind === 'reclaim' &&
						item.intent.sourceEventIds.includes(pledgeId) &&
						(!item.signedEvent || item.signedEvent.pubkey.toLowerCase() === pubkey.toLowerCase())
				) ?? null;
			operation = existing;
			if (existing) confirming = true;
		});

		return () => {
			current = false;
		};
	});

	async function beginReclaim() {
		if (
			starting ||
			publishing ||
			!paymentWritesEnabled ||
			!financialDataComplete ||
			!connectivity.online ||
			!accountState.isAuthenticated ||
			!accountState.pubkey ||
			pledge.pubkey !== accountState.pubkey
		) {
			return;
		}
		const actingPubkey = accountState.pubkey;
		const actingGeneration = signerState.generation;
		starting = true;
		error = '';
		try {
			confirming = true;
			if (!operation) {
				const created = await paymentJournal.create({
					kind: 'reclaim',
					sourceEventIds: [pledge.id],
					mintUrl: pledge.mintUrl,
					amount: pledge.amount,
					requiresWalletHandoff: false,
					targetPaymentPubkey: pledge.paymentPubkey ?? undefined,
					accountPubkey: actingPubkey
				});
				if (
					!accountState.isAuthenticated ||
					accountState.pubkey !== actingPubkey ||
					signerState.generation !== actingGeneration
				) {
					return;
				}
				operation = await paymentJournal.transition(created.id, 'awaiting-wallet');
			}
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Failed to start reclaim';
		} finally {
			starting = false;
		}
	}

	async function handleRetract() {
		if (
			publishing ||
			starting ||
			!paymentWritesEnabled ||
			!financialDataComplete ||
			!connectivity.online ||
			!operation ||
			!accountState.isAuthenticated ||
			!accountState.pubkey ||
			pledge.pubkey !== accountState.pubkey
		) {
			return;
		}
		const actingPubkey = accountState.pubkey;
		const actingGeneration = signerState.generation;
		const isSameSession = () =>
			accountState.isAuthenticated &&
			accountState.pubkey === actingPubkey &&
			signerState.generation === actingGeneration;

		if (
			operation.intent.accountPubkey &&
			operation.intent.accountPubkey.toLowerCase() !== actingPubkey.toLowerCase()
		) {
			return;
		}
		if (
			operation.signedEvent &&
			operation.signedEvent.pubkey.toLowerCase() !== actingPubkey.toLowerCase()
		) {
			return;
		}
		publishing = true;
		error = '';
		try {
			let currentOp = operation;
			if (currentOp.status === 'published') {
				currentOp = await paymentJournal.transition(currentOp.id, 'confirmed');
				if (!isSameSession()) return;
				operation = currentOp;
				confirming = false;
				return;
			}
			if (!currentOp.signedEvent) {
				const spent = await verifySourceProofsSpent(pledge.cashuToken, pledge.mintUrl);
				if (!isSameSession()) throw new Error('Active session changed during reclaim');
				if (!spent.spent) throw new Error(spent.error ?? 'Source proofs are not spent');
				if (currentOp.status === 'awaiting-wallet') {
					currentOp = await paymentJournal.transition(currentOp.id, 'source-spent');
					if (!isSameSession()) throw new Error('Active session changed during reclaim');
					operation = currentOp;
				}
				const creatorPubkey = bountyAddress.split(':')[1];
				if (!creatorPubkey) throw new Error('Invalid bounty address');
				const signedEvent = await signEventTemplate(
					retractionBlueprint({
						taskAddress: bountyAddress,
						type: 'pledge',
						pledgeEventId: pledge.id,
						creatorPubkey,
						reason: 'Pledge source proofs spent; reclaim not independently verified'
					})
				);
				if (!isSameSession()) throw new Error('Active session changed during reclaim');
				currentOp = await paymentJournal.transition(currentOp.id, 'event-signed', { signedEvent });
				operation = currentOp;
			}

			currentOp = await publishJournaledEvent(currentOp);
			if (!isSameSession()) return;
			operation = currentOp;

			if (hasSolutions) {
				await publishEvent(
					reputationBlueprint({
						offenderPubkey: actingPubkey,
						taskAddress: bountyAddress,
						type: 'pledge_retraction',
						retractionEventId: currentOp.signedEvent!.id,
						description: 'Retracted pledge after solutions were submitted'
					})
				);
			}
			confirming = false;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Reclaim verification failed';
		} finally {
			publishing = false;
		}
	}
</script>

{#if confirming}
	<div class="space-y-3 border-t border-border pt-3">
		<p class="text-sm font-medium text-foreground">Reclaim in Minibits before retracting</p>
		<ol class="list-decimal space-y-1 pl-5 text-xs text-foreground/80">
			<li>Open the SAME backed-up Minibits wallet that controls this pledge key.</li>
			<li>
				Find the ORIGINAL pending Minibits send that created this pledge and use Revert on it.
			</li>
			<li>
				Never import the public source token first. Importing it can race the original send and lose
				your reclaim.
			</li>
			<li>
				Return here. Retraction remains blocked until the mint reports every source proof spent.
			</li>
		</ol>
		<p class="text-xs text-muted-foreground">
			The saved recovery journal survives reload. No private key is requested or stored.
		</p>
		{#if hasSolutions}<p class="text-xs font-medium text-destructive">
				Solutions exist. Retraction will publish a reputation event.
			</p>{/if}
		{#if error}<p class="text-xs text-destructive" role="alert">{error}</p>{/if}
		<div class="flex gap-2">
			<Button
				variant="outline"
				size="sm"
				disabled={publishing ||
					starting ||
					!paymentWritesEnabled ||
					!financialDataComplete ||
					!connectivity.online ||
					!accountState.isAuthenticated ||
					pledge.pubkey !== accountState.pubkey ||
					(operation?.signedEvent !== undefined &&
						operation.signedEvent.pubkey !== accountState.pubkey)}
				onclick={handleRetract}
				>{publishing
					? 'Checking mint...'
					: operation?.signedEvent
						? 'Retry exact retraction'
						: 'Verify spent and retract'}</Button
			>
		</div>
	</div>
{:else}
	<button
		type="button"
		onclick={beginReclaim}
		disabled={starting ||
			publishing ||
			!paymentWritesEnabled ||
			!financialDataComplete ||
			!connectivity.online ||
			!accountState.isAuthenticated ||
			pledge.pubkey !== accountState.pubkey}
		class="text-xs text-destructive transition-colors hover:text-destructive hover:cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
		aria-label="Reclaim and retract pledge"
	>
		<XCircle class="inline size-3" /> Reclaim / retract
	</button>
{/if}
