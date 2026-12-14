import type { Proof } from '@cashu/cashu-ts';
import type { ProofIdentity } from './types';
import { getCashu } from './lazy';
import { normalizePublicHttpsUrl } from '$lib/utils/network-policy';

function parseIpv6Groups(host: string): number[] | null {
	if (!host.startsWith('[') || !host.endsWith(']')) return null;
	const inner = host.slice(1, -1);
	if (!inner || inner.includes('%') || inner.includes('.')) return null;
	const parts = inner.split('::');
	if (parts.length > 2) return null;
	const left = parts[0] ? parts[0].split(':') : [];
	const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
	const groups =
		parts.length === 1
			? left
			: left.length + right.length < 8
				? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
				: null;
	if (!groups || groups.length !== 8) return null;
	const parsed: number[] = [];
	for (const group of groups) {
		if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
		const value = Number.parseInt(group, 16);
		if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
		parsed.push(value);
	}
	return parsed;
}

/**
 * Normalize a mint URL for financial identity, equality, and mint-access checks.
 * Pure literal-address policy with no runtime env dependency: rejects non-HTTPS,
 * private/reserved/single-label/non-global hosts, credentials, queries, fragments,
 * backslashes, whitespace, and control characters.
 */
export function normalizeMintUrl(value: string): string {
	// Also reject empty query/fragment/credentials and parser-stripped controls.
	if (/[\p{Cc}?#@\\\s]/u.test(value)) {
		throw new Error('Mint URL contains disallowed characters');
	}
	const normalized = normalizePublicHttpsUrl(value);
	if (!normalized) {
		throw new Error('Mint URL must be a valid public HTTPS URL');
	}
	const url = new URL(normalized);
	const host = url.hostname;
	if (host.startsWith('[')) {
		const groups = parseIpv6Groups(host);
		if (!groups) throw new Error('Mint URL IPv6 host is invalid');
		const [first, second] = groups;
		// Only native public global unicast 2000::/3; exclude 6to4 (2002::/16),
		// IETF protocol assignments (2001:0000::/23), and documentation (2001:db8::/32).
		if (
			!Number.isInteger(first) ||
			!Number.isInteger(second) ||
			first < 0x2000 ||
			first > 0x3fff ||
			first === 0x2002 ||
			(first === 0x2001 && (second <= 0x01ff || second === 0x0db8))
		) {
			throw new Error('Mint URL IPv6 host is not native global unicast');
		}
	} else if (
		!host.includes('.') ||
		host.endsWith('.') ||
		/(^|\.)(localhost|local|internal|lan|home|onion)$/.test(host) ||
		!host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	) {
		throw new Error('Mint URL hostname is not an allowed public domain');
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Derive the mint-scoped NUT-00 proof identity from hash_to_curve(secret). */
export async function getProofIdentity(
	mint: string,
	proof: Pick<Proof, 'secret'>
): Promise<ProofIdentity> {
	const { hashToCurve } = await getCashu();
	const y = hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true);
	return `${normalizeMintUrl(mint)}#${y}` as ProofIdentity;
}

export async function getProofIdentities(
	mint: string,
	proofs: readonly Pick<Proof, 'secret'>[]
): Promise<readonly ProofIdentity[]> {
	return Promise.all(proofs.map((proof) => getProofIdentity(mint, proof)));
}
