<script lang="ts">
	import { goto } from '$app/navigation';
	import { nip19 } from 'nostr-tools';
	import { BOUNTY_KIND } from '$lib/bounty/kinds';
	import { bountyBlueprint } from '$lib/bounty/blueprints';
	import { publishEvent } from '$lib/nostr/signer.svelte';
	import { accountState } from '$lib/nostr/account.svelte';
	import { toastStore } from '$lib/stores/toast.svelte';
	import { getMinSubmissionFee, getMaxSubmissionFee, getMaxDeadlineDays } from '$lib/utils/env';
	import { normalizePublicHttpsUrl } from '$lib/utils/network-policy';
	import { rateLimiter } from '$lib/nostr/rate-limiter';
	import { connectivity } from '$lib/stores/connectivity.svelte';
	import { suggestTags, getPopularTags } from '$lib/bounty/auto-tagger';
	import { bountyList } from '$lib/stores/bounties.svelte';
	import { btcPrice } from '$lib/services/btc-price.svelte';
	import { currencyStore } from '$lib/stores/currency.svelte';
	import TagAutoSuggest from './TagAutoSuggest.svelte';
	import Tooltip from '$lib/components/shared/Tooltip.svelte';
	import MarkdownEditor from '$lib/components/shared/MarkdownEditor.svelte';
	import { config } from '$lib/config';
	import { bountyTemplates, type BountyTemplate } from '$lib/bounty/templates';

	// Advanced settings toggle
	let showAdvanced = $state(false);

	// ── Constants ────────────────────────────────────────────────
	const TITLE_MAX = 200;
	const DESCRIPTION_MIN = 10;
	const DESCRIPTION_MAX = 50_000;

	// ── Form state ──────────────────────────────────────────────
	let title = $state('');
	let description = $state('');
	let rewardAmount = $state(0);

	// ── Reward currency toggle ──────────────────────────────────
	/** Whether the reward input is currently in USD mode */
	let rewardInUsd = $state(currencyStore.isUsd && btcPrice.priceUsd !== null);
	/** The raw USD value the user types (only used when rewardInUsd is true) */
	let rewardUsdInput = $state('');

	// Ensure price is available for USD mode
	$effect(() => {
		if (currencyStore.isUsd) btcPrice.fetch();
	});

	/** Convert USD to sats */
	function usdToSats(usd: number): number {
		const price = btcPrice.priceUsd;
		if (!price || price <= 0) return 0;
		return Math.round((usd / price) * 100_000_000);
	}

	/** Convert sats to USD */
	function satsToUsd(sats: number): number {
		const price = btcPrice.priceUsd;
		if (!price || price <= 0) return 0;
		return (sats / 100_000_000) * price;
	}

	/** Toggle reward input between USD and sats */
	function toggleRewardCurrency() {
		if (!btcPrice.priceUsd) return;
		if (rewardInUsd) {
			// Switching to sats — rewardAmount is already in sats
			rewardInUsd = false;
			rewardUsdInput = '';
		} else {
			// Switching to USD — show current sats as USD
			rewardInUsd = true;
			if (rewardAmount > 0) {
				rewardUsdInput = satsToUsd(rewardAmount).toFixed(2);
			}
		}
	}

	/** Handle USD input changes — sync to sats */
	function handleUsdInput(e: Event) {
		const target = e.target as HTMLInputElement;
		rewardUsdInput = target.value;
		const parsed = parseFloat(target.value);
		if (!isNaN(parsed) && parsed >= 0) {
			rewardAmount = usdToSats(parsed);
		} else {
			rewardAmount = 0;
		}
	}

	/** Formatted sats equivalent shown below USD input */
	const satsEquivalent = $derived(
		rewardInUsd && rewardAmount > 0 ? `≈ ${new Intl.NumberFormat().format(rewardAmount)} sats` : ''
	);

	/** Formatted USD equivalent shown below sats input */
	const usdEquivalent = $derived.by(() => {
		if (rewardInUsd || rewardAmount <= 0) return '';
		const usd = btcPrice.formatSatsAsUsd(rewardAmount);
		return usd ? `≈ ${usd}` : '';
	});
	let tagInput = $state('');
	let tags = $state<string[]>([]);
	let deadline = $state('');
	let mintUrl = $state('');
	let submissionFee = $state(0);
	let submitting = $state(false);
	let selectedTemplateId = $state('');
	let editorResetKey = $state(0);

	function applyTemplate(template: BountyTemplate) {
		selectedTemplateId = template.id;
		title = template.title;
		description = template.body;
		tags = [...template.tags];
		dismissedSuggestions = new Set();
		// Milkdown reads defaultValue only on mount, so remount after template changes.
		editorResetKey += 1;
	}

	// ── Rate limit state ────────────────────────────────────────
	let rateLimitRemaining = $state(0);

	$effect(() => {
		if (rateLimitRemaining <= 0) return;
		const interval = setInterval(() => {
			const result = rateLimiter.canPublish(BOUNTY_KIND);
			rateLimitRemaining = result.allowed ? 0 : Math.ceil(result.remainingMs / 1000);
		}, 1000);
		return () => clearInterval(interval);
	});

	const isRateLimited = $derived(rateLimitRemaining > 0);

	// ── Env-derived fee bounds ──────────────────────────────────
	const minFee = getMinSubmissionFee();
	const maxFee = getMaxSubmissionFee();
	const maxDeadlineDays = getMaxDeadlineDays();
	const SPAM_WARNING_THRESHOLD = 20;

	// ── Validation ──────────────────────────────────────────────
	const titleValid = $derived(title.trim().length > 0);
	const titleLengthValid = $derived(title.length <= TITLE_MAX);
	const descriptionValid = $derived(description.trim().length >= DESCRIPTION_MIN);
	const descriptionLengthValid = $derived(description.length <= DESCRIPTION_MAX);
	const rewardValid = $derived(rewardAmount > 0);
	const maxDeadlineMs = maxDeadlineDays * 24 * 60 * 60 * 1000;
	const deadlineInFuture = $derived(deadline === '' || new Date(deadline).getTime() > Date.now());
	const deadlineWithinMax = $derived(
		deadline === '' || new Date(deadline).getTime() <= Date.now() + maxDeadlineMs
	);
	const deadlineValid = $derived(deadlineInFuture && deadlineWithinMax);
	const feeValid = $derived(
		submissionFee === 0 || (submissionFee >= minFee && submissionFee <= maxFee)
	);
	const normalizedMintUrl = $derived(
		mintUrl.trim() === '' ? '' : normalizePublicHttpsUrl(mintUrl.trim())
	);
	const mintValid = $derived(mintUrl.trim() === '' || normalizedMintUrl !== null);

	const isValid = $derived(
		titleValid &&
			titleLengthValid &&
			descriptionValid &&
			descriptionLengthValid &&
			rewardValid &&
			deadlineValid &&
			feeValid &&
			mintValid &&
			!submitting &&
			!isRateLimited &&
			connectivity.online
	);

	// ── Tag management ──────────────────────────────────────────
	function addTag(value: string) {
		const trimmed = value.trim().toLowerCase();
		if (trimmed && !tags.includes(trimmed)) {
			tags = [...tags, trimmed];
		}
	}

	function addTagsFromInput() {
		const parts = tagInput
			.split(',')
			.map((t) => t.trim().toLowerCase())
			.filter(Boolean);
		for (const part of parts) {
			if (!tags.includes(part)) {
				tags = [...tags, part];
			}
		}
		tagInput = '';
	}

	function removeTag(tag: string) {
		tags = tags.filter((t) => t !== tag);
	}

	function handleTagKeydown(e: KeyboardEvent) {
		if (showAutocomplete && autocompleteResults.length > 0) {
			if (e.key === 'ArrowDown') {
				e.preventDefault();
				activeAutocompleteIndex =
					activeAutocompleteIndex >= autocompleteResults.length - 1
						? 0
						: activeAutocompleteIndex + 1;
				return;
			}
			if (e.key === 'ArrowUp') {
				e.preventDefault();
				activeAutocompleteIndex =
					activeAutocompleteIndex <= 0
						? autocompleteResults.length - 1
						: activeAutocompleteIndex - 1;
				return;
			}
			if (e.key === 'Escape') {
				e.preventDefault();
				showAutocomplete = false;
				activeAutocompleteIndex = -1;
				return;
			}
			if (e.key === 'Enter' && activeAutocompleteIndex >= 0) {
				const selected = autocompleteResults[activeAutocompleteIndex];
				if (selected) {
					e.preventDefault();
					selectAutocomplete(selected.tag);
					return;
				}
			}
		} else if (e.key === 'Escape' && showAutocomplete) {
			e.preventDefault();
			showAutocomplete = false;
			activeAutocompleteIndex = -1;
			return;
		}
		if (e.key === 'Enter' || e.key === ',') {
			e.preventDefault();
			addTagsFromInput();
		}
	}

	// ── Auto-tag suggestions ────────────────────────────────────
	let dismissedSuggestions = $state<Set<string>>(new Set());

	const filteredSuggestions = $derived.by(() => {
		const raw = suggestTags(title, description);
		return raw.filter((t) => !tags.includes(t) && !dismissedSuggestions.has(t));
	});

	function acceptSuggestion(tag: string) {
		addTag(tag);
	}

	function dismissSuggestion(tag: string) {
		dismissedSuggestions = new Set([...dismissedSuggestions, tag]);
	}

	// ── Community autocomplete ──────────────────────────────────
	const autocompleteResults = $derived.by(() => {
		const prefix = tagInput.trim();
		if (!prefix) return [];
		return getPopularTags(prefix, bountyList.items).filter((r) => !tags.includes(r.tag));
	});

	let showAutocomplete = $state(false);
	let activeAutocompleteIndex = $state(-1);

	$effect(() => {
		void autocompleteResults;
		void showAutocomplete;
		activeAutocompleteIndex = -1;
	});

	function selectAutocomplete(tag: string) {
		addTag(tag);
		tagInput = '';
		showAutocomplete = false;
		activeAutocompleteIndex = -1;
	}

	// ── d-tag generation ────────────────────────────────────────
	function generateDTag(title: string): string {
		const slug = title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '')
			.slice(0, 50);
		const bytes = crypto.getRandomValues(new Uint8Array(8));
		const suffix = Array.from(bytes)
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');
		return `${slug}-${suffix}`;
	}

	// ── Submit ──────────────────────────────────────────────────
	async function handleSubmit() {
		if (!isValid || !accountState.pubkey) return;

		// Rate limit check
		const rateCheck = rateLimiter.canPublish(BOUNTY_KIND);
		if (!rateCheck.allowed) {
			rateLimitRemaining = Math.ceil(rateCheck.remainingMs / 1000);
			toastStore.error(`Wait ${rateLimitRemaining}s before creating another bounty`);
			return;
		}

		submitting = true;

		try {
			const dTag = generateDTag(title);
			const deadlineUnix = deadline ? Math.floor(new Date(deadline).getTime() / 1000) : undefined;

			const template = bountyBlueprint({
				dTag,
				title: title.trim(),
				description: description.trim(),
				rewardAmount,
				tags: tags.length > 0 ? tags : undefined,
				deadline: deadlineUnix,
				mintUrl: normalizedMintUrl || undefined
			});

			const { broadcast } = await publishEvent(template);
			rateLimiter.recordPublish(BOUNTY_KIND, dTag);

			if (!broadcast.success) {
				toastStore.error(
					'Failed to publish to relays. Your bounty was saved locally but may not be visible to others.'
				);
				return;
			}

			toastStore.success('Bounty created!');

			const naddr = nip19.naddrEncode({
				identifier: dTag,
				pubkey: accountState.pubkey,
				kind: BOUNTY_KIND
			});
			goto(`/bounty/${naddr}`);
		} catch (err) {
			toastStore.error(err instanceof Error ? err.message : 'Failed to create bounty');
		} finally {
			submitting = false;
		}
	}
