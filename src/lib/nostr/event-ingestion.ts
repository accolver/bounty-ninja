import type { NostrEvent } from 'nostr-tools';
import { filter, map, type OperatorFunction } from 'rxjs';
import { eventStore } from './event-store';
import { validateIncomingEvent } from './event-validator';
import { reportIngestionRejection } from './ingestion-budget';

export { validateIncomingEvent, type IncomingEventValidation } from './event-validator';
export type IngestionSource = 'relay' | 'search' | 'profile' | 'reputation' | 'cache' | 'local';

function admitEvent(input: unknown): NostrEvent | null {
	try {
		const result = validateIncomingEvent(input);
		if (result.valid) {
			const stored = eventStore.add(result.event);
			if (stored?.id === result.event.id) return stored;
		}
	} catch {
		// Contain exceptions per event, including library/store failures.
	}
	reportIngestionRejection();
	return null;
}

export function ingestEvent(event: unknown, _source: IngestionSource): boolean {
	return admitEvent(event) !== null;
}

export function ingestEventsFrom(_source: IngestionSource): OperatorFunction<unknown, NostrEvent> {
	return (events) =>
		events.pipe(
			map((event) => admitEvent(event)),
			filter((event) => event !== null)
		);
}
