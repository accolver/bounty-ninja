import {
	deriveReputation,
	type ReputationProjection,
	type ReputationScore
} from '$lib/reputation/score';

/** Reactive cache populated only from trusted per-bounty financial projections. */
export class ReputationStore {
	#cache = $state<Map<string, ReputationScore>>(new Map());

	getReputation(pubkey: string): ReputationScore {
		const cached = this.#cache.get(pubkey);
		if (cached) return cached;
		// Called from component derivations: reads must not mutate rune state.
		return deriveReputation(pubkey, []);
	}

	setProjections(pubkey: string, projections: readonly ReputationProjection[]): void {
		const updated = new Map(this.#cache);
		updated.set(pubkey, deriveReputation(pubkey, projections));
		this.#cache = updated;
	}

	/** Recompute reputation for a set of active pubkeys in a single batched state update. */
	replaceAll(pubkeys: Iterable<string>, projections: readonly ReputationProjection[]): void {
		const next = new Map<string, ReputationScore>();
		for (const pubkey of pubkeys) {
			next.set(pubkey, deriveReputation(pubkey, projections));
		}
		this.#cache = next;
	}

	destroy(): void {
		this.#cache = new Map();
	}
}

export const reputationStore = new ReputationStore();
