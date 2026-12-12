import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addEvents, openDB, type NostrIDBDatabase } from 'nostr-idb';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import {
	PublicCacheBudget,
	readPublicCacheBatch,
	getPublicCacheBudget
} from '$lib/nostr/ingestion-cache-budget';
import { inspectEventShape } from '$lib/nostr/ingestion-budget';

vi.mock('$lib/nostr/cache', () => ({ getDatabase: vi.fn() }));
import { getDatabase } from '$lib/nostr/cache';
import {
	emergencyEviction,
	estimateCacheSize,
	getCacheEventCount,
	scheduleEviction
} from '$lib/nostr/cache-eviction';

const secret = generateSecretKey();
function event(index: number, created_at = Math.floor(Date.now() / 1000)) {
	return finalizeEvent(
		{
			kind: 7305,
			created_at,
			content: String(index),
			tags: [
				['client', 'bounty.ninja'],
				['type', 'bounty'],
				['a', `37300:${'a'.repeat(64)}:test`]
			]
		},
		secret
	);
}

describe('cursor-based public cache budgets', () => {
	let db: NostrIDBDatabase;
	beforeEach(async () => {
		db = await openDB(`cache-budget-${crypto.randomUUID()}`);
		vi.mocked(getDatabase).mockReturnValue(db);
	});
	afterEach(() => {
		db.close();
		vi.restoreAllMocks();
	});

	it('counts with IDB count and does not materialize the DB to estimate size', async () => {
		const events = [event(1), event(2), event(3)];
		await addEvents(db, events);
		expect(await getCacheEventCount()).toBe(3);
		await getPublicCacheBudget(db).maintain();
		expect(await estimateCacheSize()).toBe(
			events.reduce((sum, e) => sum + inspectEventShape(e)!.residentBytes, 0)
		);
	});

	it('sweeps a small flood in bounded batches and keeps ledger/count/bytes bounded', async () => {
		await addEvents(
			db,
			Array.from({ length: 11 }, (_, i) => event(i))
		);
		const budget = new PublicCacheBudget(db, { maxEvents: 3, batchSize: 2 });
		let deleted = 0;
		let scanned = 0;
		for (let i = 0; i < 6; i++) {
			const result = await budget.maintain();
			expect(result.scanned).toBeLessThanOrEqual(2);
			expect(budget.count).toBeLessThanOrEqual(3);
			deleted += result.countEvicted;
			scanned += result.scanned;
		}
		expect(budget.complete).toBe(true);
		expect(scanned).toBe(11);
		expect(deleted).toBe(8);
		expect(await db.count('events')).toBe(3);
		expect(await budget.persist(event(12))).toBe(false);
	});

	it('enforces bytes on persisted writes and on incremental legacy-cache reconciliation', async () => {
		const first = event(1);
		const cap = inspectEventShape(first)!.residentBytes;
		const budget = new PublicCacheBudget(db, { maxEvents: 100, maxBytes: cap, batchSize: 2 });
		await budget.maintain();
		expect(await budget.persist(first)).toBe(true);
		expect(await budget.persist(event(2))).toBe(false);
		expect(budget.estimatedBytes).toBe(cap);
		await addEvents(db, [event(3), event(4)]);
		await budget.maintain();
		await budget.maintain();
		expect(await db.count('events')).toBe(1);
		expect(budget.estimatedBytes).toBeLessThanOrEqual(cap);
	});

	it('finds malformed records without relying on an index, cleans used rows, and continues', async () => {
		await db.put('events', { event: JSON.parse('null'), tags: [] }, '00-null');
		await db.put('used', { uid: '00-null', date: 1 });
		await addEvents(db, [event(1), event(2)]);
		const budget = new PublicCacheBudget(db, { batchSize: 1 });
		const first = await budget.maintain();
		expect(first.countEvicted).toBe(1);
		expect(first.complete).toBe(false);
		expect(await db.get('used', '00-null')).toBeUndefined();
		await budget.maintain();
		await budget.maintain();
		expect(budget.complete).toBe(true);
		expect(await db.count('events')).toBe(2);
	});

	it('protects own events from age eviction but not hard resource caps', async () => {
		const own = event(1, 1);
		await addEvents(db, [own, event(2, 2)]);
		const budget = new PublicCacheBudget(db, { maxEvents: 1 });
		const result = await budget.maintain(own.pubkey);
		expect(result.ageEvicted).toBe(0);
		expect(result.countEvicted).toBe(1);
		expect(await db.count('events')).toBe(1);
		const age = await budget.maintain(null);
		expect(age.ageEvicted).toBe(1);
	});

	it('uses bounded read batches with actual primary-key continuation', async () => {
		await addEvents(db, [event(1), event(2), event(3)]);
		const first = await readPublicCacheBatch(db, undefined, 2);
		expect(first.entries).toHaveLength(2);
		expect(first.complete).toBe(false);
		const second = await readPublicCacheBatch(db, first.nextKey, 2);
		expect(second.entries).toHaveLength(1);
		expect(second.complete).toBe(true);
		expect(new Set([...first.entries, ...second.entries].map((e) => e.key)).size).toBe(3);
	});

	it('serializes admitted writes without exceeding caps and refuses after stop', async () => {
		const budget = new PublicCacheBudget(db, { maxEvents: 3 });
		await budget.maintain();
		const results = await Promise.all(
			Array.from({ length: 8 }, (_, i) => budget.persist(event(i)))
		);
		expect(results.filter(Boolean)).toHaveLength(3);
		expect(await db.count('events')).toBe(3);
		await budget.stop();
		expect(await budget.persist(event(10))).toBe(false);
	});

	it('enforces a shared byte cap across two tab-local budgets', async () => {
		const bytes = inspectEventShape(event(1))!.residentBytes;
		const first = new PublicCacheBudget(db, { maxEvents: 100, maxBytes: bytes * 2 });
		const second = new PublicCacheBudget(db, { maxEvents: 100, maxBytes: bytes * 2 });
		await first.maintain();
		await second.maintain();
		expect(await first.persist(event(1))).toBe(true);
		expect(await second.persist(event(2))).toBe(true);
		expect(await first.persist(event(3))).toBe(false);
		expect(await second.persist(event(4))).toBe(false);
		expect(await db.count('events')).toBe(2);
	});

	it('bounds the pending write queue and rejects forged persistence input', async () => {
		const budget = new PublicCacheBudget(db);
		await budget.maintain();
		const valid = event(1);
		const pending = Array.from({ length: 256 }, () => budget.persist(valid));
		expect(await budget.persist(valid)).toBe(false);
		expect(await budget.persist({ ...valid, sig: '0'.repeat(128) })).toBe(false);
		await Promise.all(pending);
	});

	it('schedules one batch and gracefully handles a missing database', async () => {
		await addEvents(db, [event(1)]);
		expect(await scheduleEviction(null)).toMatchObject({
			remaining: 1,
			scanned: 1,
			complete: true
		});
		vi.mocked(getDatabase).mockReturnValue(null);
		expect(await scheduleEviction(null)).toEqual({ ageEvicted: 0, countEvicted: 0, remaining: 0 });
		expect(await getCacheEventCount()).toBe(0);
		expect(await estimateCacheSize()).toBe(0);
	});

	it('enforces emergency eviction halved limits across multiple batches through the full DB', async () => {
		await addEvents(
			db,
			Array.from({ length: 15 }, (_, i) => event(i))
		);
		const result = await emergencyEviction(null, { maxEvents: 6, batchSize: 2 });
		expect(result.complete).toBe(true);
		expect(result.scanned).toBe(15);
		expect(result.remaining).toBe(3);
		expect(await db.count('events')).toBe(3);
	});

	it('uses NIP-01 lowest-id tie-breaking and ignores d tags on kind 0 in PublicCacheBudget', async () => {
		const budget = new PublicCacheBudget(db);
		await budget.maintain();

		const p1 = finalizeEvent(
			{ kind: 0, created_at: 500, content: '{"name":"one"}', tags: [['d', 'x']] },
			secret
		);
		const p2 = finalizeEvent(
			{ kind: 0, created_at: 500, content: '{"name":"two"}', tags: [['d', 'y']] },
			secret
		);
		const [lower, higher] = p1.id < p2.id ? [p1, p2] : [p2, p1];

		expect(await budget.persist(higher)).toBe(true);
		expect(await budget.persist(lower)).toBe(true);
		expect(await db.count('events')).toBe(1);
		const stored = await db.get('events', `0:${lower.pubkey}:`);
		expect(stored?.event.id).toBe(lower.id);
	});
});
