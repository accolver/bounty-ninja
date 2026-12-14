import { Observable, filter, map } from 'rxjs';
import type { OperatorFunction } from 'rxjs';
import { matchFilters, type Filter, type NostrEvent } from 'nostr-tools';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { validateIncomingEvent } from './event-validator';

/**
 * RxJS operator for the Nostr trust boundary.
 * Rejects relay-sourced events unless their NIP-01 id/signature and
 * app-specific required tags are valid before they enter EventStore/IndexedDB.
 */
export function onlyValidEvents(): OperatorFunction<unknown, NostrEvent> {
	return (events) =>
		events.pipe(
			map((event) => {
				const result = validateIncomingEvent(event);
				return result.valid ? result.event : null;
			}),
			filter((event) => event !== null)
		);
}

/**
 * Enforce per-subscription event count and byte budgets plus NIP-01 filter matching
 * BEFORE cryptographic verification or EventStore ingestion.
 */
export function onlyBoundedMatchingEvents(
	filters: Filter | readonly Filter[],
	limits: { maxEvents?: number; maxBytes?: number } = {}
): OperatorFunction<unknown, NostrEvent> {
	const filterList = Array.isArray(filters) ? [...filters] : [filters];
	const maxEvents = limits.maxEvents ?? SECURITY_LIMITS.maxQueryEvents;
	const maxBytes = limits.maxBytes ?? SECURITY_LIMITS.maxQueryBytes;

	return (source) =>
		new Observable<NostrEvent>((subscriber) => {
			let count = 0;
			let bytes = 0;
			const encoder = new TextEncoder();

			const sub = source.subscribe({
				next(raw) {
					count++;
					let size: number;
					try {
						size = encoder.encode(JSON.stringify(raw)).byteLength;
					} catch {
						subscriber.complete();
						sub.unsubscribe();
						return;
					}
					bytes += size;
					if (
						count > maxEvents ||
						bytes > maxBytes ||
						size > SECURITY_LIMITS.maxRelayMessageBytes
					) {
						subscriber.complete();
						sub.unsubscribe();
						return;
					}
					if (!raw || typeof raw !== 'object') return;
					const candidate = raw as NostrEvent;
					if (!Array.isArray(candidate.tags)) return;
					try {
						if (!matchFilters(filterList, candidate)) return;
					} catch {
						return;
					}
					const result = validateIncomingEvent(candidate);
					if (result.valid) {
						subscriber.next(result.event);
					}
				},
				error(err) {
					subscriber.error(err);
				},
				complete() {
					subscriber.complete();
				}
			});

			return () => sub.unsubscribe();
		});
}
