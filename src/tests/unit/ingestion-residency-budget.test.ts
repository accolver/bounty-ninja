import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { BoundedEventStore } from '$lib/nostr/event-store';
import { inspectEventShape } from '$lib/nostr/ingestion-budget';

const secret = generateSecretKey();
function evidence(index: number) {
	return finalizeEvent(
		{
			kind: 7305,
			created_at: index,
			content: '',
			tags: [
				['a', `37300:${'a'.repeat(64)}:bounty`],
				['type', 'bounty'],
				['client', 'bounty.ninja']
			]
		},
		secret
	);
}

describe('bounded EventStore residency', () => {
	it('refuses a small flood while retaining all admitted financial evidence and exposing sticky exhaustion', () => {
		const store = new BoundedEventStore({ maxEvents: 3, maxBytes: 100_000 });
		const events = Array.from({ length: 12 }, (_, i) => evidence(i));
		const notifications: boolean[] = [];
		const sub = store.ingestionBudget.capacity$.subscribe((s) => notifications.push(s.exhausted));
		for (const [index, event] of events.entries())
			expect(store.add(event) !== null).toBe(index < 3);
		expect(
			store
				.getByFilters([{}])
				.map((e) => e.id)
				.sort()
		).toEqual(
			events
				.slice(0, 3)
				.map((e) => e.id)
				.sort()
		);
		expect(store.ingestionBudget.state).toMatchObject({
			residentEvents: 3,
			exhausted: true,
			reason: 'resident-count'
		});
		expect(notifications.filter(Boolean)).toHaveLength(1);
		expect(store.prune()).toBe(0);
		expect(store.add(events[0])?.id).toBe(events[0].id);
		expect(store.ingestionBudget.state.residentEvents).toBe(3);
		store.remove(events[0].id);
		expect(store.ingestionBudget.state.exhausted).toBe(true);
		expect(store.add(events[3])?.id).toBe(events[3].id);
		expect(() => store.ingestionBudget.reset()).toThrow();
		store.removeByFilters([{}]);
		expect(store.ingestionBudget.state.residentBytes).toBe(0);
		store.ingestionBudget.reset();
		expect(store.ingestionBudget.state).toMatchObject({
			residentEvents: 0,
			exhausted: false,
			generation: 1
		});
		sub.unsubscribe();
	});

	it('enforces the byte cap including exact boundary and does not admit invalid duplicates', () => {
		const first = evidence(1);
		const bytes = inspectEventShape(first)!.residentBytes;
		const store = new BoundedEventStore({ maxEvents: 100, maxBytes: bytes });
		expect(store.add(first)).not.toBeNull();
		expect(store.add({ ...first, sig: '0'.repeat(128) })).toBeNull();
		expect(store.add(evidence(2))).toBeNull();
		expect(store.ingestionBudget.state).toMatchObject({
			residentBytes: bytes,
			reason: 'resident-bytes'
		});
		store.removeByFilters([{}]);
		expect(store.ingestionBudget.state.residentBytes).toBe(0);
	});

	it('accounts for replacement/removal, rejects invalid stale versions, and preserves the old version at capacity', () => {
		const profile = (created_at: number) =>
			finalizeEvent({ kind: 0, created_at, content: '{}', tags: [] }, secret);
		const store = new BoundedEventStore({ maxEvents: 2 });
		const first = profile(1);
		const newer = profile(2);
		store.add(first);
		store.add(newer);
		expect(store.hasEvent(first.id)).toBe(false);
		expect(store.ingestionBudget.state.residentEvents).toBe(1);
		expect(store.ingestionBudget.state.residentBytes).toBe(inspectEventShape(newer)!.residentBytes);
		expect(store.add({ ...first, sig: '0'.repeat(128) })).toBeNull();
		expect(store.add(first)?.id).toBe(newer.id);
		store.add(evidence(1));
		expect(store.add(profile(3))).toBeNull();
		expect(store.hasEvent(newer.id)).toBe(true);
		expect(store.update(evidence(8))).toBe(false);
		expect(store.ingestionBudget.state.residentEvents).toBe(2);
		store.removeByFilters([{}]);
	});
});
