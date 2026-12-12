import { beforeEach, describe, expect, it, vi } from 'vitest';

const bunkerMocks = vi.hoisted(() => ({
	fromBunkerURI: vi.fn(),
	parseBunkerURI: vi.fn(),
	buildSigningPermissions: vi.fn((kinds: number[]) => kinds.map((k: number) => `sign_event:${k}`))
}));

vi.mock('$lib/utils/env', () => ({ getVoteQuorumFraction: () => 0.66 }));
vi.mock('$lib/nostr/relay-pool', () => ({ pool: { relay: vi.fn() } }));
vi.mock('applesauce-signers', () => ({
	ExtensionSigner: vi.fn(),
	NostrConnectSigner: {
		pool: null,
		fromBunkerURI: bunkerMocks.fromBunkerURI,
		parseBunkerURI: bunkerMocks.parseBunkerURI,
		buildSigningPermissions: bunkerMocks.buildSigningPermissions
	}
}));

import { AccountState } from '$lib/nostr/account.svelte';
import {
	signerState,
	setBunkerSigner,
	clearBunkerSigner,
	getBunkerSigner
} from '$lib/nostr/signer.svelte';
import { SESSION_STORAGE_KEY } from '$lib/utils/constants';

const PUBKEY = 'a'.repeat(64);

describe('account authentication state', () => {
	beforeEach(async () => {
		localStorage.clear();
		await clearBunkerSigner(true);
		signerState.clearReady();
		bunkerMocks.fromBunkerURI.mockReset();
		bunkerMocks.parseBunkerURI.mockReset();
		Object.defineProperty(window, 'nostr', {
			value: { getPublicKey: vi.fn().mockResolvedValue(PUBKEY), signEvent: vi.fn() },
			writable: true,
			configurable: true
		});
	});

	it('restores a remembered account without treating it as authenticated', () => {
		localStorage.setItem(SESSION_STORAGE_KEY, PUBKEY);
		const state = new AccountState();
		expect(state.rememberedPubkey).toBe(PUBKEY);
		expect(state.pubkey).toBeNull();
		expect(state.isAuthenticated).toBe(false);
	});

	it('authenticates only after querying a matching ready signer', async () => {
		const state = new AccountState();
		await state.login();
		expect(state.pubkey).toBe(PUBKEY);
		expect(state.rememberedPubkey).toBe(PUBKEY);
		expect(signerState.pubkey).toBe(PUBKEY);
		expect(state.isAuthenticated).toBe(true);
	});

	it('logout clears active authentication while retaining the remembered account', async () => {
		const state = new AccountState();
		await state.login();
		await state.logout();
		expect(state.pubkey).toBeNull();
		expect(state.rememberedPubkey).toBe(PUBKEY);
		expect(signerState.ready).toBe(false);
		expect(state.isAuthenticated).toBe(false);
	});

	it('detects signer readiness changes independently of remembered state', async () => {
		const state = new AccountState();
		await state.login();
		signerState.clearReady();
		expect(state.isAuthenticated).toBe(false);
	});

	it('supersedes an in-flight NIP-07 login when logout runs', async () => {
		let resolvePubkey!: (value: string) => void;
		window.nostr!.getPublicKey = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					resolvePubkey = resolve;
				})
		);
		const state = new AccountState();
		const loginPromise = state.login();
		await vi.waitFor(() => expect(window.nostr!.getPublicKey).toHaveBeenCalledTimes(1));
		await state.logout();
		resolvePubkey(PUBKEY);
		await loginPromise;

		expect(state.pubkey).toBeNull();
		expect(state.isAuthenticated).toBe(false);
		expect(signerState.ready).toBe(false);
	});

	it('rejects bunker URIs with disallowed relays and never leaks bunker secrets in errors', async () => {
		const state = new AccountState();
		const originalLocation = window.location;
		Object.defineProperty(window, 'location', {
			value: { hostname: 'bounty.ninja' },
			configurable: true
		});

		await state.loginWithBunker(`bunker://${PUBKEY}?relay=ws://public.example&secret=top-secret`);
		expect(state.error?.type).toBe('bunker-error');
		expect(bunkerMocks.fromBunkerURI).not.toHaveBeenCalled();

		await state.loginWithBunker(`bunker://${PUBKEY}?relay=ws://localhost:10547&secret=top-secret`);
		expect(state.error?.type).toBe('bunker-error');
		expect(bunkerMocks.fromBunkerURI).not.toHaveBeenCalled();

		// Error redaction + closing newly opened signer on failure
		const failingSigner = {
			open: vi.fn().mockResolvedValue(undefined),
			connect: vi
				.fn()
				.mockRejectedValue(
					new Error(
						`Failed for bunker://${PUBKEY}?relay=wss://relay.example&secret=super-secret-value`
					)
				),
			getPublicKey: vi.fn(),
			close: vi.fn().mockResolvedValue(undefined),
			isConnected: true
		};
		bunkerMocks.fromBunkerURI.mockResolvedValue(failingSigner);
		bunkerMocks.parseBunkerURI.mockReturnValue({
			remote: PUBKEY,
			relays: ['wss://relay.example'],
			secret: 'super-secret-value'
		});

		await state.loginWithBunker(
			`bunker://${PUBKEY}?relay=wss://relay.example&secret=super-secret-value`
		);
		expect(failingSigner.close).toHaveBeenCalledTimes(1);
		expect(state.error?.type).toBe('bunker-error');
		expect(state.error?.message).not.toContain('super-secret-value');

		Object.defineProperty(window, 'location', {
			value: originalLocation,
			configurable: true
		});
	});

	it('does not reuse an existing bunker signer for a new URI and closes superseded signers', async () => {
		const oldSigner = {
			open: vi.fn().mockResolvedValue(undefined),
			connect: vi.fn().mockResolvedValue('ack'),
			getPublicKey: vi.fn().mockResolvedValue('b'.repeat(64)),
			close: vi.fn().mockResolvedValue(undefined),
			isConnected: true
		};
		setBunkerSigner(oldSigner as any);

		let resolveConnect!: () => void;
		const newSigner = {
			open: vi.fn().mockResolvedValue(undefined),
			connect: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						resolveConnect = resolve;
					})
			),
			getPublicKey: vi.fn().mockResolvedValue(PUBKEY),
			close: vi.fn().mockResolvedValue(undefined),
			isConnected: true
		};
		bunkerMocks.fromBunkerURI.mockResolvedValue(newSigner);
		bunkerMocks.parseBunkerURI.mockReturnValue({
			remote: PUBKEY,
			relays: ['wss://relay.example'],
			secret: 'abc'
		});

		const state = new AccountState();
		const pending = state.loginWithBunker(
			`bunker://${PUBKEY}?relay=wss://relay.example&secret=abc`
		);
		await vi.waitFor(() => expect(newSigner.connect).toHaveBeenCalledTimes(1));
		expect(oldSigner.close).toHaveBeenCalledTimes(1);

		// Supersede with logout while connect() is still pending
		await state.logout();
		resolveConnect();
		await pending;

		expect(newSigner.close).toHaveBeenCalledTimes(1);
		expect(getBunkerSigner()).toBeNull();
		expect(state.pubkey).toBeNull();
	});
});
