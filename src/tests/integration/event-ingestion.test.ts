import 'fake-indexeddb/auto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, type EventTemplate, type NostrEvent } from 'nostr-tools';
import { getEventTags, getEventUID } from 'nostr-idb';
import { eventStore, getIngestionCapacity } from '$lib/nostr/event-store';
import { ingestEvent } from '$lib/nostr/event-ingestion';
import {
	clearAllCaches,
	clearEventCache,
	getDatabase,
	initCache,
	loadCachedEvents
} from '$lib/nostr/cache';

vi.mock('$lib/nostr/profile-cache', () => ({ clearProfileCache: vi.fn() }));

const secretKey = generateSecretKey();
function signedBounty(overrides: Partial<EventTemplate> = {}): NostrEvent {
	return finalizeEvent(
		{
			kind: 37300,
			created_at: Math.floor(Date.now() / 1000),
			content: 'A bounded description',
			tags: [
				['d', crypto.randomUUID()],
				['title', 'Production hardening'],
				['reward', '1000'],
				['client', 'bounty.ninja']
			],
			...overrides
		},
		secretKey
	);
}

describe('verified event ingestion and real IndexedDB restore', () => {
	beforeAll(() => initCache());
	beforeEach(() => clearEventCache());
	afterAll(() => clearAllCaches());

	it('inserts and persists a valid real-signed event', async () => {
		const event = signedBounty();
		expect(ingestEvent(event, 'relay')).toBe(true);
		await vi.waitFor(async () =>
			expect(await getDatabase()!.get('events', getEventUID(event))).toBeDefined()
		);
		expect(eventStore.getByFilters([{ ids: [event.id] }]).map((e) => e.id)).toEqual([event.id]);
	});

	it('keeps invalid signatures and oversized events out of memory and IndexedDB', async () => {
		const event = signedBounty();
		expect(ingestEvent({ ...event, sig: '0'.repeat(128) }, 'relay')).toBe(false);
		expect(ingestEvent(signedBounty({ content: 'x'.repeat(50_001) }), 'relay')).toBe(false);
		expect(eventStore.getByFilters([{}])).toHaveLength(0);
		expect(await getDatabase()!.count('events')).toBe(0);
	});

	it('skips malformed JSON rows and invalid signatures, deleting actual UIDs, and restores later valid rows', async () => {
		const db = getDatabase()!;
		const valid = signedBounty();
		const corrupt = { ...signedBounty(), content: 'tampered after signing' };
		await db.put('events', { event: JSON.parse('null'), tags: [] }, '00-null');
		await db.put(
			'events',
			{ event: JSON.parse('{"kind":37300,"content":null,"tags":[]}'), tags: [] },
			'01-malformed'
		);
		await db.put('events', { event: corrupt, tags: getEventTags(corrupt) }, getEventUID(corrupt));
		await db.put('events', { event: valid, tags: getEventTags(valid) }, getEventUID(valid));
		await loadCachedEvents([{ kinds: [37300] }]);
		expect(eventStore.hasEvent(valid.id)).toBe(true);
		expect(eventStore.hasEvent(corrupt.id)).toBe(false);
		expect(await db.get('events', '00-null')).toBeUndefined();
		expect(await db.get('events', '01-malformed')).toBeUndefined();
		expect(await db.get('events', getEventUID(corrupt))).toBeUndefined();
		expect(await db.get('events', getEventUID(valid))).toBeDefined();
	});

	it('does not delete valid cached evidence when residency refuses admission', async () => {
		const event = signedBounty();
		await getDatabase()!.put('events', { event, tags: getEventTags(event) }, getEventUID(event));
		const refuse = vi.spyOn(eventStore, 'add').mockReturnValueOnce(null);
		await loadCachedEvents([{ kinds: [37300] }]);
		expect(await getDatabase()!.get('events', getEventUID(event))).toBeDefined();
		refuse.mockRestore();
	});

	it('public reset releases accounting and resets the capacity generation', async () => {
		ingestEvent(signedBounty(), 'relay');
		const generation = getIngestionCapacity().generation;
		await clearEventCache();
		expect(getIngestionCapacity()).toMatchObject({
			residentEvents: 0,
			residentBytes: 0,
			exhausted: false,
			generation: generation + 1
		});
		expect(await getDatabase()!.count('events')).toBe(0);
	});

	it('preserves IndexedDB persistence after a cache version mismatch during initCache', async () => {
		await clearAllCaches();
		localStorage.setItem('bounty.ninja:cache-version', '999');
		await initCache();

		const event = signedBounty();
		expect(ingestEvent(event, 'relay')).toBe(true);
		await vi.waitFor(async () =>
			expect(await getDatabase()!.get('events', getEventUID(event))).toBeDefined()
		);
	});

	it('buffers pendingPersist until multi-batch initial scan completes (>64 rows)', async () => {
		const db = getDatabase()!;
		// Seed 70 rows directly into IDB so a fresh initCache() requires >1 cursor batch
		const seeded = Array.from({ length: 70 }, () => signedBounty());
		const tx = db.transaction('events', 'readwrite');
		for (const evt of seeded) {
			await tx.store.put({ event: evt, tags: getEventTags(evt) }, getEventUID(evt));
		}
		await tx.done;

		// Close the original handle so freshCache owns the sole connection to nostr-idb
		db.close();

		// Fresh module instance opens the pre-populated DB with >64 rows
		vi.resetModules();
		const freshCache = await import('$lib/nostr/cache');
		const freshIngestion = await import('$lib/nostr/event-ingestion');
		try {
			await freshCache.initCache();
			const fresh = signedBounty();
			expect(freshIngestion.ingestEvent(fresh, 'relay')).toBe(true);
			// Event is buffered while initial scan finishes in scheduleUpkeep (50ms) and then persisted
			await vi.waitFor(
				async () =>
					expect(await freshCache.getDatabase()!.get('events', getEventUID(fresh))).toBeDefined(),
				{ timeout: 2_000 }
			);
		} finally {
			await freshCache.clearAllCaches();
		}
	});
});
