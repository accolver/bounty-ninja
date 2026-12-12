/**
 * Validates and normalizes Nostr relay URLs.
 *
 * Requirements:
 * - Must be a valid URL
 * - Must use wss:// in production-like contexts
 * - Must not target localhost/private-network hosts unless allowPrivate is true
 */

import { isPrivateOrReservedHostname } from './network-policy';

export interface RelayUrlValidationResult {
	valid: boolean;
	error?: string;
	normalized?: string;
}

export function normalizeRelayUrl(url: string): string {
	const parsed = new URL(url.trim());
	parsed.protocol = parsed.protocol.toLowerCase();
	parsed.hostname = parsed.hostname.toLowerCase();
	parsed.hash = '';
	parsed.search = '';
	if (parsed.pathname === '/') parsed.pathname = '';
	if (parsed.protocol === 'wss:' && parsed.port === '443') parsed.port = '';
	return parsed.toString().replace(/\/$/, '');
}

export function isValidRelayUrl(
	url: string,
	options: { allowPrivate?: boolean; allowInsecureLocal?: boolean } = {}
): RelayUrlValidationResult {
	try {
		const parsed = new URL(url.trim());
		const strippedHostname = parsed.hostname.replace(/\.+$/, '');
		const isPrivate = isPrivateOrReservedHostname(parsed.hostname);

		if (parsed.protocol !== 'wss:') {
			if (!(options.allowInsecureLocal && isPrivate && parsed.protocol === 'ws:')) {
				return { valid: false, error: 'Must use wss:// protocol' };
			}
		}
		if (!strippedHostname || strippedHostname.length < 3) {
			return { valid: false, error: 'Invalid hostname' };
		}
		if (parsed.username || parsed.password) {
			return { valid: false, error: 'Credentials are not allowed' };
		}
		if (parsed.search || parsed.hash) {
			return { valid: false, error: 'Query strings and fragments are not allowed' };
		}
		if (isPrivate && !options.allowPrivate) {
			return { valid: false, error: 'Private-network relay URLs are not allowed' };
		}
		return { valid: true, normalized: normalizeRelayUrl(url) };
	} catch {
		return { valid: false, error: 'Invalid URL format' };
	}
}
