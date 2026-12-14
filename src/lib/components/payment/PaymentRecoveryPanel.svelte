<script lang="ts">
	import { Button } from '$lib/components/ui/button/index.js';
	import { paymentJournal, type PaymentOperationRecord } from '$lib/cashu/payment-journal';
	import { publishJournaledEvent } from '$lib/cashu/publish-journaled-event';
	import { accountState } from '$lib/nostr/account.svelte';
	import { toastStore } from '$lib/stores/toast.svelte';
	import { arePaymentWritesEnabled } from '$lib/utils/env';

	let operations = $state<PaymentOperationRecord[]>([]);
	let exportedIds = $state<Set<string>>(new Set());
	let acknowledgedIds = $state<Set<string>>(new Set());
	let acknowledgingIds = $state<Set<string>>(new Set());
	let retryingIds = $state<Set<string>>(new Set());
	let loading = $state(true);
	let refreshGeneration = 0;

	function isOwnedByActiveAccount(operation: PaymentOperationRecord, pubkey: string): boolean {
		const normalized = pubkey.toLowerCase();
		if (
			operation.intent.accountPubkey !== undefined &&
			operation.intent.accountPubkey.toLowerCase() !== normalized
		) {
			return false;
		}
		if (operation.signedEvent && operation.signedEvent.pubkey.toLowerCase() !== normalized) {
			return false;
		}
		return true;
	}

	async function refresh(
		authenticated = accountState.isAuthenticated,
		accountPubkey = accountState.pubkey
	) {
		const generation = ++refreshGeneration;
		if (!authenticated || !accountPubkey) {
			operations = [];
			exportedIds = new Set();
			acknowledgedIds = new Set();
			loading = false;
			return;
		}
		try {
			const next = await paymentJournal.listPendingForAccount(accountPubkey);
			if (
				generation !== refreshGeneration ||
				!accountState.isAuthenticated ||
				accountState.pubkey !== accountPubkey
			) {
				return;
			}
			operations = next.filter((op) => isOwnedByActiveAccount(op, accountPubkey));
		} catch {
			if (generation !== refreshGeneration) return;
			toastStore.error('Payment recovery data could not be loaded');
		} finally {
			if (generation === refreshGeneration) loading = false;
		}
	}

	// The panel mounts before sign-in; reload when authentication or active account changes.
	$effect(() => {
		const authenticated = accountState.isAuthenticated;
		const accountPubkey = accountState.pubkey;
		void refresh(authenticated, accountPubkey);
	});

	function exportRecovery(operation: PaymentOperationRecord) {
		if (
			!accountState.isAuthenticated ||
			!accountState.pubkey ||
			!isOwnedByActiveAccount(operation, accountState.pubkey)
		) {
			return;
		}
		const blob = new Blob([JSON.stringify(operation, null, 2)], {
			type: 'application/json'
		});
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = `bounty-ninja-payment-recovery-${operation.id}.json`;
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
		exportedIds = new Set([...exportedIds, operation.id]);
		toastStore.success('Recovery file exported. Store it like cash.');
	}

	async function acknowledge(operation: PaymentOperationRecord) {
		const activePubkey = accountState.pubkey;
		if (
			!accountState.isAuthenticated ||
			!activePubkey ||
			!isOwnedByActiveAccount(operation, activePubkey) ||
			acknowledgingIds.has(operation.id) ||
			!exportedIds.has(operation.id) ||
			!acknowledgedIds.has(operation.id)
		) {
			return;
		}
		acknowledgingIds = new Set([...acknowledgingIds, operation.id]);
		try {
			await paymentJournal.acknowledgeRecovery(operation.id, activePubkey);
			await refresh();
			toastStore.success('Recovery responsibility acknowledged');
		} catch {
			toastStore.error('Recovery acknowledgement could not be saved');
		} finally {
			const next = new Set(acknowledgingIds);
			next.delete(operation.id);
			acknowledgingIds = next;
		}
	}

	async function retryExactEvent(operation: PaymentOperationRecord) {
		if (
			!accountState.isAuthenticated ||
			!accountState.pubkey ||
			!arePaymentWritesEnabled() ||
			retryingIds.has(operation.id) ||
			!operation.signedEvent ||
			operation.signedEvent.pubkey.toLowerCase() !== accountState.pubkey.toLowerCase()
		) {
			return;
		}
		retryingIds = new Set([...retryingIds, operation.id]);
		try {
			await publishJournaledEvent(operation);
			await refresh();
			toastStore.success('Exact signed event published');
		} catch (error) {
			toastStore.error(error instanceof Error ? error.message : 'Exact event retry failed');
		} finally {
			const next = new Set(retryingIds);
			next.delete(operation.id);
			retryingIds = next;
		}
	}