</script>

<form
	onsubmit={(e) => {
		e.preventDefault();
		handleSubmit();
	}}
	class="bounty-form space-y-6"
	aria-label="Create bounty form"
>
	<!-- Starter templates -->
	<section class="space-y-3 rounded-lg border border-border p-4" aria-labelledby="bounty-templates">
		<div class="space-y-1">
			<p class="text-xs font-medium uppercase tracking-wide text-primary">Starter templates</p>
			<h2 id="bounty-templates" class="text-base font-semibold text-foreground">
				Create a clearer bounty faster
			</h2>
			<p class="text-sm text-muted-foreground">
				Pick a template to prefill the title, description, and tags. Replace every bracketed
				placeholder like <span class="font-mono text-foreground">[this]</span> with your own details,
				then delete anything that does not apply before publishing.
			</p>
		</div>
		<div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
			{#each bountyTemplates as template (template.id)}
				<button
					type="button"
					onclick={() => applyTemplate(template)}
					class="cursor-pointer rounded-md border p-3 text-left transition-colors hover:border-primary/50 hover:bg-accent/40 {selectedTemplateId ===
					template.id
						? 'border-primary bg-accent/40'
						: 'border-border bg-background'}"
				>
					<span class="block text-sm font-medium text-foreground">{template.name}</span>
					<span class="mt-1 block text-xs leading-relaxed text-muted-foreground">
						{template.description}
					</span>
				</button>
			{/each}
		</div>
	</section>

	<!-- Title -->
	<div class="space-y-3">
		<div class="flex flex-col gap-1.5">
			<label for="bounty-title" class="text-sm font-medium text-foreground">
				Title <span class="text-destructive" aria-hidden="true">*</span>
			</label>
			<input
				id="bounty-title"
				type="text"
				bind:value={title}
				required
				maxlength={TITLE_MAX}
				placeholder="e.g. Build a Nostr relay in Rust"
				class="rounded-md border border-border bg-input dark:bg-input/30 px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-ring focus:ring-offset-1 focus:ring-offset-background focus:outline-none"
				aria-required="true"
				aria-invalid={title.length > 0 && (!titleValid || !titleLengthValid)}
				aria-describedby="bounty-title-count bounty-title-error"
			/>
			<div class="flex items-center justify-between">
				{#if !titleLengthValid}
					<p id="bounty-title-error" class="text-xs text-destructive" role="alert">
						Title must be {TITLE_MAX} characters or fewer.
					</p>
				{:else}
					<span></span>
				{/if}
				<p
					id="bounty-title-count"
					class="text-xs {!titleLengthValid
						? 'text-destructive font-medium'
						: 'text-muted-foreground'}"
					aria-live="polite"
				>
					{title.length}/{TITLE_MAX}
				</p>
			</div>
		</div>
	</div>

	<!-- Description -->
	<div class="space-y-3">
		<div class="flex flex-col gap-1.5">
			<label for="bounty-description" class="text-sm font-medium text-foreground">
				Description <span class="text-destructive" aria-hidden="true">*</span>
				<span class="ml-1 text-xs font-normal text-muted-foreground">Markdown</span>
			</label>
			{#key editorResetKey}
				<MarkdownEditor
					id="bounty-description"
					value={description}
					placeholder="What do you need built? Include clear requirements, technical details, and examples of success."
					maxlength={DESCRIPTION_MAX}
					onchange={(md) => (description = md)}
					ariaInvalid={description.length > 0 && (!descriptionLengthValid || !descriptionValid)}
					ariaDescribedby="bounty-description-error"
				/>
			{/key}
			<div class="flex items-center justify-between">
				{#if !descriptionLengthValid}
					<p id="bounty-description-error" class="text-xs text-destructive" role="alert">
						Description must be {DESCRIPTION_MAX.toLocaleString()} characters or fewer.
					</p>
				{:else if description.length > 0 && !descriptionValid}
					<p id="bounty-description-error" class="text-xs text-destructive" role="alert">
						Description must be at least {DESCRIPTION_MIN} characters.
					</p>
				{:else}
					<span></span>
				{/if}
			</div>
		</div>
	</div>

	<!-- Reward + Deadline row — side by side on lg -->
	<div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
		<!-- Reward Amount — takes 1 col -->
		<div class="space-y-3">
			<label for="bounty-reward" class="text-sm font-medium text-foreground">
				<Tooltip
					text="Satoshis (sats) are small units of Bitcoin. ~100K sats ≈ $50–100 USD at recent rates."
				>
					{#snippet children()}
						<span class="cursor-help border-b border-dotted border-muted-foreground"
							>Reward Amount</span
						>
					{/snippet}
				</Tooltip>
				<span class="text-destructive" aria-hidden="true">*</span>
			</label>
			<div class="relative">
				<span
					class="pointer-events-none absolute left-3 top-1/2 -translate-y-[55%] text-sm text-muted-foreground"
					aria-hidden="true"
				>
					{rewardInUsd ? '$' : '₿'}
				</span>
				{#if rewardInUsd}
					<input
						id="bounty-reward"
						type="number"
						value={rewardUsdInput}
						oninput={handleUsdInput}
						required
						min="0.01"
						step="0.01"
						placeholder="10.00"
						class="w-full rounded-md border border-border bg-input dark:bg-input/30 py-2 pl-8 pr-16 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-ring focus:ring-offset-1 focus:ring-offset-background focus:outline-none"
						aria-required="true"
						aria-invalid={rewardAmount !== 0 && !rewardValid}
						aria-describedby="bounty-reward-error"
					/>
				{:else}
					<input
						id="bounty-reward"
						type="number"
						value={rewardAmount || ''}
						oninput={(e) => {
							const v = parseInt((e.target as HTMLInputElement).value, 10);
							rewardAmount = isNaN(v) ? 0 : v;
						}}
						required
						min="1"
						step="1"
						placeholder="21,420"
						class="w-full rounded-md border border-border bg-input dark:bg-input/30 py-2 pl-8 pr-16 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-ring focus:ring-offset-1 focus:ring-offset-background focus:outline-none"
						aria-required="true"
						aria-invalid={rewardAmount !== 0 && !rewardValid}
						aria-describedby="bounty-reward-error"
					/>
				{/if}
				{#if btcPrice.priceUsd}
					<button
						type="button"
						onclick={toggleRewardCurrency}
						class="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded border border-border px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
						title="Toggle between USD and sats"
					>
						{rewardInUsd ? 'USD' : 'sats'}
					</button>
				{/if}
			</div>
			{#if satsEquivalent}
				<p class="text-xs text-muted-foreground">{satsEquivalent}</p>
			{/if}
			{#if usdEquivalent}
				<p class="text-xs text-muted-foreground">{usdEquivalent}</p>
			{/if}
			{#if rewardAmount !== 0 && !rewardValid}
				<p id="bounty-reward-error" class="text-xs text-destructive" role="alert">
					Reward must be greater than 0 sats.
				</p>
			{/if}
		</div>

		<!-- Deadline — takes 1 col -->
		<div class="space-y-3">
			<label for="bounty-deadline" class="text-sm font-medium text-foreground"> Deadline </label>
			<input
				id="bounty-deadline"
				type="datetime-local"
				bind:value={deadline}
				class="w-full rounded-md border border-border bg-input dark:bg-input/30 px-3 py-2 text-sm text-foreground focus:border-primary focus:ring-2 focus:ring-ring focus:ring-offset-1 focus:ring-offset-background focus:outline-none"
				aria-invalid={deadline.length > 0 && (!deadlineInFuture || !deadlineWithinMax)}
				aria-describedby="bounty-deadline-error bounty-deadline-help"
			/>
			{#if deadline && !deadlineInFuture}
				<p id="bounty-deadline-error" class="text-xs text-destructive" role="alert">
					Deadline must be in the future.
				</p>
			{:else if deadline && !deadlineWithinMax}
				<p id="bounty-deadline-error" class="text-xs text-destructive" role="alert">
					Deadline cannot exceed {maxDeadlineDays} days from now.
				</p>
			{/if}
			<p id="bounty-deadline-help" class="text-xs text-muted-foreground">
				Optional. Max {maxDeadlineDays} days.
			</p>
		</div>

		<!-- Tags — takes 1 col -->
		<div class="space-y-3">
			<label for="bounty-tags" class="text-sm font-medium text-foreground"> Tags </label>
			{#if tags.length > 0}
				<ul class="flex flex-wrap gap-1.5" aria-label="Selected tags">
					{#each tags as tag (tag)}
						<li>
							<span
								class="inline-flex items-center gap-1 rounded-full border border-muted-foreground bg-transparent px-2.5 py-0.5 text-xs text-muted-foreground"
							>
								{tag}
								<button
									type="button"
									onclick={() => removeTag(tag)}
									class="ml-0.5 cursor-pointer rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-destructive/20 hover:text-destructive focus-visible:ring-1 focus-visible:ring-ring"
									aria-label="Remove tag {tag}"
								>
									<svg
										xmlns="http://www.w3.org/2000/svg"
										viewBox="0 0 16 16"
										fill="currentColor"
										class="h-3 w-3"
										aria-hidden="true"
									>
										<path
											d="M5.28 4.22a.75.75 0 0 0-1.06 1.06L6.94 8l-2.72 2.72a.75.75 0 1 0 1.06 1.06L8 9.06l2.72 2.72a.75.75 0 1 0 1.06-1.06L9.06 8l2.72-2.72a.75.75 0 0 0-1.06-1.06L8 6.94 5.28 4.22Z"
										/>
									</svg>
								</button>
							</span>
						</li>
					{/each}
				</ul>
			{/if}
			<TagAutoSuggest
				suggestedTags={filteredSuggestions}
				onaccept={acceptSuggestion}
				ondismiss={dismissSuggestion}
			/>
			<div class="relative">
				<div class="flex gap-2">
					<input
						id="bounty-tags"
						type="text"
						bind:value={tagInput}
						onkeydown={handleTagKeydown}
						onfocus={() => (showAutocomplete = true)}
						onblur={() => setTimeout(() => (showAutocomplete = false), 150)}
						placeholder="e.g. bug fix, design, documentation"
						class="flex-1 rounded-md border border-border bg-input dark:bg-input/30 px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-ring focus:ring-offset-1 focus:ring-offset-background focus:outline-none"
						role="combobox"
						aria-expanded={showAutocomplete && autocompleteResults.length > 0}
						aria-controls="tag-autocomplete-list"
						aria-autocomplete="list"
						aria-activedescendant={activeAutocompleteIndex >= 0
							? `tag-option-${activeAutocompleteIndex}`
							: undefined}
					/>
					<button
						type="button"
						onclick={addTagsFromInput}
						disabled={!tagInput.trim()}
						class="cursor-pointer rounded-md border border-border bg-muted px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted/80 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
					>
						Add
					</button>
				</div>
				{#if showAutocomplete && autocompleteResults.length > 0}
					<ul
						id="tag-autocomplete-list"
						class="absolute z-10 mt-1 w-full rounded-md border border-border bg-card shadow-md"
						role="listbox"
						aria-label="Popular tags"
					>
						{#each autocompleteResults as result, i (result.tag)}
							<!-- svelte-ignore a11y_click_events_have_key_events -->
							<li
								id="tag-option-{i}"
								role="option"
								aria-selected={i === activeAutocompleteIndex}
								class="flex w-full cursor-pointer items-center justify-between px-3 py-2 text-sm text-foreground transition-colors hover:bg-muted {i ===
								activeAutocompleteIndex
									? 'bg-muted'
									: ''}"
								onmousedown={(e) => {
									e.preventDefault();
									selectAutocomplete(result.tag);
								}}
								onclick={() => selectAutocomplete(result.tag)}
							>
								<span>{result.tag}</span>
								<span class="text-xs text-muted-foreground">{result.count} bounties</span>
							</li>
						{/each}
					</ul>
				{/if}
			</div>
			<p class="text-xs text-muted-foreground">
				What kind of work is this? Comma-separated or press Enter.
			</p>
		</div>
	</div>

	<!-- Advanced Settings Toggle -->
	<button
		type="button"
		onclick={() => (showAdvanced = !showAdvanced)}
		aria-expanded={showAdvanced}
		class="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
	>
		<span class="transition-transform {showAdvanced ? 'rotate-90' : ''}" aria-hidden="true">▸</span>
		Advanced Settings
	</button>

	{#if showAdvanced}
		<!-- Advanced settings row — side by side on md+ -->
		<div class="grid grid-cols-1 gap-6 md:grid-cols-2">
			<!-- Submission Fee -->
			<div class="hidden" aria-hidden="true">
				<label for="bounty-fee" class="text-sm font-medium text-foreground">
					<Tooltip
						text="A small fee that builders pay to submit a solution. This prevents spam submissions on popular bounties."
					>
						{#snippet children()}
							<span class="cursor-help border-b border-dotted border-muted-foreground"
								>Submission Fee (sats)</span
							>
						{/snippet}
					</Tooltip>
				</label>
				<input
					id="bounty-fee"
					type="number"
					bind:value={submissionFee}
					disabled
					min="0"
					max={maxFee}
					step="1"
					placeholder="100"
					class="w-full rounded-md border border-border bg-input dark:bg-input/30 px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-ring focus:ring-offset-1 focus:ring-offset-background focus:outline-none"
				/>
				{#if submissionFee !== 0 && !feeValid}
					<p class="text-xs text-destructive" role="alert">
						Fee must be between {minFee} and {maxFee} sats.
					</p>
				{/if}
				{#if submissionFee >= 0 && submissionFee < SPAM_WARNING_THRESHOLD && feeValid}
					<p class="text-xs text-warning" role="status">
						Low fee — your bounty may attract spam submissions.
					</p>
				{/if}
				<p class="text-xs text-muted-foreground">
					Anti-spam fee ({minFee}–{maxFee} sats). Set to 0 for no fee.
				</p>
			</div>

			<!-- Mint URL -->
			<div class="space-y-3">
				<label for="bounty-mint" class="text-sm font-medium text-foreground">
					<Tooltip
						text="A Cashu mint holds Bitcoin in escrow for your bounty. Think of it as the payment processor. The default works great for most users."
					>
						{#snippet children()}
							<span class="cursor-help border-b border-dotted border-muted-foreground"
								>Cashu Mint URL</span
							>
						{/snippet}
					</Tooltip>
				</label>
				<input
					id="bounty-mint"
					type="url"
					bind:value={mintUrl}
					placeholder={config.payments.defaultMint}
					aria-invalid={mintUrl.trim().length > 0 && !mintValid}
					aria-describedby="bounty-mint-error bounty-mint-help"
					class="w-full rounded-md border border-border bg-input dark:bg-input/30 px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-ring focus:ring-offset-1 focus:ring-offset-background focus:outline-none"
				/>
				{#if mintUrl.trim().length > 0 && !mintValid}
					<p id="bounty-mint-error" class="text-xs text-destructive" role="alert">
						Mint URL must be a valid public https:// URL.
					</p>
				{/if}
				<p id="bounty-mint-help" class="text-xs text-muted-foreground">
					Leave blank to use the default mint.
				</p>
			</div>
		</div>
	{/if}

	<!-- Submit -->
	<div class="flex items-center justify-end gap-3 pt-2">
		<button
			type="submit"
			disabled={!isValid}
			class="inline-flex cursor-pointer items-center gap-2 rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50"
			aria-busy={submitting}
		>
			{#if submitting}
				<svg
					class="h-4 w-4 animate-spin"
					xmlns="http://www.w3.org/2000/svg"
					fill="none"
					viewBox="0 0 24 24"
					aria-hidden="true"
				>
					<circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"
					></circle>
					<path
						class="opacity-75"
						fill="currentColor"
						d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
					></path>
				</svg>
				Publishing...
			{:else if isRateLimited}
				Wait {rateLimitRemaining}s
			{:else}
				Create Bounty
			{/if}
		</button>

		{#if !connectivity.online}
			<p class="text-xs text-warning" role="alert">Offline — cannot publish</p>
		{:else if !isValid && (title || description || rewardAmount)}
			<p class="text-xs text-muted-foreground">
				{#if !titleValid}
					Title is required.
				{:else if !titleLengthValid}
					Title exceeds {TITLE_MAX} characters.
				{:else if !descriptionValid}
					Description must be at least {DESCRIPTION_MIN} characters.
				{:else if !descriptionLengthValid}
					Description exceeds {DESCRIPTION_MAX.toLocaleString()} characters.
				{:else if !rewardValid}
					Reward must be greater than 0.
				{:else if !deadlineInFuture}
					Deadline must be in the future.
				{:else if !deadlineWithinMax}
					Deadline cannot exceed {maxDeadlineDays} days.
				{:else if !feeValid}
					Fee must be {minFee}–{maxFee} sats.
				{:else if !mintValid}
					Mint URL must be a valid public https:// URL.
				{:else if isRateLimited}
					Please wait {rateLimitRemaining}s before creating another bounty.
				{/if}
			</p>
		{/if}
	</div>
</form>

<style>
	/* Fix calendar/date picker icon color for light mode.
	 * The browser-native icon is white by default — invisible on light backgrounds.
	 * In dark mode the icon inherits the default white, which works fine. */
	:global(.light)
		.bounty-form
		:global(input[type='datetime-local'])::-webkit-calendar-picker-indicator {
		filter: invert(0.3);
	}
</style>
