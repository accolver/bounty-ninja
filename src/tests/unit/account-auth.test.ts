import { beforeEach, describe, expect, it, vi } from 'vitest';

const bunkerMocks = vi.hoisted(() => ({
	construct: vi.fn(),
	parseBunkerURI: vi.fn(),
	buildSigningPermissions: vi.fn((kinds: number[]) => kinds.map((k: number) => `sign_event:${k}`))
}));

vi.mock('$lib/utils/env', () => ({
	getVoteQuorumFraction: () => 0.66,
	getDefaultRelays: () => []
}));
vi.mock('$lib/nostr/relay-pool', () => ({ pool: { relay: vi.fn(), remove: vi.fn() } }));
vi.mock('applesauce-signers', () => {
	class MockNostrConnectSigner {
		static pool: unknown = null;
		static parseBunkerURI = bunkerMocks.parseBunkerURI;
		static buildSigningPermissions = bunkerMocks.buildSigningPermissions;
		constructor(options: unknown) {
			return bunkerMocks.construct(options);
		}
	}
	return {
		ExtensionSigner: vi.fn(),
		NostrConnectSigner: MockNostrConnectSigner
	};
});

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
		bunkerMocks.construct.mockReset();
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

	it('logout clears active authentication, remembered account, and persisted session key', async () => {
		const state = new AccountState();
		await state.login();
		await state.logout();
		expect(state.pubkey).toBeNull();
		expect(state.rememberedPubkey).toBeNull();
		expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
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

		bunkerMocks.parseBunkerURI.mockReturnValue({
			remote: PUBKEY,
			relays: ['ws://public.example'],
			secret: 'top-secret'
		});
		await state.loginWithBunker(`bunker://${PUBKEY}?relay=ws://public.example&secret=top-secret`);
		expect(state.error?.type).toBe('bunker-error');
		expect(bunkerMocks.construct).not.toHaveBeenCalled();

		bunkerMocks.parseBunkerURI.mockReturnValue({
			remote: PUBKEY,
			relays: ['ws://localhost:10547'],
			secret: 'top-secret'
		});
		await state.loginWithBunker(`bunker://${PUBKEY}?relay=ws://localhost:10547&secret=top-secret`);
		expect(state.error?.type).toBe('bunker-error');
		expect(bunkerMocks.construct).not.toHaveBeenCalled();

		// Error redaction + closing newly opened signer on failure + explicit rejecting onAuth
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
		bunkerMocks.construct.mockReturnValue(failingSigner);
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
		const passedOptions = bunkerMocks.construct.mock.calls[0]?.[0] as {
			onAuth?: (url: string) => Promise<void>;
		};
		expect(typeof passedOptions.onAuth).toBe('function');
		await expect(passedOptions.onAuth!('javascript:alert(1)')).rejects.toThrow();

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
		bunkerMocks.construct.mockReturnValue(newSigner);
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

		// Supersede with logout while connect() is still pending (closes immediately!)
		await state.logout();
		expect(newSigner.close).toHaveBeenCalled();
		resolveConnect();
		await pending;

		expect(getBunkerSigner()).toBeNull();
		expect(state.pubkey).toBeNull();
	});
});
