import { getEventTags, type NostrIDBDatabase } from 'nostr-idb';
import type { NostrEvent } from 'nostr-tools';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { inspectEventShape, reportIngestionRejection } from './ingestion-budget';
import { validateIncomingEvent } from './event-validator';
import { storageKey } from '$lib/config';

// Stored in nostr-idb's existing public metadata store, never the payment journal.
// A scan owner/ready marker serializes reconciliation and writes across tabs.
const BUDGET_KEY = storageKey('public-cache-budget:v1');
interface BudgetRecord {
	uid: string;
	date: number;
	budget: { owner: string; ready: boolean; bytes: number };
}

function publicEventKey(event: NostrEvent): string {
	// Do not trust nostr-idb's mutable EventUIDSymbol cache.
	if (event.kind === 0) return `${event.kind}:${event.pubkey}:`;
	if (event.kind === 37300) {
		return `${event.kind}:${event.pubkey}:${event.tags.find((tag) => tag[0] === 'd')?.[1] ?? ''}`;
	}
	return event.id;
}

export interface PublicCacheLimits {
	maxEvents: number;
	maxBytes: number;
	batchSize: number;
	maxAgeMs: number;
}

export const PUBLIC_CACHE_LIMITS: Readonly<PublicCacheLimits> = Object.freeze({
	maxEvents: SECURITY_LIMITS.maxResidentEvents,
	maxBytes: SECURITY_LIMITS.maxResidentBytes,
	batchSize: 64,
	maxAgeMs: 30 * 24 * 60 * 60 * 1000
});

export interface CacheBatch {
	entries: { key: string; event: unknown }[];
	nextKey: string | undefined;
	complete: boolean;
}

/** Primary keys include malformed rows omitted by the created_at/id indexes.
 * nostr-idb's getEventsForFilters/getAllKeys materialize unbounded query sets.
 */
export async function readPublicCacheBatch(
	db: NostrIDBDatabase,
	after?: string,
	batchSize = PUBLIC_CACHE_LIMITS.batchSize
): Promise<CacheBatch> {
	const tx = db.transaction('events', 'readonly');
	void tx.done.catch(() => {});
	const entries: CacheBatch['entries'] = [];
	let cursor = await tx.store.openCursor(
		after === undefined ? undefined : IDBKeyRange.lowerBound(after, true)
	);
	const limit = Math.max(1, Math.min(PUBLIC_CACHE_LIMITS.batchSize, batchSize));
	while (cursor && entries.length < limit) {
		entries.push({ key: cursor.primaryKey, event: cursor.value?.event });
		cursor = await cursor.continue();
	}
	await tx.done;
	return { entries, nextKey: entries.at(-1)?.key, complete: cursor === null };
}

export interface PublicCacheProgress {
	ageEvicted: number;
	countEvicted: number;
	remaining: number;
	bytes: number;
	scanned: number;
	complete: boolean;
}

/** A bounded ledger, not a second cache of event payloads. Maintenance visits at
 * most one cursor batch per tick. Writes pause during reconciliation and have a
 * bounded queue behind slow IndexedDB. Public cache refusal does not evict L1.
 */
export class PublicCacheBudget {
	private entries = new Map<string, number>();
	private bytes = 0;
	private after: string | undefined;
	private ready = false;
	private busy = false;
	private maintenancePending = false;
	private stopped = false;
	private active: Promise<unknown> = Promise.resolve();
	private pendingWrites = 0;
	private pendingBytes = 0;
	private owner = '';
	private activeOverrides: { maxEvents: number; maxBytes: number } | null = null;
	readonly limits: Readonly<PublicCacheLimits>;

	constructor(
		readonly db: NostrIDBDatabase,
		limits: Partial<PublicCacheLimits> = {}
	) {
		this.limits = Object.freeze({ ...PUBLIC_CACHE_LIMITS, ...limits });
		for (const value of Object.values(this.limits)) {
			if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid public cache limit');
		}
		if (!this.limits.batchSize) throw new Error('Invalid public cache batch size');
	}

	get estimatedBytes() {
		return this.bytes;
	}
	get complete() {
		return this.ready;
	}
	get count() {
		return this.entries.size;
	}

	/** Stop new operations and drain the one in flight before public cache reset. */
	async stop(): Promise<void> {
		this.stopped = true;
		this.maintenancePending = false;
		await this.active;
	}

