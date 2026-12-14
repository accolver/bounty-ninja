<script lang="ts">
	import type { BountyDetail, FinancialProjection } from '$lib/bounty/types';
	import { BOUNTY_KIND } from '$lib/bounty/kinds';
	import { nip19 } from 'nostr-tools';
	import { accountState } from '$lib/nostr/account.svelte';
	import { eventStore } from '$lib/nostr/event-store';
	import { formatNpub } from '$lib/utils/format';
	import BountyStatusBadge from './BountyStatusBadge.svelte';
	import BountyTimer from './BountyTimer.svelte';
	import SatAmount from '$lib/components/shared/SatAmount.svelte';
	import TimeAgo from '$lib/components/shared/TimeAgo.svelte';
	import ProfileAvatar from '$lib/components/auth/ProfileAvatar.svelte';
	import ProfileLink from '$lib/components/shared/ProfileLink.svelte';
	import MarkdownViewer from '$lib/components/shared/MarkdownViewer.svelte';
	import Tooltip from '$lib/components/shared/Tooltip.svelte';
	import ErrorBoundary from '$lib/components/shared/ErrorBoundary.svelte';
	import InfoIcon from '@lucide/svelte/icons/info';
	import PledgeList from '$lib/components/pledge/PledgeList.svelte';
	import PledgeButton from '$lib/components/pledge/PledgeButton.svelte';
	import PledgeForm from '$lib/components/pledge/PledgeForm.svelte';
	import ReclaimAlert from '$lib/components/pledge/ReclaimAlert.svelte';
	import VoteButton from '$lib/components/voting/VoteButton.svelte';
	import VoteProgress from '$lib/components/voting/VoteProgress.svelte';
	import RetractButton from '$lib/components/bounty/RetractButton.svelte';
	import CrownIcon from '@lucide/svelte/icons/crown';
	import {
		Accordion,
		AccordionItem,
		AccordionTrigger,
		AccordionContent
	} from '$lib/components/ui/accordion/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import FileTextIcon from '@lucide/svelte/icons/file-text';
	import DeliverableLink from '$lib/components/solution/DeliverableLink.svelte';
	import SolutionForm from '$lib/components/solution/SolutionForm.svelte';
	import TrustPayoutExplainer from '$lib/components/shared/TrustPayoutExplainer.svelte';
	import {
		PROOF_CLAIM_AUTHORIZATION_AVAILABLE,
		PROOF_CLAIM_UNAVAILABLE_MESSAGE
	} from '$lib/cashu/proof-claim-policy';

	const {
		detail,
		projection
	}: {
		detail: BountyDetail;
		projection: FinancialProjection;
	} = $props();

	const retractions = $derived(projection.authorizedRetractions);
	const retractedPledgeIds = $derived(
		new Set(
			projection.authorizedRetractions
				.filter((r) => r.type === 'pledge' && Boolean(r.pledgeEventId))
				.map((r) => r.pledgeEventId!)
		)
	);
	const releasedPledgeIds = $derived(projection.releaseProgress.releasedPledgeIds);

	function getSolverLabel(pubkey: string): string {
		const event = eventStore.getReplaceable(0, pubkey);
		if (event?.content) {
			try {
				const parsed: unknown = JSON.parse(event.content);
				if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
					const record = parsed as Record<string, unknown>;
					if (typeof record.display_name === 'string' && record.display_name) {
						return record.display_name;
					}
					if (typeof record.name === 'string' && record.name) {
						return record.name;
					}
				}
			} catch {
				// Fall through to npub fallback
			}
		}
		try {
			return formatNpub(nip19.npubEncode(pubkey));
		} catch {
			return `${pubkey.slice(0, 8)}...`;
		}
	}

	/** NIP-33 bounty address: kind:pubkey:d-tag */
	const bountyAddress = $derived(`${BOUNTY_KIND}:${detail.pubkey}:${detail.dTag}`);

	/** Whether the current user is the bounty creator */
	const isCreator = $derived(accountState.pubkey === detail.pubkey);

	/** Build a map of pubkey → total pledge amount for voting */
	const pledgesByPubkey = $derived(projection.votingPowerByPubkey);

	/** Find the winning solution (approved by consensus) */
	const winningSolution = $derived(
		projection.consensus.state === 'unique' ? projection.consensus.winner : undefined
	);

	/** Whether the bounty is in a release phase */
	const isReleasePhase = $derived(
		detail.status === 'consensus_reached' || detail.status === 'releasing'
	);

	/** Tally cache: solution ID → VoteTally */
	const tallyBySolution = $derived(projection.consensus.tallies);

	/** Approval percent for a solution (% of total vote weight that is approve) */
	function getApprovalPercent(solutionId: string): number {
		const tally = tallyBySolution.get(solutionId);
		if (!tally) return 0;
		const total = tally.approveWeight + tally.rejectWeight;
		return total > 0 ? (tally.approveWeight / total) * 100 : 0;
	}

	/** Solutions sorted: winning first, then by % approval desc, then oldest first */
	const sortedSolutions = $derived.by(() => {
		const sorted = [...detail.solutions].sort((a, b) => {
			// Winning solution always first
			const aWin = winningSolution?.id === a.id ? 1 : 0;
			const bWin = winningSolution?.id === b.id ? 1 : 0;
			if (aWin !== bWin) return bWin - aWin;

			// Then by approval % descending
			const aApproval = getApprovalPercent(a.id);
			const bApproval = getApprovalPercent(b.id);
			if (aApproval !== bApproval) return bApproval - aApproval;

			// Then oldest first (ascending createdAt)
			return a.createdAt - b.createdAt;
		});
		return sorted;
	});

	/** Whether the current user is a pledger (for showing/hiding vote controls) */
	const currentUserIsPledger = $derived(
		accountState.isAuthenticated && accountState.pubkey
			? (pledgesByPubkey.get(accountState.pubkey) ?? 0) > 0
			: false
	);

	/** Whether the bounty can accept new solutions */
	const canSubmitSolution = $derived(detail.status === 'open' || detail.status === 'in_review');

	let solutionFormOpen = $state(false);

	/** Release progress stats for pledges header */
	const uniquePledgers = $derived(new Set(projection.activePledges.map((p) => p.pubkey)).size);
	const releasedPledgers = $derived(new Set(projection.validPayouts.map((p) => p.pubkey)).size);

	let pledgeFormOpen = $state(false);
