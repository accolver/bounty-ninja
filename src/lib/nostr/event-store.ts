import { EventStore } from 'applesauce-core';
import type { NostrEvent } from 'nostr-tools';
import { validateEvent, validateIncomingEvent } from './event-validator';
import { IngestionResidencyBudget, type ResidencyLimits } from './ingestion-residency-budget';
export type { IngestionCapacityState } from './ingestion-residency-budget';

/** Refuse new admission rather than silently pruning active financial evidence. */
export class BoundedEventStore extends EventStore {
	readonly ingestionBudget: IngestionResidencyBudget;

	constructor(limits: Partial<ResidencyLimits> = {}) {
		// An untrusted expiration tag must not silently discard financial evidence.
		super({ verifyEvent: validateEvent, keepExpired: true });
		this.ingestionBudget = new IngestionResidencyBudget(limits);
		this.remove$.subscribe((event) => this.ingestionBudget.release(event.id));
	}

	override getReplaceable(
		kind: number,
		pubkey: string,
		identifier?: string
	): NostrEvent | undefined {
		if (kind === 0) {
			const direct = super.getReplaceable(0, pubkey);
			if (direct) return direct;
			const profiles = this.getByFilters([{ kinds: [0], authors: [pubkey] }]);
			if (profiles.length === 0) return undefined;
			return profiles.reduce((best, candidate) =>
				candidate.created_at > best.created_at ||
				(candidate.created_at === best.created_at && candidate.id < best.id)
					? candidate
					: best
			);
		}
		return super.getReplaceable(kind, pubkey, identifier);
	}

	override add(input: unknown, fromRelay?: string): NostrEvent | null {
		const result = validateIncomingEvent(input);
		if (!result.valid) return null;
		const event = result.event;
		const duplicate = this.getEvent(event.id);
		if (duplicate) return duplicate;
		const replaceTargets: NostrEvent[] = [];
		// Check stale replaceable versions before reserving, but only AFTER signature
		// validation (upstream's stale-version shortcut precedes its verifier).
		if (!this.keepOldVersions && (event.kind === 0 || event.kind === 37300)) {
			if (event.kind === 0) {
				// NIP-01: kind 0 is replaceable by (kind, pubkey) only; ignore any 'd' tags.
				const existingProfiles = this.getByFilters([{ kinds: [0], authors: [event.pubkey] }]);
				if (existingProfiles.length > 0) {
					const best = existingProfiles.reduce((winner, candidate) =>
						candidate.created_at > winner.created_at ||
						(candidate.created_at === winner.created_at && candidate.id < winner.id)
							? candidate
							: winner
					);
					if (
						best.created_at > event.created_at ||
						(best.created_at === event.created_at && best.id <= event.id)
					) {
						return best;
					}
					replaceTargets.push(...existingProfiles);
				}
			} else {
				const identifier = event.tags.find((tag) => tag[0] === 'd')?.[1];
				const existing = super.getReplaceable(event.kind, event.pubkey, identifier);
				if (existing) {
					if (
						existing.created_at > event.created_at ||
						(existing.created_at === event.created_at && existing.id <= event.id)
					) {
						return existing;
					}
					if (existing.created_at === event.created_at && event.id < existing.id) {
						replaceTargets.push(existing);
					}
				}
			}
		}
		// Replacement also needs admission headroom. Preserve the old event if full;
		// upstream emits insert before remove, so never borrow the old allocation.
		if (!this.ingestionBudget.reserve(event.id, result.residentBytes)) return null;
		try {
			for (const target of replaceTargets) this.remove(target);
			return super.add(event, fromRelay);
		} catch {
			return null;
		} finally {
			if (!this.hasEvent(event.id)) this.ingestionBudget.release(event.id);
		}
	}

	// Upstream update() can insert without verification or insert$ accounting.
	override update(event: NostrEvent): boolean {
		if (this.getEvent(event.id) !== event) return false;
		return super.update(event);
	}

	// Upstream prune bypasses remove$. Financial evidence is never auto-pruned.
	override prune(): number {
		return 0;
	}
}

export const eventStore = new BoundedEventStore();
/** Subscribe BEFORE opening relay scopes; replayed sticky exhaustion means truncated. */
export const ingestionCapacity$ = eventStore.ingestionBudget.capacity$;
export function getIngestionCapacity() {
	return eventStore.ingestionBudget.state;
}
