<script lang="ts">
	import { config } from '$lib/config';
	import { getScopedSettingsKey } from '$lib/utils/settings-scope';
	import { accountState } from '$lib/nostr/account.svelte';
	import LoginButton from '$lib/components/auth/LoginButton.svelte';
	import ErrorBoundary from '$lib/components/shared/ErrorBoundary.svelte';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { toastStore } from '$lib/stores/toast.svelte';
	import { errorMonitor } from '$lib/stores/error-monitor.svelte';
	import { cacheMonitor } from '$lib/nostr/cache-monitor.svelte';
	import { currencyStore } from '$lib/stores/currency.svelte';
	import { btcPrice } from '$lib/services/btc-price.svelte';
	import { getDefaultRelays, getDefaultMint } from '$lib/utils/env';
	import { isValidRelayUrl } from '$lib/utils/relay-validation';
	import { normalizePublicHttpsUrl } from '$lib/utils/network-policy';
	import { pool } from '$lib/nostr/relay-pool';
	import { onMount } from 'svelte';
	import { createDiagnosticExport } from '$lib/diagnostics';
	import {
		loadCacheLimits,
		saveCacheLimits as persistCacheLimits,
		getSavedEvictionConfig
	} from '$lib/nostr/cache-settings';
	import { scheduleEviction } from '$lib/nostr/cache-eviction';

	/** Load account-scoped settings from localStorage with safe shape validation and fallback */
	function loadSettings(pubkey = accountState.pubkey): { relays: string[]; mint: string } {
		const fallback = { relays: getDefaultRelays(), mint: getDefaultMint() };
		try {
			const key = getScopedSettingsKey(pubkey);
			if (!key) return fallback;
			const raw = localStorage.getItem(key);
			if (!raw) return fallback;
			const parsed: unknown = JSON.parse(raw);
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				return fallback;
			}
			const record = parsed as Record<string, unknown>;
			const relays = Array.isArray(record.relays)
				? record.relays.filter(
						(item): item is string => typeof item === 'string' && isValidRelayUrl(item).valid
					)
				: fallback.relays;
			const normalizedMint =
				typeof record.mint === 'string' ? normalizePublicHttpsUrl(record.mint) : null;
			return {
				relays: relays.length > 0 ? relays : fallback.relays,
				mint: normalizedMint ?? fallback.mint
			};
		} catch {
			/* ignore parse errors */
		}
		return fallback;
	}

	/** Persist account-scoped settings to localStorage */
	function saveSettings(next: { relays: string[]; mint: string }) {
		if (!accountState.isAuthenticated || !accountState.pubkey) return;
		const key = getScopedSettingsKey(accountState.pubkey);
		if (!key) return;
		try {
			localStorage.setItem(key, JSON.stringify(next));
		} catch {
			toastStore.error('Settings could not be saved — storage full');
		}
	}

	let settings = $state(loadSettings());

	$effect(() => {
		const pubkey = accountState.isAuthenticated ? accountState.pubkey : null;
		settings = loadSettings(pubkey);
	});
	let newRelay = $state('');
	let relayError = $state<string | null>(null);
	let mintError = $state<string | null>(null);

	let cacheLimits = $state(loadCacheLimits());
	let clearingCache = $state(false);
	let errorLogOpen = $state(false);
	let showAdvancedCache = $state(false);

	onMount(() => {
		cacheMonitor.startMonitoring(30_000);
		return () => {
			cacheMonitor.stopMonitoring();
		};
	});

	function saveCacheLimits() {
		try {
			persistCacheLimits(cacheLimits);
			void scheduleEviction(
				accountState.pubkey ?? accountState.rememberedPubkey,
				getSavedEvictionConfig()
			);
			toastStore.success('Cache limits saved');
		} catch {
			toastStore.error('Cache limits could not be saved — storage full');
		}
	}

	async function clearCache() {
		clearingCache = true;
		try {
			const { clearEventCache } = await import('$lib/nostr/cache');
			await clearEventCache();
			await cacheMonitor.refresh();
			toastStore.success('Cache cleared successfully');
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			toastStore.error(`Failed to clear cache: ${message}`);
		} finally {
			clearingCache = false;
		}
	}

	function addRelay() {
		const validation = isValidRelayUrl(newRelay);
		if (!validation.valid || !validation.normalized) {
			relayError = validation.error ?? 'Invalid relay URL';
			return;
		}
		const url = validation.normalized;
		if (settings.relays.includes(url)) {
			relayError = 'This relay is already in your list';
			return;
		}
		settings.relays = [...settings.relays, url];
		saveSettings(settings);
		// Add to live pool immediately
		pool.relay(url);
		newRelay = '';
		relayError = null;
		toastStore.success('Relay added');
	}

	function removeRelay(url: string) {
		if (settings.relays.length <= config.nostr.minFinancialEoseRelays) {
			toastStore.error(
				`At least ${config.nostr.minFinancialEoseRelays} relays are required for financial verification`
			);
			return;
		}
		settings.relays = settings.relays.filter((r: string) => r !== url);
		saveSettings(settings);
		toastStore.success('Relay removed — reconnecting…');
		// Reload to cleanly reinitialize the pool with updated relay list
		setTimeout(() => window.location.reload(), 300);
	}

	function updateMint() {
		const normalized = normalizePublicHttpsUrl(settings.mint);
		if (!normalized) {
			mintError = 'Mint URL must be a valid public https:// URL';
			return;
		}
		mintError = null;
		settings.mint = normalized;
		saveSettings(settings);
		toastStore.success('Preferred mint updated');
	}

	function resetMint() {
		mintError = null;
		settings.mint = getDefaultMint();
		saveSettings(settings);
		toastStore.success('Mint reset to default');
	}

	async function exportDiagnostics() {
		let releaseId = 'development';
		try {
			const response = await fetch('/release.json', { cache: 'no-store' });
			if (response.ok) releaseId = String((await response.json()).commit ?? 'development');
		} catch {
			// Local and preview builds may not include release metadata.
		}
		const diagnostics = createDiagnosticExport(errorMonitor.entries, {
			releaseId,
			pathname: window.location.pathname,
			userAgent: navigator.userAgent
		});
		const blob = new Blob([JSON.stringify(diagnostics, null, 2)], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = `bounty-ninja-diagnostics-${Date.now()}.json`;
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
		toastStore.success('Privacy-scrubbed diagnostics exported');
	}
</script>

<svelte:head>
	<title>Settings — {config.app.nameCaps}</title>
</svelte:head>

<ErrorBoundary>
	{#if !accountState.isAuthenticated}
		<section class="mx-auto max-w-lg space-y-4 py-12 text-center">
			<h1 class="text-2xl font-bold text-foreground">Settings</h1>
			<p class="text-muted-foreground">Sign in with a Nostr extension to manage your settings.</p>
			<LoginButton />
		</section>
	{:else}
		<section class="mx-auto max-w-5xl space-y-6">
			<h1 class="text-2xl font-bold text-foreground">Settings</h1>

			<!-- Top row: Relays + Cashu Mint side by side -->
			<div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
				<!-- Relay Management — takes 2 cols on desktop -->
				<div class="border-t border-border pt-5 space-y-3 lg:col-span-2">
					<h2 class="text-lg font-semibold text-foreground">Relay Management</h2>
					<p class="text-xs text-muted-foreground">
						Relays are servers that store and forward your bounties. More relays = better
						availability and redundancy.
					</p>
					<ul class="space-y-0" aria-label="Configured relays">
						{#each settings.relays as relay}
							<li class="flex items-center justify-between gap-2 py-2 border-b border-border px-3">
								<span class="truncate font-mono text-sm text-foreground">{relay}</span>
								<Button
									variant="ghost"
									size="sm"
									onclick={() => removeRelay(relay)}
									class="shrink-0 text-destructive hover:text-destructive"
								>
									Remove
								</Button>
							</li>
						{/each}
					</ul>
					<div class="flex items-start gap-2">
						<div class="flex-1">
							<label for="new-relay" class="sr-only">New relay WebSocket URL</label>
							<Input
								id="new-relay"
								bind:value={newRelay}
								placeholder="wss://relay.example.com — find relays at nostr.watch"
								onkeydown={(e: KeyboardEvent) => {
									if (e.key === 'Enter') {
										e.preventDefault();
										addRelay();
									}
								}}
								aria-invalid={relayError !== null}
								aria-describedby={relayError ? 'new-relay-error' : undefined}
							/>
							{#if relayError}
								<p id="new-relay-error" class="mt-1 text-xs text-destructive" role="alert">
									{relayError}
								</p>
							{/if}
						</div>
						<Button onclick={addRelay}>Add Relay</Button>
					</div>
				</div>

				<!-- Right column: Cashu Mint + Currency Display stacked -->
				<div class="space-y-6">
					<!-- Cashu Mint Selection -->
					<div class="border-t border-border pt-5 space-y-3">
						<h2 class="text-lg font-semibold text-foreground">Cashu Mint</h2>
						<p class="text-xs text-muted-foreground">
							Payment verification currently uses the configured default mint ({getDefaultMint()}).
						</p>
						<label for="preferred-mint" class="sr-only">Preferred Cashu mint URL</label>
						<Input
							id="preferred-mint"
							bind:value={settings.mint}
							placeholder="https://mint.example.com"
							onblur={updateMint}
							aria-invalid={mintError !== null}
							aria-describedby={mintError ? 'preferred-mint-error' : undefined}
						/>
						{#if mintError}
							<p id="preferred-mint-error" class="text-xs text-destructive" role="alert">
								{mintError}
							</p>
						{/if}
						<div class="flex items-center justify-between">
							<p class="truncate text-xs text-muted-foreground">Default: {getDefaultMint()}</p>
							<Button variant="outline" size="sm" onclick={resetMint}>Reset</Button>
						</div>
					</div>

					<!-- Currency Display Preference -->
					<div class="border-t border-border pt-5 space-y-3">
						<h2 class="text-lg font-semibold text-foreground">Currency Display</h2>
						<p class="text-xs text-muted-foreground">
							Choose how bounty amounts are shown. You can also click any amount in the app to
							toggle.
						</p>
						<div class="flex gap-2">
							<button
								type="button"
								onclick={() => currencyStore.set('usd')}
								class="flex-1 cursor-pointer rounded-md border px-3 py-2 text-sm font-medium transition-colors {currencyStore.isUsd
									? 'border-primary bg-primary/10 text-primary'
									: 'border-border bg-background text-muted-foreground hover:border-foreground/20 hover:text-foreground'}"
							>
								USD ($)
							</button>
							<button
								type="button"
								onclick={() => currencyStore.set('sats')}
								class="flex-1 cursor-pointer rounded-md border px-3 py-2 text-sm font-medium transition-colors {currencyStore.isSats
									? 'border-primary bg-primary/10 text-primary'
									: 'border-border bg-background text-muted-foreground hover:border-foreground/20 hover:text-foreground'}"
							>
								Sats
							</button>
						</div>
						{#if currencyStore.isUsd}
							<p class="text-xs text-muted-foreground">
								{#if btcPrice.priceUsd}
									BTC price: ${btcPrice.priceUsd.toLocaleString(undefined, {
										minimumFractionDigits: 2,
										maximumFractionDigits: 2
									})}
									<span class="text-muted-foreground">
										via {btcPrice.source}
										{#if !btcPrice.isFresh}(stale){/if}
									</span>
								{:else if btcPrice.loading}
									Fetching BTC price...
								{:else if btcPrice.error}
									{btcPrice.error} — amounts shown in sats
								{/if}
							</p>
						{/if}
					</div>
				</div>
			</div>

			<!-- Bottom row: Cache Management + Error Log side by side -->
			<div class="grid grid-cols-1 gap-6 md:grid-cols-2">
				<!-- Cache Management -->
				<div class="border-t border-border pt-5 space-y-4">
					<h2 class="text-lg font-semibold text-foreground">Cache Management</h2>
					<p class="text-xs text-muted-foreground">
						Cached data speeds up loading. Clear the cache if you're seeing outdated information.
					</p>

					<!-- Cache Statistics -->
					<div class="flex gap-x-8 gap-y-4 flex-wrap">
						<div>
							<p class="text-xs text-muted-foreground">Cached Events</p>
							<p class="text-lg font-semibold text-foreground">
								{cacheMonitor.eventCount.toLocaleString()}
							</p>
						</div>
						<div>
							<p class="text-xs text-muted-foreground">Estimated Size</p>
							<p class="text-lg font-semibold text-foreground">
								{cacheMonitor.estimatedSizeFormatted}
							</p>
						</div>
					</div>

					<!-- Cache Limits (Advanced) -->
					<button
						type="button"
						onclick={() => (showAdvancedCache = !showAdvancedCache)}
						aria-expanded={showAdvancedCache}
						class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
					>
						<span
							class="transition-transform {showAdvancedCache ? 'rotate-90' : ''}"
							aria-hidden="true">▸</span
						>
						Advanced limits
					</button>
					{#if showAdvancedCache}
						<div class="grid grid-cols-2 gap-3">
							<div class="flex items-center gap-2">
								<label for="max-events" class="shrink-0 text-sm text-muted-foreground">
									Max events
								</label>
								<Input
									id="max-events"
									type="number"
									min={1000}
									max={100000}
									step={1000}
									bind:value={cacheLimits.maxEvents}
									onblur={saveCacheLimits}
								/>
							</div>
							<div class="flex items-center gap-2">
								<label for="max-age-days" class="shrink-0 text-sm text-muted-foreground">
									Max age (days)
								</label>
								<Input
									id="max-age-days"
									type="number"
									min={1}
									max={365}
									step={1}
									bind:value={cacheLimits.maxAgeDays}
									onblur={saveCacheLimits}
								/>
							</div>
						</div>
					{/if}

					<!-- Clear Cache -->
					<div class="flex items-center gap-3 border-t border-border pt-3">
						<Button variant="destructive" size="sm" onclick={clearCache} disabled={clearingCache}>
							{clearingCache ? 'Clearing…' : 'Clear Cache'}
						</Button>
						<p class="text-xs text-muted-foreground">
							Removes all cached events. Data re-fetched from relays.
						</p>
					</div>
				</div>

				<!-- Error Log (only visible when errors exist) -->
				{#if errorMonitor.hasErrors}
					<div class="border-t border-border pt-5 space-y-4">
						<div class="flex items-center justify-between">
							<button
								onclick={() => (errorLogOpen = !errorLogOpen)}
								class="flex cursor-pointer items-center gap-2 text-lg font-semibold text-foreground transition"
								aria-expanded={errorLogOpen}
								aria-controls="error-log-list"
							>
								<span
									class="inline-block transition-transform {errorLogOpen ? 'rotate-90' : ''}"
									aria-hidden="true">&#9654;</span
								>
								Error Log ({errorMonitor.count})
							</button>
							<div class="flex items-center gap-2">
								<Button variant="outline" size="sm" onclick={exportDiagnostics}>Export</Button>
								<Button
									variant="ghost"
									size="sm"
									onclick={() => {
										errorMonitor.clear();
										toastStore.success('Error log cleared');
									}}
									class="text-destructive hover:text-destructive"
								>
									Clear
								</Button>
							</div>
						</div>

						{#if errorLogOpen}
							<ul
								id="error-log-list"
								class="max-h-64 space-y-2 overflow-y-auto"
								aria-label="Captured errors"
							>
								{#each errorMonitor.entries as entry}
									<li class="py-2 border-b border-border">
										<div class="flex items-start justify-between gap-2">
											<span
												class="inline-block rounded px-1.5 py-0.5 text-xs font-medium {entry.type ===
												'error'
													? 'bg-destructive/20 text-destructive'
													: entry.type === 'unhandled-rejection'
														? 'bg-warning/20 text-warning'
														: 'bg-muted text-muted-foreground'}"
											>
												{entry.type}
											</span>
											<time
												class="shrink-0 text-xs text-muted-foreground"
												datetime={new Date(entry.timestamp).toISOString()}
											>
												{new Date(entry.timestamp).toLocaleTimeString()}
											</time>
										</div>
										<p class="mt-1 break-all font-mono text-xs text-foreground">
											{entry.message}
										</p>
										{#if entry.stack}
											<details class="mt-1">
												<summary
													class="cursor-pointer text-xs text-muted-foreground transition-colors hover:text-foreground"
												>
													Stack trace
												</summary>
												<pre
													class="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-background p-2 text-xs text-muted-foreground">{entry.stack}</pre>
											</details>
										{/if}
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				{/if}
			</div>
		</section>
	{/if}
</ErrorBoundary>
