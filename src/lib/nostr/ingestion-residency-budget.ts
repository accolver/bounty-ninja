import { BehaviorSubject } from 'rxjs';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

export interface ResidencyLimits {
	maxEvents: number;
	maxBytes: number;
}

export interface IngestionCapacityState {
	readonly residentEvents: number;
	readonly residentBytes: number;
	/** Sticky until an explicit empty-store/public-cache reset. */
	readonly exhausted: boolean;
	readonly reason: 'resident-count' | 'resident-bytes' | null;
	readonly generation: number;
}

export class IngestionResidencyBudget {
	private readonly entries = new Map<string, number>();
	private readonly subject = new BehaviorSubject<IngestionCapacityState>(
		Object.freeze({
			residentEvents: 0,
			residentBytes: 0,
			exhausted: false,
			reason: null,
			generation: 0
		})
	);
	readonly capacity$ = this.subject.asObservable();
	readonly limits: Readonly<ResidencyLimits>;

	constructor(limits: Partial<ResidencyLimits> = {}) {
		this.limits = Object.freeze({
			maxEvents: limits.maxEvents ?? SECURITY_LIMITS.maxResidentEvents,
			maxBytes: limits.maxBytes ?? SECURITY_LIMITS.maxResidentBytes
		});
		for (const value of Object.values(this.limits)) {
			if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid residency limit');
		}
	}

	get state(): IngestionCapacityState {
		return this.subject.value;
	}

	reserve(id: string, bytes: number): boolean {
		if (this.entries.has(id)) return true;
		const reason =
			this.entries.size >= this.limits.maxEvents
				? 'resident-count'
				: this.state.residentBytes + bytes > this.limits.maxBytes
					? 'resident-bytes'
					: null;
		if (reason) {
			if (!this.state.exhausted)
				this.subject.next(Object.freeze({ ...this.state, exhausted: true, reason }));
			return false;
		}
		this.entries.set(id, bytes);
		this.subject.next(
			Object.freeze({
				...this.state,
				residentEvents: this.entries.size,
				residentBytes: this.state.residentBytes + bytes
			})
		);
		return true;
	}

	release(id: string): void {
		const bytes = this.entries.get(id);
		if (bytes === undefined) return;
		this.entries.delete(id);
		this.subject.next(
			Object.freeze({
				...this.state,
				residentEvents: this.entries.size,
				residentBytes: this.state.residentBytes - bytes
			})
		);
	}

	/** Refuse to erase accounting while evidence is still resident. */
	reset(): void {
		if (this.entries.size)
			throw new Error('Clear the public EventStore before resetting its budget');
		this.subject.next(
			Object.freeze({
				residentEvents: 0,
				residentBytes: 0,
				exhausted: false,
				reason: null,
				generation: this.state.generation + 1
			})
		);
	}
}