	maintain(
		currentUserPubkey: string | null = null,
		overrides: Partial<PublicCacheLimits> = {},
		restart = false
	): Promise<PublicCacheProgress> {
		const empty = () => ({
			ageEvicted: 0,
			countEvicted: 0,
			remaining: this.count,
			bytes: this.bytes,
			scanned: 0,
			complete: this.ready
		});
		if (this.stopped) return Promise.resolve(empty());

		const runSweep = () => {
			if (this.stopped) return Promise.resolve(empty());
			this.busy = true;
			return this.sweep(currentUserPubkey, overrides, restart)
				.catch(() => {
					reportIngestionRejection();
					this.ready = false;
					this.after = undefined;
					this.entries.clear();
					this.bytes = 0;
					this.activeOverrides = null;
					return { ...empty(), complete: false };
				})
				.finally(() => {
					this.busy = false;
				});
		};

		if (this.busy || this.maintenancePending) {
			if (!restart) return Promise.resolve(empty());
			// Block subsequent persist() calls from chaining behind this queued restart
			// maintenance so we cannot form a Promise cycle between maintain() and persist().
			this.maintenancePending = true;
			this.ready = false;
			const previous = this.active;
			const operation = previous.then(() => {
				this.maintenancePending = false;
				return runSweep();
			});
			this.active = operation;
			return operation;
		}

		const operation = runSweep();
		this.active = operation;
		return operation;
	}

	private async sweep(
		currentUserPubkey: string | null,
		overrides: Partial<PublicCacheLimits>,
		restart: boolean
	): Promise<PublicCacheProgress> {
		const config = { ...this.limits, ...overrides };
		for (const value of Object.values(config)) {
			if (!Number.isFinite(value) || value < 0) throw new Error('Invalid cache upkeep limit');
		}
		// Configuration can tighten but never expand the security caps.
		const requestedMaxEvents = Math.max(0, Math.min(config.maxEvents, this.limits.maxEvents));
		const requestedMaxBytes = Math.max(0, Math.min(config.maxBytes, this.limits.maxBytes));
		const tx = this.db.transaction(['events', 'used'], 'readwrite');
		void tx.done.catch(() => {});
		const metadata = tx.objectStore('used');
		const checkpoint = (await metadata.get(BUDGET_KEY)) as BudgetRecord | undefined;
		// A live scanner owns reconciliation. Otherwise two tabs could repeatedly
		// restart each other's scans. A five-second lease recovers a closed tab.
		if (
			checkpoint?.budget?.owner !== this.owner &&
			checkpoint?.budget?.ready === false &&
			Date.now() >= checkpoint.date * 1000 &&
			Date.now() - checkpoint.date * 1000 < 5000
		) {
			this.ready = false;
			await tx.done;
			return {
				ageEvicted: 0,
				countEvicted: 0,
				remaining: this.count,
				bytes: this.bytes,
				scanned: 0,
				complete: false
			};
		}
		if (restart || this.ready || !this.owner || checkpoint?.budget?.owner !== this.owner) {
			this.ready = false;
			this.after = undefined;
			this.entries.clear();
			this.bytes = 0;
			this.owner = crypto.randomUUID();
			this.activeOverrides = {
				maxEvents: requestedMaxEvents,
				maxBytes: requestedMaxBytes
			};
		}
		const maxEvents = Math.min(
			requestedMaxEvents,
			this.activeOverrides?.maxEvents ?? requestedMaxEvents
		);
		const maxBytes = Math.min(
			requestedMaxBytes,
			this.activeOverrides?.maxBytes ?? requestedMaxBytes
		);
		let ageEvicted = 0;
		let countEvicted = 0;
		let scanned = 0;
		const store = tx.objectStore('events');
		let cursor = await store.openCursor(
			this.after === undefined ? undefined : IDBKeyRange.lowerBound(this.after, true)
		);
		while (
			cursor &&
			scanned < Math.max(1, Math.min(config.batchSize, PUBLIC_CACHE_LIMITS.batchSize))
		) {
			const key = cursor.primaryKey;
			const shape = inspectEventShape(cursor.value?.event);
			const expired =
				shape &&
				shape.event.pubkey !== currentUserPubkey &&
				shape.event.created_at < Math.floor((Date.now() - config.maxAgeMs) / 1000);
			// Hard count/byte bounds also apply to own events; only age eviction
			// exempts them. No journal database or resident EventStore is touched.
			if (
				!shape ||
				key !== publicEventKey(shape.event) ||
				expired ||
				this.entries.size >= maxEvents ||
				this.bytes + shape.residentBytes > maxBytes
			) {
				await cursor.delete();
				if (key !== BUDGET_KEY) await metadata.delete(key);
				if (expired) ageEvicted++;
				else countEvicted++;
			} else {
				// Strip legacy arbitrary fields and rebuild index tags from bounded
				// wire data, so ignored payloads cannot bypass the byte estimate.
				await cursor.update({ event: shape.event, tags: getEventTags(shape.event) });
				this.entries.set(key, shape.residentBytes);
				this.bytes += shape.residentBytes;
			}
			this.after = key;
			scanned++;
			cursor = await cursor.continue();
		}
		this.ready = cursor === null;
		if (this.ready) {
			this.activeOverrides = null;
		}
		const record: BudgetRecord = {
			uid: BUDGET_KEY,
			date: Math.floor(Date.now() / 1000),
			budget: { owner: this.owner, ready: this.ready, bytes: this.bytes }
		};
		await metadata.put(record);
		await tx.done;
		return {
			ageEvicted,
			countEvicted,
			remaining: await this.db.count('events'),
			bytes: this.bytes,
			scanned,
			complete: this.ready
		};
	}

