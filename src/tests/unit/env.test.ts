import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const { publicEnv } = vi.hoisted(() => ({
	publicEnv: {} as Record<string, string | undefined>
}));

// Mock the SvelteKit env module before importing
vi.mock('$env/dynamic/public', () => ({
	env: publicEnv
}));

const {
	isLoopbackApp,
	getDefaultRelays,
	getDefaultMint,
	arePaymentWritesEnabled,
	getAppName,
	getAppUrl,
	getMinSubmissionFee,
	getMaxSubmissionFee,
	getSearchRelay
} = await import('$lib/utils/env');

describe('env accessors', () => {
	beforeEach(() => {
		for (const key of Object.keys(publicEnv)) delete publicEnv[key];
		localStorage.clear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('getDefaultRelays returns fallback relay list when env is undefined', () => {
		const relays = getDefaultRelays();
		expect(relays).toBeInstanceOf(Array);
		expect(relays.length).toBeGreaterThanOrEqual(2);
		expect(relays[0]).toMatch(/^wss:\/\//);
	});

	it('allows insecure private relay defaults only for a loopback-hosted app', () => {
		publicEnv.PUBLIC_DEFAULT_RELAYS = 'ws://127.0.0.1:10547,wss://relay.example.com';
		expect(getDefaultRelays()).toEqual(['ws://127.0.0.1:10547', 'wss://relay.example.com']);
	});

	it('allows saved loopback relays for a loopback-hosted app', () => {
		localStorage.setItem(
			'bounty.ninja:settings',
			JSON.stringify({ relays: ['ws://127.0.0.1:10547', 'ws://127.0.0.1:10548'] })
		);
		expect(getDefaultRelays()).toEqual(['ws://127.0.0.1:10547', 'ws://127.0.0.1:10548']);
	});

	it('identifies loopback hostnames including bracketed IPv6 loopback', () => {
		for (const hostname of ['localhost', '127.0.0.1', '::1', '[::1]']) {
			vi.stubGlobal('window', { location: { hostname } });
			expect(isLoopbackApp()).toBe(true);
		}
		vi.stubGlobal('window', { location: { hostname: 'bounty.ninja' } });
		expect(isLoopbackApp()).toBe(false);

		vi.stubGlobal('window', undefined);
		expect(isLoopbackApp()).toBe(false);
	});

	it('validates, normalizes, and deduplicates PUBLIC_LOCAL_RELAY across loopback apps', () => {
		publicEnv.PUBLIC_DEFAULT_RELAYS = 'wss://relay.example.com,ws://127.0.0.1:10547';
		publicEnv.PUBLIC_LOCAL_RELAY = 'ws://127.0.0.1:10547/';
		vi.stubGlobal('window', { location: { hostname: '127.0.0.1' } });
		expect(getDefaultRelays()).toEqual(['wss://relay.example.com', 'ws://127.0.0.1:10547']);

		publicEnv.PUBLIC_LOCAL_RELAY = 'ws://[::1]:10548/';
		vi.stubGlobal('window', { location: { hostname: '[::1]' } });
		expect(getDefaultRelays()).toEqual([
			'wss://relay.example.com',
			'ws://127.0.0.1:10547',
			'ws://[::1]:10548'
		]);
	});

	it('never bypasses relay validation for invalid or non-loopback PUBLIC_LOCAL_RELAY', () => {
		publicEnv.PUBLIC_DEFAULT_RELAYS = 'wss://relay.example.com';

		// Arbitrary non-relay strings are rejected even on localhost
		vi.stubGlobal('window', { location: { hostname: 'localhost' } });
		publicEnv.PUBLIC_LOCAL_RELAY = 'http://evil.example.com/inject';
		expect(getDefaultRelays()).toEqual(['wss://relay.example.com']);

		publicEnv.PUBLIC_LOCAL_RELAY = 'ws://public-insecure.example.com';
		expect(getDefaultRelays()).toEqual(['wss://relay.example.com']);

		// Private local relays are rejected on production hosts
		vi.stubGlobal('window', { location: { hostname: 'bounty.ninja' } });
		publicEnv.PUBLIC_LOCAL_RELAY = 'ws://localhost:10547';
		expect(getDefaultRelays()).toEqual(['wss://relay.example.com']);
	});

	it('getDefaultMint returns fallback mint URL', () => {
		const mint = getDefaultMint();
		expect(mint).toMatch(/^https:\/\//);
	});

	it('disables payment writes by default', () => {
		expect(arePaymentWritesEnabled()).toBe(false);
	});

	it('enables payment writes only for an explicit true value', () => {
		publicEnv.PUBLIC_PAYMENT_WRITES_ENABLED = 'true';
		expect(arePaymentWritesEnabled()).toBe(true);

		publicEnv.PUBLIC_PAYMENT_WRITES_ENABLED = ' TRUE ';
		expect(arePaymentWritesEnabled()).toBe(true);
	});

	it.each(['false', '1', 'yes', 'enabled', ''])('fails closed for %j', (value) => {
		publicEnv.PUBLIC_PAYMENT_WRITES_ENABLED = value;
		expect(arePaymentWritesEnabled()).toBe(false);
	});

	it('getAppName returns fallback name', () => {
		expect(getAppName()).toBe('Bounty.ninja');
	});

	it('getAppUrl returns fallback URL', () => {
		expect(getAppUrl()).toMatch(/^https:\/\//);
	});

	it('getMinSubmissionFee returns a number', () => {
		const fee = getMinSubmissionFee();
		expect(typeof fee).toBe('number');
		expect(fee).toBeGreaterThan(0);
	});

	it('getMaxSubmissionFee returns a number greater than min', () => {
		const max = getMaxSubmissionFee();
		const min = getMinSubmissionFee();
		expect(max).toBeGreaterThan(min);
	});

	it('getSearchRelay returns a wss URL', () => {
		expect(getSearchRelay()).toMatch(/^wss:\/\//);
	});
});
