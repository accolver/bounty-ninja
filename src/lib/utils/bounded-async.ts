import { SECURITY_LIMITS } from './security-limits';

export class AsyncQueueOverflowError extends Error {
	constructor() {
		super('Async work queue is full');
		this.name = 'AsyncQueueOverflowError';
	}
}

export class AsyncWorkResetError extends Error {
	constructor() {
		super('Async work belongs to a reset lifecycle');
		this.name = 'AsyncWorkResetError';
	}
}

export class AsyncWorkAbortedError extends Error {
	constructor() {
		super('Async work was cancelled');
		this.name = 'AbortError';
	}
}

export interface AsyncWorkContext {
	readonly signal: AbortSignal;
	isCurrent(): boolean;
	/** Call immediately before publishing side effects after an await. */
	throwIfStale(): void;
}

interface Work {
	cancel: (error: Error) => void;
	run: () => Promise<void>;
}

/**
 * FIFO admission with hard ceilings, including when tasks throw synchronously.
 * Reset rejects queued/running callers and aborts their signals. Uncooperative
 * running tasks retain their slots until they really settle: reset cannot turn
 * four outstanding tasks into eight. Stale results never resolve. Per-task
 * signals promptly remove pending work without cancelling unrelated tasks.
 * Tasks must use the context guard for their own externally visible mutations.
 * Do not await nested submissions to the same executor from a running task.
 */
export class BoundedAsyncExecutor {
	readonly concurrency: number;
	readonly maxPending: number;
	private generation = 0;
	private pending: Work[] = [];
	private active = new Set<Work>();

	constructor(options: { concurrency?: number; maxPending?: number } = {}) {
		this.concurrency = options.concurrency ?? SECURITY_LIMITS.maxVerificationConcurrency;
		this.maxPending = options.maxPending ?? SECURITY_LIMITS.maxVerificationQueue;
		if (
			!Number.isInteger(this.concurrency) ||
			this.concurrency < 1 ||
			this.concurrency > SECURITY_LIMITS.maxVerificationConcurrency ||
			!Number.isInteger(this.maxPending) ||
			this.maxPending < 0 ||
			this.maxPending > SECURITY_LIMITS.maxVerificationQueue
		) {
			throw new RangeError('Invalid async work limits');
		}
	}

	get activeCount(): number {
		return this.active.size;
	}

	get pendingCount(): number {
		return this.pending.length;
	}

	submit<T>(
		task: (context: AsyncWorkContext) => T | PromiseLike<T>,
		options: { signal?: AbortSignal } = {}
	): Promise<T> {
		if (options.signal?.aborted) return Promise.reject(new AsyncWorkAbortedError());
		if (this.active.size >= this.concurrency && this.pending.length >= this.maxPending) {
			return Promise.reject(new AsyncQueueOverflowError());
		}
		const generation = this.generation;
		const controller = new AbortController();
		const isCurrent = () => generation === this.generation && !controller.signal.aborted;
		const context: AsyncWorkContext = {
			signal: controller.signal,
			isCurrent,
			throwIfStale: () => {
				if (generation !== this.generation) throw new AsyncWorkResetError();
				if (controller.signal.aborted) throw new AsyncWorkAbortedError();
			}
		};
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => work.cancel(new AsyncWorkAbortedError());
			const cleanup = () => options.signal?.removeEventListener('abort', onAbort);
			const work: Work = {
				cancel: (error) => {
					cleanup();
					reject(error);
					const index = this.pending.indexOf(work);
					if (index !== -1) this.pending.splice(index, 1);
					// Active work retains its slot until its actual promise settles.
					controller.abort();
					this.drain();
				},
				run: async () => {
					try {
						context.throwIfStale();
						const result = await task(context);
						context.throwIfStale();
						resolve(result);
					} catch (error) {
						reject(error);
					} finally {
						cleanup();
						this.active.delete(work);
						this.drain();
					}
				}
			};
			options.signal?.addEventListener('abort', onAbort, { once: true });
			this.pending.push(work);
			this.drain();
		});
	}

	reset(): void {
		this.generation++;
		const pending = this.pending.splice(0);
		for (const work of [...pending, ...this.active]) {
			work.cancel(new AsyncWorkResetError());
		}
	}

	private drain(): void {
		while (this.active.size < this.concurrency && this.pending.length > 0) {
			const work = this.pending.shift()!;
			this.active.add(work);
			// Defer task invocation so admission and single-flight registration are atomic.
			void Promise.resolve().then(work.run);
		}
	}
}
