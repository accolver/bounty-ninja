import { matchFilter, type Filter, type NostrEvent } from 'nostr-tools';
import { Subscription } from 'rxjs';
import { pool } from '$lib/nostr/relay-pool';
import { ingestEvent, validateIncomingEvent } from '$lib/nostr/event-ingestion';
import { ingestionCapacity$ } from '$lib/nostr/event-store';
import type { FinancialCoverage, RelayCoverage, CoverageStatus } from '../financial-relay';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import {
	PAYOUT_KIND,
	PLEDGE_KIND,
	RETRACTION_KIND,
	SOLUTION_KIND,
	VOTE_KIND
} from '$lib/bounty/kinds';
import { getDefaultRelays } from '$lib/utils/env';
import { normalizeRelayUrl } from '$lib/utils/relay-validation';

function safeNormalizeRelayUrl(url: string): string {
	try {
		return normalizeRelayUrl(url);
	} catch {
		return url.trim();
	}
}

export type { FinancialCoverage } from '../financial-relay';
export const FINANCIAL_QUERY_TIMEOUT_MS = 10_000;

function createLoader(
	filter: Filter,
	relayUrls: readonly string[],
	onCoverage: (coverage: FinancialCoverage) => void
): { unsubscribe(): void } {
	const subscriptions = new Subscription();
	const states: Record<string, RelayCoverage> = {};
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let active = true;
	let terminal = false;
	const perRelayEvents = new Map<string, number>();
	const perRelayBytes = new Map<string, number>();
	const seenEventIds = new Set<string>();
	const urls = [...new Set(relayUrls.map(safeNormalizeRelayUrl))];
	for (const url of urls) {
		states[url] = { generation: 0, status: 'loading' };
		perRelayEvents.set(url, 0);
		perRelayBytes.set(url, 0);
	}
	const emit = () => {
		if (!active) return;
		const values = Object.values(states);
		const ready = values.length > 0 && values.every((state) => state.status === 'ready');
		const status = ready
			? 'ready'
			: ((['truncated', 'timed-out', 'disconnected', 'loading'] as const).find((status) =>
					values.some((state) => state.status === status)
				) ?? 'disconnected');
		onCoverage({
			ready,
			status,
			relays: Object.fromEntries(Object.entries(states).map(([url, state]) => [url, { ...state }]))
		});
	};
	const clearTimers = () => {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
	};
	const stop = (url: string, status: CoverageStatus) => {
		if (!active || terminal) return;
		terminal = true;
		// Stopping this query closes every relay subscription, including peers
		// which previously sent EOSE. Their live coverage is no longer ready.
		for (const relay of Object.keys(states)) {
			states[relay] = { ...states[relay], status: 'disconnected' };
		}
		states[url] = { generation: states[url]?.generation ?? 0, status };
		clearTimers();
		emit();
		subscriptions.unsubscribe();
	};
	emit();
	let admissionGeneration: number | undefined;
	subscriptions.add(
		ingestionCapacity$.subscribe({
			next: (capacity) => {
				// A reset means previously covered evidence was removed. Require a new
				// loader, even if the reset restores admission headroom.
				if (
					capacity.exhausted ||
					(admissionGeneration !== undefined && admissionGeneration !== capacity.generation)
				) {
					stop(urls[0] ?? 'admission', 'truncated');
				}
				admissionGeneration = capacity.generation;
			},
			error: () => {}
		})
	);
	for (const url of urls) {
		if (terminal) break;
		try {
			const subscription = pool
				.relay(url)
				.financialMessages(filter, (state) => {
					if (!active || terminal || state.generation < states[url].generation) return;
					states[url] = state;
					if (state.status === 'truncated') {
						stop(url, 'truncated');
						return;
					}
					if (state.status === 'loading') {
						clearTimeout(timers.get(url));
						const generation = state.generation;
						timers.set(
							url,
							setTimeout(() => {
								if (states[url].generation === generation) stop(url, 'timed-out');
							}, FINANCIAL_QUERY_TIMEOUT_MS)
						);
					}
					emit();
				})
				.subscribe({
					next(message) {
						if (!active || terminal) return;
						if (message[0] === 'EOSE' && message.length === 2) {
							// A lost generation is never resurrected by a late frame.
							if (states[url].status !== 'loading') return;
							clearTimeout(timers.get(url));
							states[url] = { ...states[url], status: 'ready' };
							emit();
							return;
						}
						if (message[0] !== 'EVENT') return;
						// Count all attempted events per relay (so multi-relay replication across
						// honest peers does not divide maxQueryEvents by relay count) plus a
						// unique-event cap across relays. No crypto runs before these budgets.
						const relayEvents = (perRelayEvents.get(url) ?? 0) + 1;
						perRelayEvents.set(url, relayEvents);
						let size: number;
						try {
							size = new TextEncoder().encode(JSON.stringify(message)).byteLength;
						} catch {
							stop(url, 'truncated');
							return;
						}
						const relayBytes = (perRelayBytes.get(url) ?? 0) + size;
						perRelayBytes.set(url, relayBytes);
						if (
							relayEvents > SECURITY_LIMITS.maxQueryEvents ||
							relayBytes > SECURITY_LIMITS.maxQueryBytes ||
							size > SECURITY_LIMITS.maxRelayMessageBytes
						) {
							stop(url, 'truncated');
							return;
						}
						const event = message[2] as NostrEvent;
						try {
							if (
								event &&
								new TextEncoder().encode(JSON.stringify(event)).byteLength >
									SECURITY_LIMITS.maxEventBytes
							) {
								stop(url, 'truncated');
								return;
							}
							// Shape failures from untrusted JSON must not escape the callback.
							if (!event || !Array.isArray(event.tags) || !matchFilter(filter, event)) return;
							if (typeof event.id === 'string' && !seenEventIds.has(event.id)) {
								seenEventIds.add(event.id);
								if (seenEventIds.size > SECURITY_LIMITS.maxQueryEvents) {
									stop(url, 'truncated');
									return;
								}
							}
							const accepted = ingestEvent(event, 'relay');
							// Valid-but-not-admitted means residency/capacity loss, not a bad
							// signature. Such history cannot be declared complete.
							if (!accepted && validateIncomingEvent(event).valid) stop(url, 'truncated');
						} catch {
							// Reject malformed payloads without terminating later delivery.
						}
					},
					error() {
						stop(url, 'disconnected');
					},
					complete() {
						stop(url, 'disconnected');
					}
				});
			subscriptions.add(subscription);
		} catch {
			stop(url, 'disconnected');
		}
	}
	return {
		unsubscribe() {
			active = false;
			clearTimers();
			subscriptions.unsubscribe();
		}
	};
}

/** Readiness covers only these relays/filters, never proves network-wide truth. */
export function createRelatedEventsLoader(
	bountyAddress: string,
	relayUrls: readonly string[],
	onCoverage: (coverage: FinancialCoverage) => void
) {
	return createLoader(
		{
			kinds: [PLEDGE_KIND, SOLUTION_KIND, VOTE_KIND, PAYOUT_KIND, RETRACTION_KIND],
			'#a': [bountyAddress]
		},
		relayUrls,
		onCoverage
	);
}

export function createAllRelatedEventsLoader(
	onCoverage: (coverage: FinancialCoverage) => void,
	relayUrls: readonly string[] = getDefaultRelays()
) {
	return createLoader(
		{ kinds: [PLEDGE_KIND, SOLUTION_KIND, VOTE_KIND, PAYOUT_KIND, RETRACTION_KIND] },
		relayUrls,
		onCoverage
	);
}

export function createGlobalProofOwnershipLoader(
	relayUrls: readonly string[],
	onCoverage: (coverage: FinancialCoverage) => void
) {
	return createLoader({ kinds: [PLEDGE_KIND, PAYOUT_KIND] }, relayUrls, onCoverage);
}
