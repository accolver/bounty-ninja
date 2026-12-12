// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestFn } from '@cashu/cashu-ts';
const mocks = vi.hoisted(() => ({
	mint: 'https://mint.example',
	load: vi.fn(async () => {}),
	ready: vi.fn(),
	unavailable: vi.fn(),
	construct: vi.fn()
}));
vi.mock('$lib/utils/env', () => ({ getDefaultMint: () => mocks.mint }));
vi.mock('$lib/stores/availability.svelte', () => ({
	availability: {
		checkingMint: vi.fn(),
		mintReady: mocks.ready,
		mintUnavailable: mocks.unavailable
	}
}));
vi.mock('$lib/cashu/lazy', () => ({
	getCashu: vi.fn(async () => ({
		Mint: class {
			constructor(url: string, options: unknown) {
				mocks.construct(url, options);
			}
		},
		Wallet: class {
			loadMint = mocks.load;
		}
	}))
}));
import {
	clearWalletCache,
	getWallet,
	MAX_MINT_RESPONSE_BYTES,
	MINT_REQUEST_TIMEOUT_MS,
	MintProofSpentError
} from '$lib/cashu/mint';
import { createMintAccess, MINT_ACCESS_TTL_MS, revokeMintAccess } from '$lib/cashu/mint-access';
import {
	AsyncQueueOverflowError,
	AsyncWorkResetError,
	BoundedAsyncExecutor
} from '$lib/utils/bounded-async';

