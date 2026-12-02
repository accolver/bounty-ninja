// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
	AsyncQueueOverflowError,
	AsyncWorkAbortedError,
	AsyncWorkResetError,
	BoundedAsyncExecutor,
	type AsyncWorkContext
} from '$lib/utils/bounded-async';

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

describe('bounded async executor', () => {
	it('rejects pre-aborted work without admitting or invoking it', async () => {
		const executor = new BoundedAsyncExecutor();
		const controller = new AbortController();
		controller.abort('sensitive cancellation reason');
		const task = vi.fn();
		await expect(executor.submit(task, { signal: controller.signal })).rejects.toThrow(
			'Async work was cancelled'
		);
		expect(task).not.toHaveBeenCalled();
		expect(executor.activeCount).toBe(0);
		expect(executor.pendingCount).toBe(0);
	});

	it('removes cancelled pending work immediately and makes capacity reusable', async () => {
		const executor = new BoundedAsyncExecutor({ concurrency: 1, maxPending: 1 });
		const gate = deferred();
		const running = executor.submit(() => gate.promise);
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, 'removeEventListener');
		const task = vi.fn();
		const cancelled = executor.submit(task, { signal: controller.signal }).catch((error) => error);
		controller.abort();
		expect(await cancelled).toBeInstanceOf(AsyncWorkAbortedError);
		expect(executor.pendingCount).toBe(0);
		expect(executor.activeCount).toBe(1);
		expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
		const fresh = executor.submit(() => 42);
		gate.resolve();
		await running;
		expect(await fresh).toBe(42);
		expect(task).not.toHaveBeenCalled();
	});

	it('rejects an active caller promptly but retains its slot until actual settlement', async () => {
		const executor = new BoundedAsyncExecutor({ concurrency: 1 });
		const gate = deferred();
		const controller = new AbortController();
		const mutation = vi.fn();
		let signal!: AbortSignal;
		const cancelled = executor
			.submit(
				async (context) => {
					signal = context.signal;
					await gate.promise;
					context.throwIfStale();
					mutation();
				},
				{ signal: controller.signal }
			)
			.catch((error) => error);
		await Promise.resolve();
		controller.abort();
		expect(await cancelled).toBeInstanceOf(AsyncWorkAbortedError);
		expect(signal.aborted).toBe(true);
		const freshTask = vi.fn(() => 'fresh');
		const fresh = executor.submit(freshTask);
		await Promise.resolve();
		expect(freshTask).not.toHaveBeenCalled();
		expect(executor.activeCount).toBe(1);
		gate.resolve();
		expect(await fresh).toBe('fresh');
		expect(mutation).not.toHaveBeenCalled();
		expect(executor.activeCount).toBe(0);
	});

	it('removes external listeners on successful completion and reset', async () => {
		const executor = new BoundedAsyncExecutor();
		const first = new AbortController();
		const removeFirst = vi.spyOn(first.signal, 'removeEventListener');
		await executor.submit(() => 1, { signal: first.signal });
		expect(removeFirst).toHaveBeenCalledWith('abort', expect.any(Function));
		const second = new AbortController();
		const removeSecond = vi.spyOn(second.signal, 'removeEventListener');
		const task = vi.fn();
		const reset = executor.submit(task, { signal: second.signal }).catch((error) => error);
		executor.reset();
		expect(await reset).toBeInstanceOf(AsyncWorkResetError);
		expect(removeSecond).toHaveBeenCalledWith('abort', expect.any(Function));
		expect(task).not.toHaveBeenCalled();
	});
	it('admits exactly four active and 256 pending, rejects overflow without running it', async () => {
		const executor = new BoundedAsyncExecutor();
		const gate = deferred();
		let active = 0;
		let peak = 0;
		const jobs = Array.from({ length: 260 }, () =>
			executor.submit(async () => {
				peak = Math.max(peak, ++active);
				await gate.promise;
				active--;
			})
		);
		const overflow = vi.fn();
		await expect(executor.submit(overflow)).rejects.toBeInstanceOf(AsyncQueueOverflowError);
		expect(executor.activeCount).toBe(4);
		expect(executor.pendingCount).toBe(256);
		expect(overflow).not.toHaveBeenCalled();
		gate.resolve();
		await Promise.all(jobs);
		expect(peak).toBe(4);
		expect(executor.activeCount).toBe(0);
		expect(executor.pendingCount).toBe(0);
	});

	it('releases slots for synchronous throws and rejected promises in FIFO order', async () => {
		const executor = new BoundedAsyncExecutor({ concurrency: 1 });
		const order: number[] = [];
		const jobs = [
			executor.submit(() => {
				order.push(1);
				throw new Error('sync');
			}),
			executor.submit(async () => {
				order.push(2);
				throw new Error('async');
			}),
			executor.submit(() => {
				order.push(3);
				return 42;
			})
		];
		const result = await Promise.allSettled(jobs);
		expect(result.map((entry) => entry.status)).toEqual(['rejected', 'rejected', 'fulfilled']);
		expect(order).toEqual([1, 2, 3]);
		expect(executor.activeCount).toBe(0);
		await expect(executor.submit(() => 7)).resolves.toBe(7);
	});

	it('reset rejects all old callers and holds physical slots until stale work settles', async () => {
		const executor = new BoundedAsyncExecutor({ concurrency: 1 });
		const gate = deferred();
		let context!: AsyncWorkContext;
		const mutation = vi.fn();
		const old = executor.submit(async (ctx) => {
			context = ctx;
			await gate.promise;
			ctx.throwIfStale();
			mutation();
		});
		const queuedTask = vi.fn();
		const queued = executor.submit(queuedTask);
		const oldResults = Promise.allSettled([old, queued]);
		await Promise.resolve();
		executor.reset();
		expect(context.signal.aborted).toBe(true);
		expect(context.isCurrent()).toBe(false);
		for (const result of await oldResults) {
			expect(result.status).toBe('rejected');
			if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(AsyncWorkResetError);
		}
		const freshTask = vi.fn(() => 42);
		const fresh = executor.submit(freshTask);
		await Promise.resolve();
		expect(freshTask).not.toHaveBeenCalled();
		expect(executor.activeCount).toBe(1);
		gate.resolve();
		await expect(fresh).resolves.toBe(42);
		expect(mutation).not.toHaveBeenCalled();
		expect(queuedTask).not.toHaveBeenCalled();
		expect(executor.activeCount).toBe(0);
	});

	it('suppresses an unguarded stale return or late rejection and can reset repeatedly', async () => {
		const executor = new BoundedAsyncExecutor({ concurrency: 1 });
		const gate = deferred<number>();
		const stale = executor.submit(() => gate.promise).catch((error) => error);
		await Promise.resolve();
		executor.reset();
		executor.reset();
		expect(await stale).toBeInstanceOf(AsyncWorkResetError);
		const fresh = executor.submit(() => 'fresh');
		gate.reject(new Error('late'));
		await expect(fresh).resolves.toBe('fresh');
	});

	it.each([{ concurrency: 0 }, { concurrency: 5 }, { maxPending: 257 }, { maxPending: -1 }])(
		'rejects invalid or raised ceilings %j',
		(options) => {
			expect(() => new BoundedAsyncExecutor(options)).toThrow(RangeError);
		}
	);
});
