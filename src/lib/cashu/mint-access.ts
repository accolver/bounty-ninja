import { getDefaultMint } from '$lib/utils/env';
import { normalizePublicHttpsUrl } from '$lib/utils/network-policy';

declare const mintAccessBrand: unique symbol;
/** Opaque, memory-only permission for one expected mint, never a URL allowlist. */
export interface MintAccess {
	readonly [mintAccessBrand]: true;
}

export class MintAccessDeniedError extends Error {
	constructor() {
		super('Mint contact is not authorized for this URL');
		this.name = 'MintAccessDeniedError';
	}
}

export const MINT_ACCESS_TTL_MS = 60_000;
const capabilities = new WeakMap<MintAccess, { mint: string; expires: number }>();

/**
 * Literal-address policy only. Browsers do not expose DNS resolution/pinning;
 * a public hostname may resolve to a private address (including DNS rebinding).
 * This cannot promise DNS-level isolation. No local-development exception.
 */
export function normalizeMintAccessUrl(value: string): string {
	try {
		// Also reject empty query/fragment/credentials and parser-stripped controls.
		if (/[\p{Cc}?#@\\\s]/u.test(value)) throw new MintAccessDeniedError();
		const normalized = normalizePublicHttpsUrl(value);
		if (!normalized) throw new MintAccessDeniedError();
		const url = new URL(normalized);
		const host = url.hostname;
		if (host.startsWith('[')) {
			// Only native public global unicast; exclude mapped/translation/tunnel ranges.
			const first = Number.parseInt(host.slice(1).split(':')[0], 16);
			const second = Number.parseInt(host.slice(1).split(':')[1] || '0', 16);
			if (
				first < 0x2000 ||
				first > 0x3fff ||
				first === 0x2002 ||
				(first === 0x2001 && second <= 0x01ff)
			) {
				throw new MintAccessDeniedError();
			}
		} else if (
			!host.includes('.') ||
			host.endsWith('.') ||
			/(^|\.)(localhost|local|internal|lan|home|onion)$/.test(host) ||
			!host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
		) {
			throw new MintAccessDeniedError();
		}
		return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
	} catch {
		throw new MintAccessDeniedError();
	}
}

/**
 * Call only after the caller's scoped consent and expected-mint checks.
 * `allowMintContact` is required; false never mints a capability, even for the
 * configured mint. Automatic event consumers must not supply a default true.
 */
export function createMintAccess(options: {
	expectedMint: string;
	allowMintContact: boolean;
}): MintAccess {
	if (options.allowMintContact !== true) throw new MintAccessDeniedError();
	const mint = normalizeMintAccessUrl(options.expectedMint);
	const access = Object.freeze({}) as MintAccess;
	capabilities.set(access, { mint, expires: Date.now() + MINT_ACCESS_TTL_MS });
	return access;
}

export function revokeMintAccess(access: MintAccess): void {
	capabilities.delete(access);
}

/** Check before caches/in-flight joins as well as before starting queued work. */
export function assertMintAccess(mintUrl: string, access?: MintAccess): string {
	const mint = normalizeMintAccessUrl(mintUrl);
	if (access !== undefined) {
		const capability = capabilities.get(access);
		if (!capability || capability.mint !== mint || Date.now() >= capability.expires) {
			throw new MintAccessDeniedError();
		}
		return mint;
	}
	let configured: string | undefined;
	try {
		configured = normalizeMintAccessUrl(getDefaultMint());
	} catch {
		// Invalid configuration grants no implicit network access.
	}
	if (mint !== configured) throw new MintAccessDeniedError();
	return mint;
}
