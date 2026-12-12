import { describe, expect, it } from 'vitest';
import { isValidRelayUrl, normalizeRelayUrl } from '$lib/utils/relay-validation';

describe('relay URL validation', () => {
	it('accepts public wss:// relay URLs including domains starting with fc/fd', () => {
		for (const url of [
			'wss://relay.damus.io',
			'wss://fc.example.com',
			'wss://fd-relay.nostr.net',
			'wss://fe80.example.com',
			'wss://[2606:4700:4700::1111]/'
		]) {
			const result = isValidRelayUrl(url);
			expect(result.valid).toBe(true);
			expect(result.normalized).toBeDefined();
		}
	});

	it('rejects private, loopback, trailing-dot, CGNAT, multicast, and reserved relay hosts by default', () => {
		for (const url of [
			'wss://localhost/',
			'wss://localhost./',
			'wss://sub.localhost./',
			'wss://printer.local./',
			'wss://127.0.0.1/',
			'wss://10.0.0.1/',
			'wss://100.64.0.1/',
			'wss://169.254.169.254/',
			'wss://192.168.1.1/',
			'wss://224.0.0.1/',
			'wss://[::]/',
			'wss://[::1]/',
			'wss://[fc00::1]/',
			'wss://[fe80::1]/',
			'wss://[::ffff:127.0.0.1]/',
			'wss://[::ffff:0:8.8.8.8]/'
		]) {
			const result = isValidRelayUrl(url);
			expect(result.valid).toBe(false);
			expect(result.error).toBe('Private-network relay URLs are not allowed');
		}
	});

	it('rejects dot-only hostnames', () => {
		expect(isValidRelayUrl('wss://.../').valid).toBe(false);
		expect(
			isValidRelayUrl('ws://.../', { allowPrivate: true, allowInsecureLocal: true }).valid
		).toBe(false);
	});

	it('allows local ws:// relays only when both allowPrivate and allowInsecureLocal are enabled', () => {
		expect(
			isValidRelayUrl('ws://localhost:10547/', { allowPrivate: true, allowInsecureLocal: true })
		).toEqual({ valid: true, normalized: 'ws://localhost:10547' });
		expect(
			isValidRelayUrl('ws://127.0.0.1:10547', { allowPrivate: true, allowInsecureLocal: true })
		).toEqual({ valid: true, normalized: 'ws://127.0.0.1:10547' });
		expect(
			isValidRelayUrl('ws://[::1]:10547', { allowPrivate: true, allowInsecureLocal: true })
		).toEqual({ valid: true, normalized: 'ws://[::1]:10547' });

		// Insecure public relays remain rejected even when local insecure relays are allowed
		expect(
			isValidRelayUrl('ws://relay.example.com', { allowPrivate: true, allowInsecureLocal: true })
				.valid
		).toBe(false);
	});

	it('normalizes relay URLs consistently', () => {
		expect(normalizeRelayUrl('  WSS://Relay.Example.COM:443/  ')).toBe('wss://relay.example.com');
		expect(normalizeRelayUrl('ws://localhost:443/')).toBe('ws://localhost:443');
	});
});
