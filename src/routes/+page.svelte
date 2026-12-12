<script lang="ts">
	import { bountyList } from '$lib/stores/bounties.svelte';
	import BountyListItem from '$lib/components/bounty/BountyListItem.svelte';
	import FeaturedBountyGroups from '$lib/components/bounty/FeaturedBountyGroups.svelte';
	import LoadingLogo from '$lib/components/shared/LoadingLogo.svelte';
	import EmptyState from '$lib/components/shared/EmptyState.svelte';
	import ErrorBoundary from '$lib/components/shared/ErrorBoundary.svelte';
	import Tooltip from '$lib/components/shared/Tooltip.svelte';
	import HowItWorks from '$lib/components/shared/HowItWorks.svelte';
	import Sidebar from '$lib/components/layout/Sidebar.svelte';
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import { Slider } from '$lib/components/ui/slider';
	import ArrowUpDown from '@lucide/svelte/icons/arrow-up-down';
	import ListFilter from '@lucide/svelte/icons/list-filter';
	import Plus from '@lucide/svelte/icons/plus';
	import Zap from '@lucide/svelte/icons/zap';
	import Clock from '@lucide/svelte/icons/clock';
	import Target from '@lucide/svelte/icons/target';
	import { fade, fly } from 'svelte/transition';
	import { flip } from 'svelte/animate';
	import { browser } from '$app/environment';
	import { replaceState } from '$app/navigation';
	import type { BountySummary, BountyStatus } from '$lib/bounty/types';
	import { config } from '$lib/config';
	import { pageLoading } from '$lib/stores/page-loading.svelte';
	import { availability } from '$lib/stores/availability.svelte';
	import { onMount } from 'svelte';
	import { getFeaturedBountyGroups, hasFeaturedBountyGroups } from '$lib/bounty/featured';

	// --- Read initial query params ---
	const initialParams = browser
		? new URLSearchParams(window.location.search)
		: new URLSearchParams();

	function parseInitialStatus(param: string | null): {
		draft: boolean;
		open: boolean;
		inReview: boolean;
		releasing: boolean;
		completed: boolean;
		expired: boolean;
	} {
		if (!param) {
			return {
				draft: true,
				open: true,
				inReview: true,
				releasing: true,
				completed: false,
				expired: false
			};
		}
		const parts = param.split(',').map((s) => s.trim());
		return {
			draft: parts.includes('draft'),
			open: parts.includes('open'),
			inReview: parts.includes('in_review'),
			releasing: parts.includes('releasing') || parts.includes('consensus_reached'),
			completed: parts.includes('completed'),
			expired: parts.includes('expired')
		};
	}

	const initStatus = parseInitialStatus(initialParams.get('status'));
	const initSort = initialParams.get('sort');
	const validSorts = ['reward', 'newest', 'solutions'] as const;
	type SortOption = (typeof validSorts)[number];

	// Start bounty list subscriptions when the page mounts (idempotent)
	$effect(() => {
		bountyList.init();
	});

	$effect(() => {
		if (bountyList.loading || bountyList.items.length === 0) availability.clearCacheFreshness();
		else availability.setCacheFreshness(bountyList.stale);
	});

	// Full-page loading overlay: show for at least 1s, skip entirely if data was cached.
	const hadDataAtMount = bountyList.items.length > 0;
	let minTimeElapsed = $state(hadDataAtMount);
	const dataReady = $derived(!bountyList.loading || bountyList.items.length > 0);
	const showOverlay = $derived(!hadDataAtMount && (!dataReady || !minTimeElapsed));

	// Sync overlay state to layout so footer can be hidden during loading
	$effect(() => {
		pageLoading.active = showOverlay;
	});

	onMount(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (!hadDataAtMount) {
			timer = setTimeout(() => {
				minTimeElapsed = true;
			}, 1000);
		}
		return () => {
			if (timer) clearTimeout(timer);
			pageLoading.active = false;
			pageLoading.showNavLogo(0);
		};
	});

	// Animations only play after a user-initiated filter/sort change,
	// not during the initial relay data stream.
	let animate = $state(false);

	let selectedTag = $state(initialParams.get('tag') ?? '');
	let sortBy = $state<SortOption>(
		initSort && validSorts.includes(initSort as SortOption) ? (initSort as SortOption) : 'reward'
	);

	// Status filter — initialized from URL or defaults
	let showDraft = $state(initStatus.draft);
	let showOpen = $state(initStatus.open);
	let showInReview = $state(initStatus.inReview);
	let showReleasing = $state(initStatus.releasing);
	let showCompleted = $state(initStatus.completed);
	let showExpired = $state(initStatus.expired);

	const activeStatusCount = $derived(
		[showDraft, showOpen, showInReview, showReleasing, showCompleted, showExpired].filter(Boolean)
			.length
	);

	const statusFilters = $derived.by(() => {
		const set = new Set<BountyStatus>();
		if (showDraft) set.add('draft');
		if (showOpen) set.add('open');
		if (showInReview) set.add('in_review');
		if (showReleasing) {
			set.add('consensus_reached');
			set.add('releasing');
		}
		if (showCompleted) set.add('completed');
		if (showExpired) set.add('expired');
		return set;
	});

	// Enable animations only after the user changes a filter/sort control,
	// not while relay data is still streaming in on initial load.
	let effectRan = false;
	$effect(() => {
		void [
			selectedTag,
			sortBy,
			showDraft,
			showOpen,
			showInReview,
			showReleasing,
			showCompleted,
			showExpired,
			minSats
		];
		if (!effectRan) {
			effectRan = true;
			return;
		}
		animate = true;
	});

	// Sats slider — minimum pledge threshold
	const initMin = Number(initialParams.get('min')) || 0;
	let minSats = $state(initMin);

	// --- Sync filter state → URL query params ---
	const DEFAULT_STATUS = 'draft,open,in_review,consensus_reached,releasing';

	$effect(() => {
		if (!browser) return;
		// Read all reactive state to track
		const tag = selectedTag;
		const sort = sortBy;
		const draft = showDraft;
		const open = showOpen;
		const inReview = showInReview;
		const releasing = showReleasing;
		const completed = showCompleted;
		const expired = showExpired;
		const min = minSats;

		const params = new URLSearchParams();

		if (tag) params.set('tag', tag);
		if (sort !== 'reward') params.set('sort', sort);

		// Build status string
		const statusParts: string[] = [];
		if (draft) statusParts.push('draft');
		if (open) statusParts.push('open');
		if (inReview) statusParts.push('in_review');
		if (releasing) statusParts.push('consensus_reached', 'releasing');
		if (completed) statusParts.push('completed');
		if (expired) statusParts.push('expired');
		const statusStr = statusParts.join(',');
		if (statusStr !== DEFAULT_STATUS) params.set('status', statusStr);

		if (min > 0) params.set('min', String(min));

		const qs = params.toString();
		const newUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;

		if (newUrl !== `${window.location.pathname}${window.location.search}`) {
			try {
				replaceState(newUrl, {});
			} catch {
				// Ignore if SvelteKit router is not ready yet
			}
		}
	});

	// Compute the max pledge across all items for the slider range
	const maxPledge = $derived(Math.max(1000, ...bountyList.items.map((t) => t.totalPledged)));

	// Round up to a nice number for the slider max
	const sliderMax = $derived.by(() => {
		const raw = maxPledge;
		if (raw <= 10_000) return 10_000;
		if (raw <= 100_000) return 100_000;
		if (raw <= 500_000) return 500_000;
		return Math.ceil(raw / 100_000) * 100_000;
	});

	const sortFns: Record<string, (a: BountySummary, b: BountySummary) => number> = {
		reward: (a, b) => b.totalPledged - a.totalPledged,
		newest: (a, b) => b.createdAt - a.createdAt,
		solutions: (a, b) => b.solutionCount - a.solutionCount
	};

	const filteredBounties = $derived.by(() => {
		const statuses = statusFilters;
		return bountyList.items
			.filter((t: BountySummary) => statuses.has(t.status))
			.filter((t: BountySummary) => !selectedTag || t.tags.includes(selectedTag))
			.filter((t: BountySummary) => t.totalPledged >= minSats)
			.sort(sortFns[sortBy]);
	});

	// Stats derived from all bounties (unfiltered)
	const now24h = $derived(Math.floor(Date.now() / 1000) - 86_400);

	const recentCount = $derived(
		bountyList.items.filter((b) => b.status !== 'cancelled' && b.createdAt >= now24h).length
	);

	const openBounties = $derived(
		bountyList.items.filter(
			(b) =>
				b.status === 'draft' ||
				b.status === 'open' ||
				b.status === 'in_review' ||
				b.status === 'consensus_reached' ||
				b.status === 'releasing'
		)
	);

	const totalSatsAvailable = $derived(openBounties.reduce((sum, b) => sum + b.totalPledged, 0));
	const featuredGroups = $derived(getFeaturedBountyGroups(bountyList.items, 2));
	const showFeaturedGroups = $derived(hasFeaturedBountyGroups(featuredGroups));

	function formatSats(n: number): string {
		if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
		if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
		return String(n);
	}
