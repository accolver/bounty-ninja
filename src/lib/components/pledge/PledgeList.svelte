<script lang="ts">
	import type { Pledge, FinancialProjection } from '$lib/bounty/types';
	import PledgeItem, { type PledgeRowStatus } from './PledgeItem.svelte';
	import EmptyState from '$lib/components/shared/EmptyState.svelte';
	import { PROOF_CLAIM_AUTHORIZATION_AVAILABLE } from '$lib/cashu/proof-claim-policy';

	const {
		pledges,
		projection,
		isReleasePhase = false,
		bountyAddress = '',
		hasSolutions = false
	}: {
		pledges: Pledge[];
		projection?: FinancialProjection | null;
		isReleasePhase?: boolean;
		bountyAddress?: string;
		hasSolutions?: boolean;
	} = $props();

	const scopedProjection = $derived(
		projection?.bountyAddress === bountyAddress ? projection : null
	);
	const financialDataComplete = $derived(
		scopedProjection?.financialDataComplete === true &&
			scopedProjection.globalProofSetComplete === true
	);

	// Membership already incorporates verification policy and freshness. Never infer
	// trust from token contents, a declared payment key, or a raw payout/retraction.
	const statuses = $derived.by(() => {
		const result = new Map<string, PledgeRowStatus>();
		if (!scopedProjection) return result;
		for (const pledge of scopedProjection.validatedPledges) result.set(pledge.id, 'inactive');
		for (const pledge of scopedProjection.activePledges) {
			if (result.has(pledge.id)) result.set(pledge.id, 'verified');
		}
		for (const pledge of scopedProjection.pendingPledges) result.set(pledge.id, 'pending');
		for (const pledge of scopedProjection.unavailablePledges) result.set(pledge.id, 'unavailable');
		for (const pledge of scopedProjection.invalidPledges) result.set(pledge.id, 'invalid');
		for (const payout of scopedProjection.validPayouts) {
			if (payout.sourcePledgeId) result.set(payout.sourcePledgeId, 'released');
		}
		for (const retraction of scopedProjection.authorizedRetractions) {
			if (retraction.type === 'pledge' && retraction.pledgeEventId) {
				result.set(retraction.pledgeEventId, 'retracted');
			}
		}
		return result;
	});

	function rowStatus(pledge: Pledge): PledgeRowStatus {
		if (!scopedProjection || pledge.bountyAddress !== bountyAddress) return 'pending';
		// Incomplete global history can itself put a pledge in invalidPledges.
		// Do not describe that as cryptographic invalidity or current assurance.
		if (!financialDataComplete) return 'incomplete';
		return statuses.get(pledge.id) ?? 'pending';
	}
</script>

{#if pledges.length === 0}
	<EmptyState
		message={PROOF_CLAIM_AUTHORIZATION_AVAILABLE
			? 'No pledges yet. Be the first to fund this bounty!'
			: 'No pledge claims yet. New funding is unavailable.'}
	/>
{:else}
	<ul class="space-y-2" aria-label="Pledge list">
		{#each pledges as pledge (pledge.id)}
			<PledgeItem
				{pledge}
				status={rowStatus(pledge)}
				{isReleasePhase}
				{bountyAddress}
				{hasSolutions}
				{financialDataComplete}
			/>
		{/each}
	</ul>
{/if}