</script>

<article class="mx-auto max-w-5xl space-y-4">
	<!-- Header + stats -->
	<div
		class="flex flex-col gap-4 border-b border-border pb-4 md:flex-row md:items-end md:justify-between"
	>
		<header class="space-y-3">
			<div class="flex flex-wrap items-center gap-2">
				<BountyStatusBadge status={detail.status} />
				<BountyTimer deadline={detail.deadline} />
				<TimeAgo timestamp={detail.createdAt} />
			</div>

			<h1 class="pt-4 text-2xl font-bold text-foreground">{detail.title}</h1>

			<div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
				<span class="inline-flex items-center gap-1 text-muted-foreground">
					Posted by
					<ProfileLink pubkey={detail.pubkey} />
				</span>
				{#if isCreator && detail.status !== 'completed' && detail.status !== 'cancelled' && !winningSolution && !isReleasePhase}
					<RetractButton {bountyAddress} hasSolutions={detail.solutions.length > 0} />
				{/if}
				{#if detail.tags.length > 0}
					<div class="flex items-center gap-1.5" aria-label="Bounty tags">
						{#each [...new Set(detail.tags)] as tag (tag)}
							<span
								class="inline-block rounded-full border border-muted-foreground bg-transparent px-2 py-0.5 text-xs text-muted-foreground"
							>
								{tag}
							</span>
						{/each}
					</div>
				{/if}
			</div>
		</header>

		<!-- Funding stats -->
		<section
			class="flex flex-wrap gap-x-10 gap-y-3 md:shrink-0 md:text-right"
			aria-label="Bounty funding"
		>
			<div>
				<p
					class="flex items-center gap-1 text-xs font-medium uppercase tracking-wider text-muted-foreground md:justify-end"
				>
					<span>Asking</span>
					<Tooltip
						text="The amount the creator is requesting. This is a target — no funds are locked until someone pledges."
					>
						{#snippet children()}
							<InfoIcon class="h-3 w-3 text-muted-foreground" />
						{/snippet}
					</Tooltip>
				</p>
				<p class="text-lg font-semibold text-foreground">
					<SatAmount amount={detail.rewardAmount} />
				</p>
			</div>
			<div>
				<p
					class="flex items-center gap-1 text-xs font-medium uppercase tracking-wider text-muted-foreground md:justify-end"
				>
					<span>Funded</span>
					<Tooltip
						text="Trusted active pledge value from the current financial projection. Unverified funding claims do not count."
					>
						{#snippet children()}
							<InfoIcon class="h-3 w-3 text-muted-foreground" />
						{/snippet}
					</Tooltip>
				</p>
				<p class="text-lg font-semibold text-foreground">
					<SatAmount amount={detail.totalPledged} />
				</p>
			</div>
			<div>
				<p class="text-xs font-medium uppercase tracking-wider text-muted-foreground">Solutions</p>
				<p class="text-lg font-semibold text-foreground">{detail.solutionCount}</p>
			</div>
		</section>
	</div>

	{#if !PROOF_CLAIM_AUTHORIZATION_AVAILABLE}
		<section class="space-y-2 border-b border-border pb-4" aria-label="Funding claim policy">
			<h2 class="text-sm font-semibold text-warning">Funding ownership cannot be verified</h2>
			<p class="text-sm text-foreground">{PROOF_CLAIM_UNAVAILABLE_MESSAGE}</p>
			<p class="text-xs text-muted-foreground">
				Do not create new pledge or release tokens for this bounty. Existing wallet funds and saved
				recovery data remain yours to manage; an unavailable claim does not mean the mint is offline
				or the token is invalid.
			</p>
		</section>
	{:else}
		<TrustPayoutExplainer />
	{/if}
	<!-- Retraction history -->
	{#if retractions.length > 0}
		<section
			class="rounded-lg border border-destructive bg-destructive/5 p-3 space-y-2"
			aria-label="Retraction history"
		>
			<h2 class="text-sm font-semibold text-destructive">Retraction History</h2>
			<ul class="space-y-1">
				{#each retractions as retraction (retraction.id)}
					<li class="text-xs text-muted-foreground">
						<span class="font-medium"
							>{retraction.type === 'bounty' ? 'Bounty cancelled' : 'Pledge retracted'}</span
						>
						{#if retraction.reason}
							— {retraction.reason}
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	<!-- Reclaim alert for expired bounties (prominent, persistent) -->
	<ReclaimAlert {detail} {retractedPledgeIds} {releasedPledgeIds} />

	<!-- Description — full width -->
	<section class="py-5" aria-label="Bounty description">
		<MarkdownViewer content={detail.description} />
	</section>

	<!-- Pledges + Solutions row — side by side on md+ -->
	<div class="grid grid-cols-1 gap-12 pt-5 md:grid-cols-2">
		<!-- Pledges section -->
		<ErrorBoundary>
			<section class="order-2 md:order-1 space-y-3" aria-label="Pledges">
				<div class="flex items-center justify-between">
					<h2 class="text-base font-semibold text-foreground">
						Pledges ({detail.pledges.length})
					</h2>
					<PledgeButton bountyStatus={detail.status} onPledge={() => (pledgeFormOpen = true)} />
				</div>
				{#if (isReleasePhase || detail.payouts.length > 0) && uniquePledgers > 0}
					<div class="flex items-center gap-2 text-xs text-muted-foreground">
						<span
							>{releasedPledgers} of {uniquePledgers} pledger{uniquePledgers === 1 ? '' : 's'} released</span
						>
						<div class="h-1.5 flex-1 rounded-full bg-muted">
							<div
								class="h-full rounded-full bg-success transition-all"
								style="width: {uniquePledgers > 0
									? Math.round((releasedPledgers / uniquePledgers) * 100)
									: 0}%"
							></div>
						</div>
					</div>
				{/if}
				<PledgeList
					pledges={detail.pledges}
					{projection}
					{isReleasePhase}
					{bountyAddress}
					hasSolutions={detail.solutions.length > 0}
				/>
				{#if pledgeFormOpen}
					<PledgeForm
						{bountyAddress}
						creatorPubkey={detail.pubkey}
						mintUrl={detail.mintUrl}
						deadline={detail.deadline}
						financialDataComplete={projection.financialDataComplete}
						bind:open={pledgeFormOpen}
					/>
				{/if}
			</section>
		</ErrorBoundary>

		<!-- Solutions section -->
		<ErrorBoundary>
			<section class="order-1 md:order-2 space-y-3" aria-label="Solutions">
				<!-- Header: title + submit button -->
				<div class="flex items-center justify-between">
					<h2 class="text-base font-semibold text-foreground">
						Solutions ({detail.solutions.length})
					</h2>
					{#if canSubmitSolution && accountState.isAuthenticated}
						<Button onclick={() => (solutionFormOpen = true)}>
							<FileTextIcon class="size-4" />
							Submit a solution
						</Button>
					{/if}
				</div>

				<!-- Solutions list (accordion) -->
				{#if detail.solutions.length === 0}
					<div class="py-4 text-center">
						<p class="text-sm text-muted-foreground">No solutions submitted yet.</p>
					</div>
				{:else}
					<Accordion type="multiple">
						{#each sortedSolutions as solution (solution.id)}
							{@const tally = tallyBySolution.get(solution.id)}
							{@const votes = detail.votesBySolution.get(solution.id) ?? []}
							{@const isWinner = winningSolution?.id === solution.id}
							{@const approvalPct = getApprovalPercent(solution.id)}
							<AccordionItem
								value={solution.id}
								class={isWinner ? 'bg-primary/5 -mx-3 px-3 rounded-md' : ''}
							>
								<AccordionTrigger>
									<div class="flex min-w-0 flex-1 items-center gap-2">
										{#if isWinner}
											<CrownIcon
												class="size-4 shrink-0 text-warning"
												aria-label="Winning solution"
											/>
										{/if}
										<ProfileAvatar pubkey={solution.pubkey} size="sm" />
										<span class="truncate font-medium text-foreground">
											{getSolverLabel(solution.pubkey)}
										</span>
										{#if votes.length > 0}
											<span class="shrink-0 text-xs text-muted-foreground">
												{Math.round(approvalPct)}% approval
											</span>
										{/if}
									</div>
								</AccordionTrigger>
								<AccordionContent>
									<div class="space-y-2">
										<!-- Solver profile link & date -->
										<div
											class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
										>
											<ProfileLink pubkey={solution.pubkey} />
											<TimeAgo timestamp={solution.createdAt} />
										</div>

										<!-- Description -->
										<MarkdownViewer content={solution.description} />

										{#if solution.deliverableUrl}
											<DeliverableLink url={solution.deliverableUrl} />
										{/if}

										<!-- Vote progress bar -->
										{#if tally && votes.length > 0}
											<div class="border-t border-border pt-2">
												<VoteProgress {tally} />
											</div>
										{/if}

										<!-- Vote controls: only for pledgers when bounty allows voting -->
										{#if detail.status === 'in_review' || detail.status === 'open'}
											{#if currentUserIsPledger}
												<div class="border-t border-border pt-2">
													<VoteButton
														{bountyAddress}
														{solution}
														pledges={[...projection.activePledges]}
														existingVotes={votes}
													/>
												</div>
											{:else}
												<p class="pt-1 text-xs text-muted-foreground">
													Only pledgers can vote on solutions.
												</p>
											{/if}
										{/if}

										<!-- Consensus message -->
										{#if tally?.isApproved}
											<div class="mt-2 text-center">
												<p class="text-sm font-medium text-primary">
													{#if isReleasePhase}
														Solution approved! Pledgers are releasing funds to the solver.
													{:else if detail.payouts.length > 0}
														Solution approved! Funds have been released.
													{:else}
														Solution approved! Awaiting fund releases from pledgers.
													{/if}
												</p>
											</div>
										{/if}
									</div>
								</AccordionContent>
							</AccordionItem>
						{/each}
					</Accordion>
				{/if}

				<!-- Solution submission dialog -->
				{#if solutionFormOpen}
					<SolutionForm
						{bountyAddress}
						creatorPubkey={detail.pubkey}
						bountyStatus={detail.status}
						bind:open={solutionFormOpen}
					/>
				{/if}
			</section>
		</ErrorBoundary>
	</div>

	<!-- Payout / Release section — full width -->
	<ErrorBoundary>
		<!-- Release trigger for pledgers when consensus reached or releasing -->
		{#if (winningSolution && (isReleasePhase || detail.payouts.length > 0)) || accountState.isAuthenticated}
			<section class="space-y-3" aria-label="Payout">
				{#await Promise.all( [import('$lib/components/voting/PayoutTrigger.svelte'), import('$lib/components/voting/SolverClaim.svelte')] ) then [payout, claim]}
					{@const PayoutTrigger = payout.default}
					{@const SolverClaim = claim.default}
					<PayoutTrigger
						{bountyAddress}
						{winningSolution}
						pledges={[...projection.activePledges]}
						recoveryPledges={detail.pledges}
						payouts={[...projection.validPayouts]}
						financialDataComplete={projection.financialDataComplete}
					/>
					<SolverClaim
						payouts={[...projection.validPayouts]}
						pledges={[...projection.activePledges]}
					/>
				{/await}
			</section>
		{/if}
	</ErrorBoundary>
</article>
