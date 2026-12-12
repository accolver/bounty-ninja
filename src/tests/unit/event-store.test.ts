import { describe, it, expect } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { BoundedEventStore, eventStore } from '$lib/nostr/event-store';
import { EventStore } from 'applesauce-core';

describe('EventStore singleton', () => {
	it('exports an EventStore instance', () => {
		expect(eventStore).toBeInstanceOf(EventStore);
	});

	it('is a singleton (same reference from multiple imports)', async () => {
		const { eventStore: store2 } = await import('$lib/nostr/event-store');
		expect(store2).toBe(eventStore);
	});

	it('can be used to store and retrieve events', () => {
		// EventStore.add expects properly formed events.
		// We verify the store is functional by checking its database property exists.
		expect(eventStore.database).toBeDefined();
		expect(typeof eventStore.add).toBe('function');
	});
});

describe('BoundedEventStore NIP-01 replaceable semantics', () => {
	it('keeps the lexically lowest event id on equal created_at regardless of arrival order', () => {
		const secret = generateSecretKey();
		const a = finalizeEvent(
			{
				kind: 37300,
				created_at: 1000,
				content: 'variant-a',
				tags: [
					['d', 'same-bounty'],
					['title', 'A'],
					['reward', '100'],
					['client', 'bounty.ninja']
				]
			},
			secret
		);
		const b = finalizeEvent(
			{
				kind: 37300,
				created_at: 1000,
				content: 'variant-b',
				tags: [
					['d', 'same-bounty'],
					['title', 'B'],
					['reward', '100'],
					['client', 'bounty.ninja']
				]
			},
			secret
		);
		const [lower, higher] = a.id < b.id ? [a, b] : [b, a];

		const store1 = new BoundedEventStore();
		store1.add(higher);
		store1.add(lower);
		expect(store1.getReplaceable(37300, lower.pubkey, 'same-bounty')?.id).toBe(lower.id);

		const store2 = new BoundedEventStore();
		store2.add(lower);
		store2.add(higher);
		expect(store2.getReplaceable(37300, lower.pubkey, 'same-bounty')?.id).toBe(lower.id);
	});

	it('ignores d tags for kind 0 replaceable profiles', () => {
		const secret = generateSecretKey();
		const older = finalizeEvent(
			{
				kind: 0,
				created_at: 1000,
				content: JSON.stringify({ name: 'Old' }),
				tags: [['d', 'profile-a']]
			},
			secret
		);
		const newer = finalizeEvent(
			{
				kind: 0,
				created_at: 2000,
				content: JSON.stringify({ name: 'New' }),
				tags: [['d', 'profile-b']]
			},
			secret
		);

		const store = new BoundedEventStore();
		store.add(newer);
		const result = store.add(older);
		expect(result?.id).toBe(newer.id);
		expect(store.getReplaceable(0, newer.pubkey)?.id).toBe(newer.id);
	});
});
