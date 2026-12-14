<script lang="ts">
	import { Button } from '$lib/components/ui/button/index.js';
	import { retractionBlueprint, reputationBlueprint } from '$lib/bounty/blueprints';
	import { accountState } from '$lib/nostr/account.svelte';
	import { publishEvent, signerState } from '$lib/nostr/signer.svelte';
	import { connectivity } from '$lib/stores/connectivity.svelte';
	import { toastStore } from '$lib/stores/toast.svelte';
	import XCircle from '@lucide/svelte/icons/x-circle';

	const {
		bountyAddress,
		hasSolutions
	}: {
		/** NIP-33 bounty address (kind:pubkey:d-tag) */
		bountyAddress: string;
		/** Whether solutions have been submitted */
		hasSolutions: boolean;
	} = $props();

	let confirming = $state(false);
	let publishing = $state(false);
	let reason = $state('');

	async function handleRetract() {
		if (publishing) return;
		if (!confirming) {
			confirming = true;
			return;
		}
		if (!accountState.isAuthenticated || !accountState.pubkey) {
			toastStore.error('Sign in to cancel this bounty');
			return;
		}
		if (!connectivity.online) {
			toastStore.error('Offline — cannot cancel bounty');
			return;
		}

		const actingPubkey = accountState.pubkey;
		const actingGeneration = signerState.generation;
		publishing = true;
		try {
			const template = retractionBlueprint({
				taskAddress: bountyAddress,
				type: 'bounty',
				creatorPubkey: actingPubkey,
				reason
			});

			const { event: signed, broadcast } = await publishEvent(template);
			if (!broadcast.success) {
				toastStore.error('Failed to broadcast bounty cancellation. Please try again.');
				return;
			}

			// If solutions exist and the same account/session is still active, publish reputation event
			if (
				hasSolutions &&
				accountState.isAuthenticated &&
				accountState.pubkey === actingPubkey &&
				signerState.generation === actingGeneration
			) {
				const repTemplate = reputationBlueprint({
					offenderPubkey: actingPubkey,
					taskAddress: bountyAddress,
					type: 'bounty_retraction',
					retractionEventId: signed.id,
					description: `Cancelled bounty after solutions were submitted`
				});
				await publishEvent(repTemplate);
			}

			confirming = false;
			reason = '';
		} catch (err) {
			toastStore.error(err instanceof Error ? err.message : 'Failed to cancel bounty');
		} finally {
			publishing = false;
		}
	}

	function cancel() {
		confirming = false;
		reason = '';
	}
</script>

{#if confirming}
	<div class="space-y-3 rounded-lg border border-destructive bg-destructive/5 p-4">
		{#if hasSolutions}
			<p class="text-sm font-medium text-destructive">
				⚠️ This bounty has solutions. Cancelling will publish a reputation event visible to all
				users.
			</p>
		{/if}
		<label class="block">
			<span class="text-xs text-muted-foreground">Reason (optional)</span>
			<input
				type="text"
				bind:value={reason}
				placeholder="Why are you cancelling?"
				class="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
			/>
		</label>
		<div class="flex gap-2">
			<Button
				variant="destructive"
				size="sm"
				disabled={publishing || !connectivity.online || !accountState.isAuthenticated}
				onclick={handleRetract}
				class="gap-1.5"
			>
				{#if publishing}
					Cancelling…
				{:else}
					Confirm Cancel
				{/if}
			</Button>
			<Button variant="outline" size="sm" onclick={cancel} disabled={publishing}>
				Keep Bounty
			</Button>
		</div>
	</div>
{:else}
	<Button
		variant="ghost"
		size="sm"
		onclick={handleRetract}
		class="gap-1.5 text-destructive opacity-80 hover:!bg-destructive hover:!text-destructive-foreground hover:opacity-100 hover:cursor-pointer"
	>
		<XCircle class="size-3.5" />
		Cancel Bounty
	</Button>
{/if}
