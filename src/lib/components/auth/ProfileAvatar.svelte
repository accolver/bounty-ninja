<script lang="ts">
	import type { Subscription } from 'rxjs';
	import type { NostrEvent } from 'nostr-tools';
	import { nip19 } from 'nostr-tools';
	import { eventStore } from '$lib/nostr/event-store';
	import { safeEventUrl } from '$lib/utils/safe-event-url';

	const {
		pubkey,
		size = 'md',
		allowRemoteImage = false
	}: {
		pubkey: string;
		size?: 'sm' | 'md' | 'lg' | 'xl';
		allowRemoteImage?: boolean;
	} = $props();

	const sizeClasses: Record<string, string> = {
		sm: 'h-6 w-6 text-[10px]',
		md: 'h-8 w-8 text-xs',
		lg: 'h-12 w-12 text-sm',
		xl: 'h-16 w-16 text-2xl'
	};

	/** Reactive profile state updated via RxJS subscription */
	let profile = $state<{ picture?: string; name?: string; display_name?: string } | null>(null);
	let imgError = $state(false);

	/** Subscribe to EventStore's replaceable observable for Kind 0 */
	$effect(() => {
		const targetPubkey = pubkey;
		profile = null;
		imgError = false;
		let sub: Subscription | undefined;

		sub = eventStore.replaceable(0, targetPubkey).subscribe((event: NostrEvent | undefined) => {
			imgError = false;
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
					picture: typeof record.picture === 'string' ? record.picture : undefined,
					name: typeof record.name === 'string' ? record.name : undefined,
					display_name: typeof record.display_name === 'string' ? record.display_name : undefined
				};
			} catch {
				profile = null;
			}
		});

		return () => sub?.unsubscribe();
	});

	const pictureUrl = $derived(safeEventUrl(profile?.picture, 'image'));
	const displayName = $derived(profile?.display_name ?? profile?.name ?? null);

	/**
	 * Generate a deterministic background color from a hex pubkey.
	 * Uses the first 6 hex chars as an HSL hue seed for consistent,
	 * visually distinct colors.
	 */
	const fallbackColor = $derived.by(() => {
		const hash = parseInt(pubkey.slice(0, 8), 16);
		const hue = hash % 360;
		return `hsl(${hue}, 65%, 20%)`;
	});

	/**
	 * First 2 characters after "npub1" prefix as a visual identicon label.
	 * e.g. npub1foobar → "fo"
	 */
	const initials = $derived.by(() => {
		try {
			const npub = nip19.npubEncode(pubkey);
			return npub.slice(5, 7).toUpperCase(); // skip "npub1"
		} catch {
			return pubkey.slice(0, 2).toUpperCase();
		}
	});

	function handleImgError() {
		imgError = true;
	}

	const showImage = $derived(allowRemoteImage && pictureUrl !== null && !imgError);
	const altText = $derived(
		displayName ? `${displayName}'s avatar` : `Avatar for ${pubkey.slice(0, 8)}`
	);
</script>

{#if showImage}
	<img
		src={pictureUrl}
		alt={altText}
		class="shrink-0 rounded-full border border-border object-cover {sizeClasses[size]}"
		onerror={handleImgError}
		loading="lazy"
		decoding="async"
		referrerpolicy="no-referrer"
	/>
{:else}
	<div
		class="inline-flex shrink-0 items-center justify-center rounded-full border border-border font-mono font-bold text-primary-foreground select-none dark:text-foreground {sizeClasses[
			size
		]}"
		style:background-color={fallbackColor}
		role="img"
		aria-label={altText}
	>
		{initials}
	</div>
{/if}
