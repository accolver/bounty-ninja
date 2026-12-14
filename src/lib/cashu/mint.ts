/** Lazy, authorized, bounded and single-flight Cashu wallet initialization. */
import type { RequestFn, Wallet } from '@cashu/cashu-ts';
import { getCashu } from './lazy';
import { getDefaultMint } from '$lib/utils/env';
import { MintConnectionError } from './types';
import { availability } from '$lib/stores/availability.svelte';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { BoundedAsyncExecutor, type AsyncWorkContext } from '$lib/utils/bounded-async';
import {
	assertMintAccess,
	MintAccessDeniedError,
	normalizeMintAccessUrl,
	type MintAccess
} from './mint-access';

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 3000;
const FAILURE_CACHE_TTL_MS = 5 * 60 * 1000;
/** Hard transport limits apply to headers AND body, including SDK POST requests. */
export const MINT_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_MINT_RESPONSE_BYTES = 1024 * 1024;
const NUT00_PROOF_ALREADY_SPENT_CODE = 11001;

/** Safe, body-redacted error for NUT-00 already-spent (11001) mint responses. */
export class MintProofSpentError extends Error {
	readonly code = NUT00_PROOF_ALREADY_SPENT_CODE;
	constructor() {
		super('Mint reported proofs already spent');
		this.name = 'MintProofSpentError';
	}
}

type CacheEntry = { wallet: Wallet } | { failedAt: number };
interface InFlightCaller {
	access: MintAccess | undefined;
}
interface InFlightEntry {
	promise: Promise<Wallet>;
	callers: Set<InFlightCaller>;
}
// Positive and negative entries share one LRU budget; Mint lives inside Wallet.
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
const initialization = new BoundedAsyncExecutor();

function assertAnyCallerAuthorized(url: string, callers: ReadonlySet<InFlightCaller>): void {
	for (const caller of callers) {
		try {
			assertMintAccess(url, caller.access);
			return;
		} catch {
			// Check whether another active caller still authorizes this mint.
		}
	}
	throw new MintAccessDeniedError();
}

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
					const parsed = JSON.parse(json) as unknown;
					if (!response.ok) {
						if (
							parsed &&
							typeof parsed === 'object' &&
							!Array.isArray(parsed) &&
							(parsed as { code?: unknown }).code === NUT00_PROOF_ALREADY_SPENT_CODE
						) {
							throw new MintProofSpentError();
						}
						throw new Error('Mint request failed');
					}
					return parsed as T;
				} finally {
					reader.releaseLock();
					reader = undefined;
				}
			})();
			return await Promise.race([request, aborted]);
		} catch (error) {
			abort();
			if (error instanceof MintProofSpentError) {
				throw error;
			}
			// A failed/aborted POST may have spent proofs. Do not retry it here;
			// the existing operation driver must preserve its uncertain recovery state.
			// Never expose bodies or mint-controlled/JSON-parser error payloads.
			// eslint-disable-next-line preserve-caught-error -- intentionally redact mint/parser error payloads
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
	callers: ReadonlySet<InFlightCaller>,
	context: AsyncWorkContext
): Promise<void> {
	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		context.throwIfStale();
		assertAnyCallerAuthorized(url, callers);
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
	const caller: InFlightCaller = { access };
	let entry = inFlight.get(url);
	if (!entry) {
		const callers = new Set<InFlightCaller>([caller]);
		const promise = initialization.submit(async (context) => {
			context.throwIfStale();
			assertAnyCallerAuthorized(url, callers);
			availability.checkingMint();
			try {
				const cashu = await getCashu();
				context.throwIfStale();
				assertAnyCallerAuthorized(url, callers);
				const wallet = new cashu.Wallet(new cashu.Mint(url, { customRequest: mintRequest(url) }), {
					unit: 'sat'
				});
				await initializeWallet(wallet, url, callers, context);
				context.throwIfStale();
				assertAnyCallerAuthorized(url, callers);
				remember(url, { wallet });
				availability.mintReady();
				return wallet;
			} catch (error) {
				context.throwIfStale();
				if (error instanceof MintConnectionError) {
					try {
						assertAnyCallerAuthorized(url, callers);
						remember(url, { failedAt: Date.now() });
						availability.mintUnavailable();
					} catch {
						// Consent was revoked before the connection failed; do not cache or mutate availability.
					}
				}
				throw error;
			}
		});
		entry = { promise, callers };
		// Overflow is already rejected; do not retain unbounded rejected entries.
		if (
			inFlight.size <
			SECURITY_LIMITS.maxVerificationConcurrency + SECURITY_LIMITS.maxVerificationQueue
		) {
			inFlight.set(url, entry);
		}
	} else {
		entry.callers.add(caller);
	}
	try {
		const wallet = await entry.promise;
		assertMintAccess(url, access);
		return wallet;
	} finally {
		entry.callers.delete(caller);
		if (inFlight.get(url) === entry && entry.callers.size === 0) {
			inFlight.delete(url);
		}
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