</script>

{#if !loading && operations.length > 0}
	<section
		class="border-y border-warning bg-warning/10"
		aria-labelledby="payment-recovery-title"
		aria-describedby="payment-recovery-summary"
	>
		<p class="sr-only" role="status" aria-live="polite">
			Payment recovery required for {operations.length} pending {operations.length === 1
				? 'operation'
				: 'operations'}.
		</p>
		<div class="mx-auto w-full max-w-6xl space-y-4 px-4 py-4">
			<div>
				<h2 id="payment-recovery-title" class="font-semibold text-warning">
					Payment recovery required
				</h2>
				<p id="payment-recovery-summary" class="mt-1 text-sm text-foreground">
					These operations may contain Cashu bearer proofs. Export each recovery file before
					acknowledging responsibility. This notice cannot be dismissed normally.
				</p>
			</div>

			{#each operations as operation (operation.id)}
				<div
					class="flex flex-col gap-3 border-t border-warning pt-3 sm:flex-row sm:items-center sm:justify-between"
				>
					<div class="text-sm">
						<p class="font-medium text-foreground">
							{operation.intent.kind} · {operation.intent.amount.toLocaleString()} sats
						</p>
						<p class="text-muted-foreground">Status: {operation.status}</p>
						{#if operation.intent.bountyAddress}
							<p class="break-all text-xs text-muted-foreground">
								Bounty: {operation.intent.bountyAddress}
							</p>
						{/if}
						{#if operation.intent.kind === 'pledge'}
							<p class="text-xs text-foreground">
								Open this bounty to resume publication{operation.signedEvent
									? ' of the exact signed pledge event'
									: ''}.
							</p>
						{/if}
					</div>
					<div class="flex flex-col gap-2 sm:items-end">
						{#if operation.status === 'recovery-required' && operation.signedEvent}
							<Button
								variant="outline"
								size="sm"
								disabled={operation.signedEvent.pubkey !== accountState.pubkey ||
									!arePaymentWritesEnabled() ||
									retryingIds.has(operation.id)}
								onclick={() => retryExactEvent(operation)}
							>
								{retryingIds.has(operation.id)
									? 'Retrying exact signed event...'
									: 'Retry exact signed event'}
							</Button>
						{/if}
						<Button variant="outline" size="sm" onclick={() => exportRecovery(operation)}>
							Export recovery file
						</Button>
						<label class="flex cursor-pointer items-start gap-2 text-xs text-foreground">
							<input
								type="checkbox"
								checked={acknowledgedIds.has(operation.id)}
								onchange={(event) => {
									const next = new Set(acknowledgedIds);
									if (event.currentTarget.checked) next.add(operation.id);
									else next.delete(operation.id);
									acknowledgedIds = next;
								}}
							/>
							<span>I saved the export and accept responsibility for its bearer value.</span>
						</label>
						<Button
							variant="outline"
							size="sm"
							disabled={!exportedIds.has(operation.id) ||
								!acknowledgedIds.has(operation.id) ||
								acknowledgingIds.has(operation.id)}
							onclick={() => acknowledge(operation)}
						>
							{acknowledgingIds.has(operation.id) ? 'Acknowledging...' : 'Acknowledge and hide'}
						</Button>
					</div>
				</div>
			{/each}
		</div>
	</section>
{/if}
