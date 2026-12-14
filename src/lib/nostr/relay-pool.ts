import { RelayPool } from 'applesauce-relay';
import { getDefaultRelays } from '$lib/utils/env';
import { isValidRelayUrl } from '$lib/utils/relay-validation';
import { ingestEvent } from './event-ingestion';
import type { NostrEvent } from 'nostr-tools';
import { normalizeURL } from 'applesauce-core/helpers/url';
import { FinancialRelay } from './financial-relay';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(): boolean {
	return (
		typeof window !== 'undefined' &&
		typeof window.location?.hostname === 'string' &&
		LOOPBACK_HOSTS.has(window.location.hostname)
	);
}

class FinancialRelayPool extends RelayPool {
	override relay(url: string): FinancialRelay {
		const isLoopback = isLoopbackHost();
		const validation = isValidRelayUrl(url, {
			allowPrivate: isLoopback,
			allowInsecureLocal: isLoopback
		});
		if (!validation.valid) {
			throw new Error(validation.error ?? 'Invalid relay URL');
		}
		url = normalizeURL(url);
		const existing = this.relays.get(url);
		if (existing) return existing as FinancialRelay;
		const relay = new FinancialRelay(url, this.options);
		this.relays.set(url, relay);
		this.relays$.next(this.relays);
		return relay;
	}

	/** Evict transport-exhausted FinancialRelay singletons so user-initiated retry can recover. */
	resetExhaustedRelays(): number {
		let removed = 0;
		for (const [url, relay] of [...this.relays.entries()]) {
			if (relay instanceof FinancialRelay && relay.transportExhausted) {
				this.remove(url);
				removed++;
			}
		}
		return removed;
	}
}

/** Singleton RelayPool — manages all relay WebSocket connections */
export const pool = new FinancialRelayPool();

/** Evict any transport-exhausted relays from the singleton pool before reconnecting. */
export function resetExhaustedRelays(): number {
	return pool.resetExhaustedRelays();
}

/**
 * Process an incoming relay event: validate signature then add to EventStore.
 * Invalid events are silently discarded with a console warning.
 */
export function processRelayEvent(event: NostrEvent): void {
	ingestEvent(event, 'relay');
}

/**
 * Connect to all configured relays.
 * getDefaultRelays() checks localStorage settings first, then env defaults.
 */
export function connectDefaultRelays(): void {
	const relayUrls = getDefaultRelays();
	for (const url of relayUrls) {
		pool.relay(url);
	}
}
