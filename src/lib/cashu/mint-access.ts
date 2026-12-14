import { getDefaultMint } from '$lib/utils/env';
import { normalizeMintUrl } from './proof-identity';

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
		return normalizeMintUrl(value);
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
