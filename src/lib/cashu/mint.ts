/** Lazy, authorized, bounded and single-flight Cashu wallet initialization. */
import type { RequestFn, Wallet } from '@cashu/cashu-ts';
import { getCashu } from './lazy';
import { getDefaultMint } from '$lib/utils/env';
import { MintConnectionError } from './types';
import { availability } from '$lib/stores/availability.svelte';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { BoundedAsyncExecutor, type AsyncWorkContext } from '$lib/utils/bounded-async';
import { assertMintAccess, normalizeMintAccessUrl, type MintAccess } from './mint-access';

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 3000;
const FAILURE_CACHE_TTL_MS = 5 * 60 * 1000;
/** Hard transport limits apply to headers AND body, including SDK POST requests. */
export const MINT_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_MINT_RESPONSE_BYTES = 1024 * 1024;
type CacheEntry = { wallet: Wallet } | { failedAt: number };
// Positive and negative entries share one LRU budget; Mint lives inside Wallet.
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<Wallet>>();
const initialization = new BoundedAsyncExecutor();

/** Keep SDK requests inside this mint and prevent redirects/cookies bypassing policy. */
function mintRequest(mint: string): RequestFn {
	return async <T>({ endpoint, requestBody, headers, ...options }: Parameters<RequestFn>[0]) => {
		const target = normalizeMintAccessUrl(endpoint);
		if (target !== mint && !target.startsWith(`${mint}/`)) {
			throw new Error('Mint request escaped its authorized scope');
		}
		const controller = new AbortController();
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let rejectAbort!: (error: Error) => void;
		const aborted = new Promise<never>((_resolve, reject) => {
			rejectAbort = reject;
		});
		const abort = () => {
			controller.abort();
			void reader?.cancel().catch(() => {});
			rejectAbort(new Error('Mint request failed'));
		};
		const timer = setTimeout(abort, MINT_REQUEST_TIMEOUT_MS);
		options.signal?.addEventListener('abort', abort, { once: true });
		try {
			const request = (async () => {
				if (options.signal?.aborted) throw new Error('Mint request failed');
				const response = await fetch(target, {
					...options,
					method: options.method ?? (requestBody ? 'POST' : 'GET'),
					headers: { ...headers, 'Content-Type': 'application/json' },
					body: requestBody ? JSON.stringify(requestBody) : undefined,
					signal: controller.signal,
					credentials: 'omit',
					redirect: 'error',
					referrerPolicy: 'no-referrer'
				});
				if (
					controller.signal.aborted ||
					!response.ok ||
					!response.body ||
					Number(response.headers.get('content-length')) > MAX_MINT_RESPONSE_BYTES
				) {
					void response.body?.cancel().catch(() => {});
					throw new Error('Mint request failed');
				}
				reader = response.body.getReader();
				try {
					const bytes = new Uint8Array(MAX_MINT_RESPONSE_BYTES);
					let size = 0;
					let chunks = 0;
					while (true) {
						const { value, done } = await reader.read();
						if (controller.signal.aborted) throw new Error('Mint request failed');
						if (done) break;
						// Bound decoded bytes even with absent/lying/compressed Content-Length.
						// Bound empty/tiny chunk loops too, so they cannot starve the deadline.
						if (size + value.byteLength > MAX_MINT_RESPONSE_BYTES || ++chunks > 16_384) {
							void reader.cancel().catch(() => {});
							throw new Error('Mint request failed');
						}
						bytes.set(value, size);
						size += value.byteLength;
					}
					const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
					return JSON.parse(json) as T;
				} finally {
					reader.releaseLock();
					reader = undefined;
				}
			})();
			return await Promise.race([request, aborted]);
		} catch {
			abort();
			// A failed/aborted POST may have spent proofs. Do not retry it here;
			// the existing operation driver must preserve its uncertain recovery state.
			// Never expose bodies or mint-controlled/JSON-parser error payloads.
			throw new Error('Mint request failed');
		} finally {
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', abort);
		}
	};
}

function remember(url: string, entry: CacheEntry): void {
	cache.delete(url);
	cache.set(url, entry);
	while (cache.size > SECURITY_LIMITS.maxMintCacheEntries) {
		cache.delete(cache.keys().next().value!);
	}
}

async function initializeWallet(
	wallet: Wallet,
	url: string,
	access: MintAccess | undefined,
	context: AsyncWorkContext
): Promise<void> {
	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		context.throwIfStale();
		assertMintAccess(url, access);
		try {
			await wallet.loadMint();
			return;
		} catch {
			context.throwIfStale();
			if (attempt < MAX_RETRIES) {
				await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
			}
		}
	}
	// Never retain/log a mint-supplied error or sensitive payload.
	throw new MintConnectionError(url);
}

/**
 * Configured public HTTPS mint is allowed without a capability. Every other
 * mint requires createMintAccess({ expectedMint, allowMintContact: true }).
 * Authorization is checked even on a warm cache or a coalesced initialization.
 */
export async function getWallet(mintUrl?: string, access?: MintAccess): Promise<Wallet> {
	const url = assertMintAccess(mintUrl ?? getDefaultMint(), access);
	const cached = cache.get(url);
	if (cached && 'wallet' in cached) {
		remember(url, cached);
		availability.mintReady();
		return cached.wallet;
	}
	if (cached && 'failedAt' in cached) {
		if (Date.now() - cached.failedAt < FAILURE_CACHE_TTL_MS) {
			availability.mintUnavailable();
			throw new MintConnectionError(url);
		}
		cache.delete(url);
	}
	let pending = inFlight.get(url);
	if (!pending) {
		pending = initialization.submit(async (context) => {
			context.throwIfStale();
			assertMintAccess(url, access);
			availability.checkingMint();
			try {
				const cashu = await getCashu();
				context.throwIfStale();
				assertMintAccess(url, access);
				const wallet = new cashu.Wallet(new cashu.Mint(url, { customRequest: mintRequest(url) }), {
					unit: 'sat'
				});
				await initializeWallet(wallet, url, access, context);
				context.throwIfStale();
				assertMintAccess(url, access);
				remember(url, { wallet });
				availability.mintReady();
				return wallet;
			} catch (error) {
				context.throwIfStale();
				if (error instanceof MintConnectionError) {
					remember(url, { failedAt: Date.now() });
					availability.mintUnavailable();
				}
				throw error;
			}
		});
		// Overflow is already rejected; do not retain unbounded rejected entries.
		if (
			inFlight.size <
			SECURITY_LIMITS.maxVerificationConcurrency + SECURITY_LIMITS.maxVerificationQueue
		) {
			inFlight.set(url, pending);
		}
	}
	try {
		const wallet = await pending;
		assertMintAccess(url, access);
		return wallet;
	} finally {
		if (inFlight.get(url) === pending) inFlight.delete(url);
	}
}

export async function getWalletForMint(mintUrl: string, access?: MintAccess): Promise<Wallet> {
	return getWallet(mintUrl, access);
}

export async function getDefaultWallet(): Promise<Wallet> {
	return getWallet();
}

/** Reset rejects old work; a stale initialization cannot repopulate the cache. */
export function clearWalletCache(): void {
	initialization.reset();
	cache.clear();
	inFlight.clear();
}
