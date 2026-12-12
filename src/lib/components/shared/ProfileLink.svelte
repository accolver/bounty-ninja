<script lang="ts">
	import type { Subscription } from 'rxjs';
	import type { NostrEvent } from 'nostr-tools';
	import { nip19 } from 'nostr-tools';
	import { eventStore } from '$lib/nostr/event-store';
	import { createProfileLoader } from '$lib/nostr/loaders/profile-loader';
	import ProfileAvatar from '$lib/components/auth/ProfileAvatar.svelte';
	import CredibilityBadge from '$lib/components/reputation/CredibilityBadge.svelte';
	import { formatNpub } from '$lib/utils/format';

	const {
		pubkey,
		size = 'sm',
		showAvatar = true,
		showReputation = true
	}: {
		/** Hex-encoded Nostr public key */
		pubkey: string;
		/** Avatar size */
		size?: 'sm' | 'md' | 'lg' | 'xl';
		/** Whether to show the avatar circle (default: true) */
		showAvatar?: boolean;
		/** Whether to show credibility badge (default: true) */
		showReputation?: boolean;
	} = $props();

	const npub = $derived(nip19.npubEncode(pubkey));

	// ── Load profile from relays ────────────────────────────────
	$effect(() => {
		const loader = createProfileLoader([pubkey]);
		return () => loader.unsubscribe();
	});

	// ── Read display name reactively from EventStore ────────────
	let profile = $state<{ name?: string; display_name?: string } | null>(null);

	$effect(() => {
		const targetPubkey = pubkey;
		profile = null;
		let sub: Subscription | undefined;

		sub = eventStore.replaceable(0, targetPubkey).subscribe((event: NostrEvent | undefined) => {
			if (!event?.content) {
				profile = null;
				return;
			}
			try {
				const parsed: unknown = JSON.parse(event.content);
				if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
					profile = null;
					return;
				}
				const record = parsed as Record<string, unknown>;
				profile = {
					name: typeof record.name === 'string' ? record.name : undefined,
					display_name: typeof record.display_name === 'string' ? record.display_name : undefined
				};
			} catch {
				profile = null;
			}
		});

		return () => sub?.unsubscribe();
	});

	const displayName = $derived(profile?.display_name ?? profile?.name ?? null);
	const label = $derived(displayName ?? formatNpub(npub));
</script>

<span class="inline-flex items-center gap-1.5">
	<a
		href="/profile/{npub}"
		class="inline-flex items-center gap-1.5 font-medium text-foreground hover:text-primary transition-colors hover:underline hover:cursor-pointer focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
		aria-label="Profile: {label}"
	>
		{#if showAvatar}
			<ProfileAvatar {pubkey} {size} />
		{/if}
		<span>{label}</span>
	</a>
	{#if showReputation}
		<CredibilityBadge {pubkey} />
	{/if}
</span>