</script>

<svelte:head>
	<title>{config.app.nameCaps} - {config.app.tagline}</title>
</svelte:head>

<ErrorBoundary>
	<div class="relative">
		{#if showOverlay}
			<div out:fade={{ duration: 300 }} onoutroend={() => pageLoading.showNavLogo(1000)}>
				<LoadingLogo />
			</div>
		{/if}
		<div
			class="flex flex-col gap-4 lg:flex-row lg:gap-8"
			class:animate-fade-in={!hadDataAtMount && !showOverlay}
		>
			<Sidebar bind:selectedTag />

			<section class="min-w-0 flex-1">
				<!-- Hero/value prop -->
				<section class="space-y-5 px-4 pb-6" aria-labelledby="home-hero-title">
					<div class="max-w-3xl space-y-3">
						<p class="text-xs font-medium uppercase tracking-wide text-primary">
							Bitcoin-native work
						</p>
						<h1
							id="home-hero-title"
							class="text-3xl font-bold tracking-tight text-foreground sm:text-4xl"
						>
							Post Bitcoin bounties. Fund them with ecash. Reward work without a custodian.
						</h1>
						<p class="text-base leading-7 text-muted-foreground">
							{config.app.name} is a zero-backend bounty marketplace built on Nostr and Cashu: publish
							public work, pledge sats, and release payouts directly to solvers.
						</p>
					</div>
					<div class="grid gap-3 sm:grid-cols-3">
						<div class="rounded-lg border border-border p-3">
							<p class="text-sm font-medium text-foreground">No account required</p>
							<p class="mt-1 text-xs text-muted-foreground">
								Browse bounties before connecting a Nostr signer.
							</p>
						</div>
						<div class="rounded-lg border border-border p-3">
							<p class="text-sm font-medium text-foreground">No platform custody</p>
							<p class="mt-1 text-xs text-muted-foreground">
								Pledges stay controlled by pledgers, not a server wallet.
							</p>
						</div>
						<div class="rounded-lg border border-border p-3">
							<p class="text-sm font-medium text-foreground">Cashu + Nostr payouts</p>
							<p class="mt-1 text-xs text-muted-foreground">
								Public events coordinate private ecash redemption.
							</p>
						</div>
					</div>
				</section>

				<!-- How it works — shown for first-time visitors until dismissed -->
				<div class="mb-4 px-4">
					<HowItWorks />
				</div>

				<!-- Stats bar + CTA -->
				{#if !bountyList.loading || bountyList.items.length > 0}
					<div
						class="flex flex-col gap-3 px-4 pb-6 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
					>
						<div class="flex flex-wrap items-center gap-3 sm:gap-5">
							<div class="flex items-center gap-1.5 text-xs text-muted-foreground">
								<Clock class="h-3.5 w-3.5 shrink-0 text-primary/70" />
								<span class="font-medium text-foreground">{recentCount}</span>
								<span>new today</span>
							</div>
							<div class="flex items-center gap-1.5 text-xs text-muted-foreground">
								<Target class="h-3.5 w-3.5 shrink-0 text-primary/70" />
								<span class="font-medium text-foreground">{openBounties.length}</span>
								<span>active</span>
							</div>
							<Tooltip
								text="Sats (satoshis) are the smallest unit of Bitcoin. 100,000 sats ≈ a few dollars."
							>
								{#snippet children()}
									<span class="flex items-center gap-1.5 text-xs text-muted-foreground cursor-help">
										<Zap class="h-3.5 w-3.5 shrink-0 text-secondary" />
										<span class="font-medium text-foreground">{formatSats(totalSatsAvailable)}</span
										>
										<span>sats available</span>
									</span>
								{/snippet}
							</Tooltip>
						</div>
						<a
							href="/bounty/new"
							class="inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:w-auto"
						>
							<Plus class="h-3.5 w-3.5" />
							Post a Bounty
						</a>
					</div>
				{/if}

				{#if showFeaturedGroups}
					<FeaturedBountyGroups groups={featuredGroups} />
				{/if}

				<!-- List header with filters -->
				<div class="flex flex-col gap-3 border-b border-border px-4 pb-3">
					<div class="flex items-center justify-between">
						<h2 class="text-sm font-medium text-foreground">
							{selectedTag ? selectedTag : 'All bounties'}
						</h2>
						<div class="relative">
							<label for="sort-select" class="sr-only">Sort by</label>
							<select
								id="sort-select"
								bind:value={sortBy}
								class="appearance-none bg-transparent pr-6 pl-2 py-1 text-xs text-muted-foreground
								cursor-pointer hover:text-foreground transition-colors
								focus-visible:ring-2 focus-visible:ring-ring rounded"
							>
								<option value="reward">Reward</option>
								<option value="newest">Newest</option>
								<option value="solutions">Solutions</option>
							</select>
							<ArrowUpDown
								class="pointer-events-none absolute right-0 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
							/>
						</div>
					</div>

					<!-- Filter row -->
					<div class="flex flex-wrap items-center gap-x-3 gap-y-2 sm:flex-nowrap">
						<!-- Status dropdown -->
						<DropdownMenu.Root>
							<DropdownMenu.Trigger>
								{#snippet child({ props })}
									<button
										{...props}
										class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs text-muted-foreground shadow-xs transition-colors hover:border-primary/40 hover:text-foreground"
									>
										<ListFilter class="h-3.5 w-3.5" />
										Status
										{#if activeStatusCount < 6}
											<span
												class="ml-0.5 rounded border border-primary px-1.5 py-0.5 text-[10px] font-medium text-primary bg-transparent"
											>
												{activeStatusCount}
											</span>
										{/if}
									</button>
								{/snippet}
							</DropdownMenu.Trigger>
							<DropdownMenu.Content class="w-44">
								<DropdownMenu.Label>Filter by status</DropdownMenu.Label>
								<DropdownMenu.Separator />
								<DropdownMenu.CheckboxItem bind:checked={showDraft}>Draft</DropdownMenu.CheckboxItem
								>
								<DropdownMenu.CheckboxItem bind:checked={showOpen}>Open</DropdownMenu.CheckboxItem>
								<DropdownMenu.CheckboxItem bind:checked={showInReview}>
									In Review
								</DropdownMenu.CheckboxItem>
								<DropdownMenu.CheckboxItem bind:checked={showReleasing}>
									Releasing
								</DropdownMenu.CheckboxItem>
								<DropdownMenu.CheckboxItem bind:checked={showCompleted}>
									Completed
								</DropdownMenu.CheckboxItem>
								<DropdownMenu.CheckboxItem bind:checked={showExpired}>
									Expired
								</DropdownMenu.CheckboxItem>
							</DropdownMenu.Content>
						</DropdownMenu.Root>

						<!-- Sats slider -->
						<div class="flex min-w-0 flex-1 items-center gap-2 sm:flex-none sm:gap-3">
							<span class="text-xs text-muted-foreground whitespace-nowrap">Min sats</span>
							<Slider
								bind:value={minSats}
								max={sliderMax}
								step={1000}
								class="min-w-20 flex-1 sm:w-28 sm:flex-none"
								aria-label="Minimum sats filter"
							/>
							<span class="text-xs font-medium tabular-nums text-foreground w-10">
								{formatSats(minSats)}
							</span>
						</div>
					</div>
				</div>

				<!-- Bounty list -->
				{#if bountyList.error}
					<div class="rounded-lg border border-destructive bg-destructive/10 p-8 text-center">
						<p class="text-sm text-destructive">{bountyList.error}</p>
					</div>
				{:else if !bountyList.loading && filteredBounties.length === 0 && bountyList.items.length === 0}
					<div class="space-y-6 py-6">
						<EmptyState
							message="No bounties yet — be the first to post one!"
							hint="Bounties are jobs with Bitcoin rewards. Post what you need done and builders will compete to deliver."
							action={{ label: 'Post Your First Bounty', href: '/bounty/new' }}
						/>
					</div>
				{:else if !bountyList.loading && filteredBounties.length === 0}
					<EmptyState
						message={selectedTag
							? `No bounties found for "${selectedTag}". Try a different category.`
							: 'No bounties match the current filters. Try adjusting the status or minimum reward.'}
						hint="Tip: Enable more status filters or lower the minimum sats to see more results."
					/>
				{:else}
					{#each filteredBounties as bounty (bounty.id)}
						<div
							animate:flip={{ duration: animate ? 250 : 0 }}
							out:fly={{ y: -10, duration: animate ? 150 : 0 }}
						>
							<BountyListItem {bounty} />
						</div>
					{/each}
				{/if}
			</section>
		</div>
	</div>
</ErrorBoundary>
