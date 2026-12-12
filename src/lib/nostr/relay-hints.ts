import { config } from '$lib/config';
import { isValidRelayUrl } from '$lib/utils/relay-validation';

function normalizeRelayUrl(value: string, allowLocalInsecure: boolean): string | null {
	const result = isValidRelayUrl(value, {
		allowPrivate: allowLocalInsecure,
		allowInsecureLocal: allowLocalInsecure
	});
	if (!result.valid || !result.normalized) return null;
	return result.normalized.replace(/\/+$/, '');
}

/** Use configured relays only. Untrusted naddr hints must never create connections implicitly. */
export function mergeRelayHints(
	configured: readonly string[],
	hints: readonly string[],
	maxHints = config.nostr.maxRelayHints,
	maxConnections = config.nostr.maxRelayConnections
): string[] {
	const merged: string[] = [];
	const seen = new Set<string>();
	for (const relay of configured) {
		const normalized = normalizeRelayUrl(relay, true);
		if (!normalized || seen.has(normalized) || merged.length >= maxConnections) continue;
		seen.add(normalized);
		merged.push(normalized);
	}

	let acceptedHints = 0;
	for (const hint of hints) {
		if (acceptedHints >= maxHints || merged.length >= maxConnections) break;
		if (!isValidRelayUrl(hint).valid) continue;
		const normalized = normalizeRelayUrl(hint, false);
		if (!normalized || !seen.has(normalized)) continue;
		acceptedHints++;
	}
	return merged;
}
