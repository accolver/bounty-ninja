import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RelayPool } from 'applesauce-relay';

// Mock the env module
vi.mock('$env/dynamic/public', () => ({
	env: {
		PUBLIC_DEFAULT_RELAYS: 'wss://relay.damus.io,wss://nos.lol,wss://relay.primal.net'
	}
}));

describe('RelayPool singleton', () => {
	it('exports a RelayPool instance', async () => {
		const { pool } = await import('$lib/nostr/relay-pool');
		expect(pool).toBeInstanceOf(RelayPool);
	});

	it('is a singleton (same reference from multiple imports)', async () => {
		const { pool: pool1 } = await import('$lib/nostr/relay-pool');
		const { pool: pool2 } = await import('$lib/nostr/relay-pool');
		expect(pool1).toBe(pool2);
	});
});

describe('connectDefaultRelays', () => {
	it('parses relay URLs from environment variable', async () => {
		const { pool, connectDefaultRelays } = await import('$lib/nostr/relay-pool');

		// Spy on pool.relay
		const relaySpy = vi.spyOn(pool, 'relay');

		connectDefaultRelays();

		expect(relaySpy).toHaveBeenCalledWith('wss://relay.damus.io');
		expect(relaySpy).toHaveBeenCalledWith('wss://nos.lol');
		expect(relaySpy).toHaveBeenCalledWith('wss://relay.primal.net');
		expect(relaySpy).toHaveBeenCalledTimes(3);
	});
});

describe('FinancialRelayPool URL validation', () => {
	it('rejects invalid, insecure public, credentialed, and query-bearing relay URLs', async () => {
		const { pool } = await import('$lib/nostr/relay-pool');
		for (const bad of [
			'ws://relay.example.com',
			'https://relay.example.com',
			'wss://user:pass@relay.example.com',
			'wss://relay.example.com?token=secret',
			'not-a-url'
		]) {
			expect(() => pool.relay(bad)).toThrow();
		}
	});

	it('gates localhost ws:// relays strictly on loopback host', async () => {
		const { pool } = await import('$lib/nostr/relay-pool');
		const originalLocation = window.location;

		Object.defineProperty(window, 'location', {
			value: { hostname: 'bounty.ninja' },
			configurable: true
		});
		expect(() => pool.relay('ws://localhost:10547')).toThrow();

		Object.defineProperty(window, 'location', {
			value: { hostname: 'localhost' },
			configurable: true
		});
		expect(() => pool.relay('ws://localhost:10547')).not.toThrow();

		Object.defineProperty(window, 'location', {
			value: originalLocation,
			configurable: true
		});
	});
});
