import { filter, map } from 'rxjs';
import type { OperatorFunction } from 'rxjs';
import type { NostrEvent } from 'nostr-tools';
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
