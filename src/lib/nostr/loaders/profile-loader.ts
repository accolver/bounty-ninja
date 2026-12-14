import { loadProfile } from '$lib/nostr/profile-cache';

/**
 * Create a loader that loads profile metadata events (Kind 0) for specific pubkeys.
 * Uses the profile cache for deduplication, batching, and stale-while-revalidate.
 *
 * Cache-first: returns cached profiles instantly, revalidates stale ones in background.
 * Batch: groups multiple pubkeys into a single REQ filter.
 */
export function createProfileLoader(pubkeys: string[]): { unsubscribe(): void } {
	if (pubkeys.length === 0) {
		return { unsubscribe() {} };
	}

	const controller = new AbortController();

	// Kick off coalesced async IDB loads for any profiles not in memory
	for (const pk of pubkeys) {
		void loadProfile(pk, controller.signal);
	}

	// Aborting cancels queued L2 lookups when components unmount before flush.
	return {
		unsubscribe() {
			controller.abort();
		}
	};
}