beforeEach(() => {
	clearWalletCache();
	vi.clearAllMocks();
	mocks.mint = 'https://mint.example';
	mocks.load.mockResolvedValue(undefined);
});
afterEach(() => {
	clearWalletCache();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
function access(mint: string) {
	return createMintAccess({ expectedMint: mint, allowMintContact: true });
}

describe('central wallet access', () => {
	it('keeps a shared wallet initialization alive when one waiting scan is cancelled', async () => {
		let finish!: () => void;
		mocks.load.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				})
		);
		const url = 'https://shared.example';
		const controller = new AbortController();
		const queue = new BoundedAsyncExecutor();
		const first = queue
			.submit(
				async (context) => {
					const wallet = await getWallet(url, access(url));
					context.throwIfStale();
					return wallet;
				},
				{ signal: controller.signal }
			)
			.catch((error) => error);
		await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));
		const second = getWallet(url, access(url));
		controller.abort();
		expect(await first).toMatchObject({ name: 'AbortError' });
		finish();
		await expect(second).resolves.toBeDefined();
		expect(mocks.load).toHaveBeenCalledTimes(1);
	});
	it('times out a hanging POST and releases its executor slot without retrying the spend', async () => {
		vi.useFakeTimers();
		await getWallet();
		const request = mocks.construct.mock.calls[0][1].customRequest as RequestFn;
		let transportSignal!: AbortSignal;
		const fetchMock = vi.fn((_url: string, options: RequestInit) => {
			transportSignal = options.signal!;
			return new Promise<Response>(() => {});
		});
		vi.stubGlobal('fetch', fetchMock);
		const queue = new BoundedAsyncExecutor({ concurrency: 1 });
		const scan = new AbortController();
		const old = queue
			.submit(
				() =>
					request({
						endpoint: 'https://mint.example/v1/swap',
						requestBody: { inputs: ['sensitive'] }
					}),
				{ signal: scan.signal }
			)
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(1);
		scan.abort();
		expect(await old).toMatchObject({ name: 'AbortError' });
		expect(queue.activeCount).toBe(1);
		const nextTask = vi.fn(() => 'next');
		const next = queue.submit(nextTask);
		await vi.advanceTimersByTimeAsync(MINT_REQUEST_TIMEOUT_MS - 2);
		expect(nextTask).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(await next).toBe('next');
		expect(queue.activeCount).toBe(0);
		expect(transportSignal.aborted).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('applies the same finite deadline to a stalled response body', async () => {
		vi.useFakeTimers();
		await getWallet();
		const request = mocks.construct.mock.calls[0][1].customRequest as RequestFn;
		const cancel = vi.fn();
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(new ReadableStream({ cancel })))
		);
		const result = request({ endpoint: 'https://mint.example/v1/info' }).catch((error) => error);
		await vi.advanceTimersByTimeAsync(MINT_REQUEST_TIMEOUT_MS);
		expect(await result).toMatchObject({ message: 'Mint request failed' });
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('honors caller transport cancellation and never sends an already-aborted request', async () => {
		await getWallet();
		const request = mocks.construct.mock.calls[0][1].customRequest as RequestFn;
		const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
		vi.stubGlobal('fetch', fetchMock);
		const caller = new AbortController();
		const result = request({
			endpoint: 'https://mint.example/v1/info',
			signal: caller.signal
		}).catch((error) => error);
		caller.abort('cashuBsecret');
		expect(await result).toMatchObject({ message: 'Mint request failed' });
		await expect(
			request({ endpoint: 'https://mint.example/v1/info', signal: caller.signal })
		).rejects.toThrow('Mint request failed');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each(['advertised', 'streamed'])(
		'rejects %s oversized responses and cancels the body with sanitized errors',
		async (mode) => {
			await getWallet();
			const request = mocks.construct.mock.calls[0][1].customRequest as RequestFn;
			const cancel = vi.fn();
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					if (mode === 'streamed') controller.enqueue(new Uint8Array(MAX_MINT_RESPONSE_BYTES + 1));
				},
				cancel
			});
			vi.stubGlobal(
				'fetch',
				vi.fn(
					async () =>
						new Response(body, {
							headers: {
								'content-length': mode === 'advertised' ? `${MAX_MINT_RESPONSE_BYTES + 1}` : '1'
							}
						})
				)
			);
			await expect(request({ endpoint: 'https://mint.example/v1/keys' })).rejects.toThrow(
				'Mint request failed'
			);
			expect(cancel).toHaveBeenCalledTimes(1);
		}
	);

	it('accepts exactly the byte budget but never exposes malformed JSON payloads', async () => {
		await getWallet();
		const request = mocks.construct.mock.calls[0][1].customRequest as RequestFn;
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(`"${'x'.repeat(MAX_MINT_RESPONSE_BYTES - 2)}"`))
			.mockResolvedValueOnce(new Response('{cashuBsecret malformed mint error'));
		vi.stubGlobal('fetch', fetchMock);
		expect((await request<string>({ endpoint: 'https://mint.example/v1/info' })).length).toBe(
			MAX_MINT_RESPONSE_BYTES - 2
		);
		const warn = vi.spyOn(console, 'warn');
		const error = vi.spyOn(console, 'error');
		await expect(request({ endpoint: 'https://mint.example/v1/info' })).rejects.toThrow(
			/^Mint request failed$/
		);
		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
		warn.mockRestore();
		error.mockRestore();
	});
	it('pins transport scope, rejects redirects, and omits browser credentials', async () => {
		await getWallet();
		const request = mocks.construct.mock.calls[0][1].customRequest as RequestFn;
		const fetchMock = vi.fn(async () => Response.json({ nuts: {} }));
		vi.stubGlobal('fetch', fetchMock);
		await request({ endpoint: 'https://mint.example/v1/info' });
		expect(fetchMock).toHaveBeenCalledWith(
			'https://mint.example/v1/info',
			expect.objectContaining({
				credentials: 'omit',
				redirect: 'error',
				referrerPolicy: 'no-referrer'
			})
		);
		await expect(request({ endpoint: 'https://127.0.0.1/v1/info' })).rejects.toThrow();
		await expect(request({ endpoint: 'https://mint.example.evil/v1/info' })).rejects.toThrow();
		await expect(
			request({ endpoint: 'https://mint.example/v1/info?token=secret' })
		).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
	it('coalesces concurrent initialization and reuses the initialized wallet', async () => {
		const wallets = await Promise.all(Array.from({ length: 20 }, () => getWallet()));
		expect(new Set(wallets).size).toBe(1);
		expect(await getWallet()).toBe(wallets[0]);
		expect(mocks.load).toHaveBeenCalledTimes(1);
	});

	it('checks authorization before joining pending work and before every cache hit', async () => {
		const mint = 'https://other.example';
		const permission = access(mint);
		const pending = getWallet(mint, permission);
		await expect(getWallet(mint)).rejects.toThrow('not authorized');
		await pending;
		await expect(getWallet(mint)).rejects.toThrow('not authorized');
		await expect(getWallet(mint, permission)).resolves.toBeDefined();
		revokeMintAccess(permission);
		await expect(getWallet(mint, permission)).rejects.toThrow('not authorized');
		expect(mocks.load).toHaveBeenCalledTimes(1);
	});

	it('does not let configured-mint changes or expiry authorize cached wallets', async () => {
		vi.useFakeTimers();
		await getWallet();
		mocks.mint = 'https://other.example';
		await expect(getWallet('https://mint.example')).rejects.toThrow();
		const permission = access('https://mint.example');
		await getWallet('https://mint.example', permission);
		vi.advanceTimersByTime(MINT_ACCESS_TTL_MS);
		await expect(getWallet('https://mint.example', permission)).rejects.toThrow();
	});

	it('bounds the LRU cache to 32 entries', async () => {
		const first = await getWallet();
		for (let i = 0; i < 32; i++) {
			const mint = `https://mint${i}.example`;
			await getWallet(mint, access(mint));
		}
		expect(await getWallet()).not.toBe(first);
		expect(mocks.load).toHaveBeenCalledTimes(34);
	});

	it('bounds initialization concurrency and pending admission', async () => {
		let release!: () => void;
		// All active calls share a gate so every physical request can finish.
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.load.mockImplementation(() => gate);
		const jobs = Array.from({ length: 260 }, (_, i) => {
			const mint = `https://mint${i}.example`;
			return getWallet(mint, access(mint));
		});
		const extra = 'https://overflow.example';
		await expect(getWallet(extra, access(extra))).rejects.toBeInstanceOf(AsyncQueueOverflowError);
		expect(mocks.load).toHaveBeenCalledTimes(4);
		release();
		await Promise.all(jobs);
	});

	it('rechecks consent when queued initialization actually starts', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.load.mockImplementation(() => gate);
		const running = Array.from({ length: 4 }, (_, i) => {
			const mint = `https://running${i}.example`;
			return getWallet(mint, access(mint));
		});
		const mint = 'https://queued.example';
		const permission = access(mint);
		const queued = getWallet(mint, permission).catch((error) => error);
		revokeMintAccess(permission);
		release();
		await Promise.all(running);
		expect(await queued).toMatchObject({ name: 'MintAccessDeniedError' });
		expect(mocks.construct).toHaveBeenCalledTimes(4);
	});

	it('counts failed mint entries against the same 32-entry cache budget', async () => {
		vi.useFakeTimers();
		const first = await getWallet();
		mocks.load.mockRejectedValue(new Error('offline'));
		for (let i = 0; i < 32; i++) {
			const mint = `https://offline${i}.example`;
			const failure = getWallet(mint, access(mint)).catch((error) => error);
			await vi.runAllTimersAsync();
			expect(await failure).toBeInstanceOf(Error);
		}
		mocks.load.mockResolvedValue(undefined);
		expect(await getWallet()).not.toBe(first);
		expect(mocks.load).toHaveBeenCalledTimes(66);
	});

	it('prevents cleared initialization from repopulating cache or reporting readiness', async () => {
		let release!: () => void;
		mocks.load.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				})
		);
		const old = getWallet().catch((error) => error);
		await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));
		clearWalletCache();
		expect(await old).toBeInstanceOf(AsyncWorkResetError);
		release();
		await getWallet();
		expect(mocks.load).toHaveBeenCalledTimes(2);
		expect(mocks.ready).toHaveBeenCalledTimes(1);
	});

	it('sanitizes mint errors and coalesces retry failures into the bounded negative cache', async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, 'warn');
		mocks.load.mockRejectedValue(new Error('cashuBsecret raw payload'));
		const jobs = Promise.allSettled([getWallet(), getWallet()]);
		await vi.runAllTimersAsync();
		for (const result of await jobs) {
			expect(result.status).toBe('rejected');
			if (result.status === 'rejected') expect(String(result.reason)).not.toContain('cashuBsecret');
		}
		await expect(getWallet()).rejects.toThrow();
		expect(mocks.load).toHaveBeenCalledTimes(2);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it('keeps coalesced initialization alive for Caller B when Caller A revokes its capability', async () => {
		let finish!: () => void;
		mocks.load.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				})
		);
		const url = 'https://coalesced.example';
		const accessA = access(url);
		const accessB = access(url);

		const reqA = getWallet(url, accessA).catch((error) => error);
		await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));
		const reqB = getWallet(url, accessB);

		revokeMintAccess(accessA);
		finish();

		expect(await reqA).toMatchObject({ name: 'MintAccessDeniedError' });
		await expect(reqB).resolves.toBeDefined();
		expect(mocks.load).toHaveBeenCalledTimes(1);
	});

	it('throws body-redacted MintProofSpentError on NUT-00 11001 already-spent error responses', async () => {
		await getWallet();
		const request = mocks.construct.mock.calls[0][1].customRequest as RequestFn;
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ code: 11001, detail: 'Token cashuBsecret already spent' }),
						{ status: 400, headers: { 'content-type': 'application/json' } }
					)
			)
		);
		const err: unknown = await request({ endpoint: 'https://mint.example/v1/swap' }).catch(
			(e) => e
		);
		expect(err).toBeInstanceOf(MintProofSpentError);
		expect((err as Error).message).not.toContain('cashuBsecret');
	});
});
