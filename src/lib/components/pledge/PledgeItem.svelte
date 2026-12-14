<script module lang="ts">
	export type PledgeRowStatus =
		| 'verified'
		| 'invalid'
		| 'unavailable'
		| 'pending'
		| 'incomplete'
		| 'inactive'
		| 'retracted'
		| 'released';
</script>

<script lang="ts">
	import type { Pledge } from '$lib/bounty/types';
	import SatAmount from '$lib/components/shared/SatAmount.svelte';
	import TimeAgo from '$lib/components/shared/TimeAgo.svelte';
	import ProfileLink from '$lib/components/shared/ProfileLink.svelte';
	import RetractPledgeButton from '$lib/components/pledge/RetractPledgeButton.svelte';
	import { accountState } from '$lib/nostr/account.svelte';

	const {
		pledge,
		status = 'pending',
		bountyAddress = '',
		hasSolutions = false,
		isReleasePhase = false,
		financialDataComplete = false
	}: {
		pledge: Pledge;
		status?: PledgeRowStatus;
		bountyAddress?: string;
		hasSolutions?: boolean;
		isReleasePhase?: boolean;
		financialDataComplete?: boolean;
	} = $props();

	const isPledgeAuthor = $derived(
		accountState.isAuthenticated && accountState.pubkey === pledge.pubkey
	);

	// Status comes exclusively from the canonical financial projection in PledgeList.
	const badgeConfig = $derived.by(() => {
		switch (status) {
			case 'verified':
				return {
					label: 'Verified',
					classes: 'border border-success text-success bg-transparent',
					ariaLabel: 'Active pledge verified'
				};
			case 'unavailable':
				return {
					label: 'Unavailable',
					classes: 'border border-warning text-warning bg-transparent',
					ariaLabel: 'Pledge verification unavailable or stale'
				};
			case 'invalid':
				return {
					label: 'Invalid',
					classes: 'border border-destructive text-destructive bg-transparent',
					ariaLabel: 'Pledge invalid or conflicting'
				};
			case 'retracted':
				return {
					label: 'Retracted',
					classes: 'border border-destructive text-destructive bg-transparent',
					ariaLabel: 'Pledge retracted'
				};
			case 'released':
				return {
					label: 'Released',
					classes: 'border border-success text-success bg-transparent',
					ariaLabel: 'Funds released to solver'
				};
			case 'incomplete':
				return {
					label: 'Incomplete data',
					classes: 'border border-warning text-warning bg-transparent',
					ariaLabel: 'Financial data incomplete — pledge unverified'
				};
			case 'inactive':
				return {
					label: 'Inactive',
					classes: 'border-border text-muted-foreground bg-transparent',
					ariaLabel: 'Pledge not active in trusted funding'
				};
			case 'pending':
			default:
				return {
					label: 'Pending',
					classes: 'bg-transparent text-muted-foreground border-border',
					ariaLabel: 'Pledge verification pending'
				};
		}
	});
</script>

<li class="flex flex-col gap-1 py-3 border-b border-border last:border-b-0">
	<div class="flex items-center justify-between gap-2">
		<ProfileLink pubkey={pledge.pubkey} />
		<div class="flex items-center gap-2">
			{#if isReleasePhase && status === 'verified'}
				<span
					class="inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium leading-tight border-warning text-warning bg-transparent"
					aria-label="Awaiting fund release"
					role="status"
				>
					Pending Release
				</span>
			{/if}
			<span
				class="inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium leading-tight {badgeConfig.classes}"
				aria-label={badgeConfig.ariaLabel}
				role="status"
			>
				{badgeConfig.label}
			</span>
			<SatAmount amount={pledge.amount} />
		</div>
	</div>

	<div class="flex items-center justify-between gap-2">
		{#if pledge.message}
			<p class="text-xs text-muted-foreground">{pledge.message}</p>
		{:else}
			<span></span>
		{/if}
		<div class="flex items-center gap-2">
			{#if isPledgeAuthor && status !== 'retracted' && status !== 'released' && bountyAddress}
				<RetractPledgeButton {bountyAddress} {pledge} {hasSolutions} {financialDataComplete} />
			{/if}
			<TimeAgo timestamp={pledge.createdAt} />
		</div>
	</div>
</li>