	/** Serialized writes with hard queue count/byte caps. */
	persist(event: NostrEvent): Promise<boolean> {
		const shape = validateIncomingEvent(event);
		if (
			!shape.valid ||
			!this.ready ||
			this.maintenancePending ||
			(this.busy && !this.pendingWrites) ||
			this.stopped ||
			this.pendingWrites >= SECURITY_LIMITS.maxVerificationQueue ||
			this.pendingBytes + shape.residentBytes > SECURITY_LIMITS.maxQueryBytes
		)
			return Promise.resolve(false);
		this.pendingWrites++;
		this.pendingBytes += shape.residentBytes;
		this.busy = true;
		const operation = this.active
			.then(() => (this.stopped ? false : this.write(shape.event)))
			.catch(() => {
				reportIngestionRejection();
				return false;
			})
			.finally(() => {
				this.pendingWrites--;
				this.pendingBytes -= shape.residentBytes;
				this.busy = this.pendingWrites > 0;
			});
		this.active = operation;
		return operation;
	}

	private async write(event: NostrEvent): Promise<boolean> {
		const shape = inspectEventShape(event);
		if (!shape) return false;
		const key = publicEventKey(event);
		const tx = this.db.transaction(['events', 'used'], 'readwrite');
		void tx.done.catch(() => {});
		const store = tx.objectStore('events');
		const metadata = tx.objectStore('used');
		const checkpoint = (await metadata.get(BUDGET_KEY)) as BudgetRecord | undefined;
		if (
			!checkpoint?.budget?.ready ||
			!Number.isSafeInteger(checkpoint.budget.bytes) ||
			checkpoint.budget.bytes < 0
		) {
			await tx.done;
			return false;
		}
		const existing = await store.get(key);
		const oldShape = inspectEventShape(existing?.event);
		if (
			oldShape &&
			(oldShape.event.created_at > event.created_at ||
				(oldShape.event.created_at === event.created_at && oldShape.event.id <= event.id))
		) {
			await tx.done;
			return true;
		}
		const prior = oldShape?.residentBytes ?? 0;
		const nextBytes = Math.max(0, checkpoint.budget.bytes - prior) + shape.residentBytes;
		const count = await store.count();
		if ((!existing && count >= this.limits.maxEvents) || nextBytes > this.limits.maxBytes) {
			await tx.done;
			return false;
		}
		await store.put({ event: shape.event, tags: getEventTags(shape.event) }, key);
		checkpoint.budget.bytes = nextBytes;
		await metadata.put(checkpoint);
		await tx.done;
		// The local ledger is only needed during scans; it must stay bounded even
		// if another tab replaces/deletes entries between our writes.
		if (this.entries.has(key) || this.entries.size < this.limits.maxEvents)
			this.entries.set(key, shape.residentBytes);
		this.bytes = nextBytes;
		return true;
	}
}

const budgets = new WeakMap<NostrIDBDatabase, PublicCacheBudget>();
export function getPublicCacheBudget(db: NostrIDBDatabase): PublicCacheBudget {
	let budget = budgets.get(db);
	if (!budget) {
		budget = new PublicCacheBudget(db);
		budgets.set(db, budget);
	}
	return budget;
}

export async function resetPublicCacheBudget(db: NostrIDBDatabase): Promise<void> {
	await budgets.get(db)?.stop();
	budgets.delete(db);
}
