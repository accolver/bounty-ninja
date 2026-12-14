import { env } from '$env/dynamic/public';
import { config } from '$lib/config';
import { isValidRelayUrl } from '$lib/utils/relay-validation';
import { getScopedSettingsKey } from '$lib/utils/settings-scope';

function normalizeRelayList(
	relays: string[],
	options: { allowPrivate?: boolean; allowInsecureLocal?: boolean } = {}
): string[] {
	const normalized: string[] = [];
	for (const url of relays) {
		const result = isValidRelayUrl(url, options);
		if (result.valid && result.normalized) normalized.push(result.normalized);
	}
	return [...new Set(normalized)];
}

export function isLoopbackApp(): boolean {
	if (typeof window === 'undefined') return false;
	return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(
		window.location.hostname.toLowerCase()
	);
}

/**
 * Returns all relay WebSocket URLs the app should connect to.
 * Checks account-scoped localStorage settings for the active authenticated user first,
 * then falls back to PUBLIC_DEFAULT_RELAYS env var.
 */
export function getDefaultRelays(): string[] {
	const allowLocalRelays = isLoopbackApp();

	// Check active authenticated account's saved settings only (never unscoped settings)
	try {
		const scopedKey = getScopedSettingsKey();
		if (scopedKey && typeof localStorage !== 'undefined') {
			const raw = localStorage.getItem(scopedKey);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed.relays) && parsed.relays.length > 0) {
					const validRelays = normalizeRelayList(
						parsed.relays.filter((url: unknown): url is string => typeof url === 'string'),
						{ allowPrivate: allowLocalRelays, allowInsecureLocal: allowLocalRelays }
					);
					const minRelays = allowLocalRelays ? 1 : config.nostr.minFinancialEoseRelays;
					if (validRelays.length >= minRelays) return validRelays;
				}
			}
		}
	} catch {
		/* ignore */
	}

	// Fall back to env defaults
	const raw = env.PUBLIC_DEFAULT_RELAYS ?? config.nostr.defaultRelays.join(',');
	const relayOptions = { allowPrivate: allowLocalRelays, allowInsecureLocal: allowLocalRelays };
	const relays = normalizeRelayList(
		raw
			.split(',')
			.map((url) => url.trim())
			.filter(Boolean),
		relayOptions
	);

	// Include local dev relay if configured (e.g., ws://localhost:10547)
	const local = env.PUBLIC_LOCAL_RELAY;
	if (local) {
		const validated = isValidRelayUrl(local, relayOptions);
		if (validated.valid && validated.normalized && !relays.includes(validated.normalized)) {
			relays.push(validated.normalized);
		}
	}

	return relays;
}

/** Returns the default Cashu mint URL */
export function getDefaultMint(): string {
	return env.PUBLIC_DEFAULT_MINT ?? config.payments.defaultMint;
}

/** Payment writes fail closed unless a reviewed build explicitly enables them. */
export function arePaymentWritesEnabled(): boolean {
	const configured = env.PUBLIC_PAYMENT_WRITES_ENABLED;
	if (configured === undefined) return config.payments.writesEnabled;
	return configured.trim().toLowerCase() === 'true';
}

/** Defense-in-depth guard for mint and financial publication boundaries. */
export function assertPaymentWritesEnabled(): void {
	if (!arePaymentWritesEnabled()) {
		throw new Error('Payment writes are disabled in this build');
	}
}

/** Returns the application display name */
export function getAppName(): string {
	return env.PUBLIC_APP_NAME ?? config.app.nameCaps;
}

/** Returns the application URL */
export function getAppUrl(): string {
	return env.PUBLIC_APP_URL ?? config.app.url;
}

/** Returns the minimum submission fee in sats */
export function getMinSubmissionFee(): number {
	return parseInt(env.PUBLIC_MIN_SUBMISSION_FEE ?? String(config.payments.minSubmissionFee), 10);
}

/** Returns the maximum submission fee in sats */
export function getMaxSubmissionFee(): number {
	return parseInt(env.PUBLIC_MAX_SUBMISSION_FEE ?? String(config.payments.maxSubmissionFee), 10);
}

/** Returns the vote quorum threshold as a fraction (0–1) */
export function getVoteQuorumFraction(): number {
	const percent = parseInt(
		env.PUBLIC_VOTE_QUORUM_PERCENT ?? String(config.payments.voteQuorumPercent),
		10
	);
	const clamped = Math.max(1, Math.min(100, Number.isNaN(percent) ? 66 : percent));
	return clamped / 100;
}

/** Returns the maximum deadline duration in days */
export function getMaxDeadlineDays(): number {
	const days = parseInt(
		env.PUBLIC_MAX_DEADLINE_DAYS ?? String(config.payments.maxDeadlineDays),
		10
	);
	return Math.max(1, Number.isNaN(days) ? 365 : days);
}

/** Returns the NIP-50 search relay URL */
export function getSearchRelay(): string {
	return env.PUBLIC_SEARCH_RELAY ?? config.nostr.searchRelay;
}
