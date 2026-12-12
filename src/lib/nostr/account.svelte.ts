import { nip19 } from 'nostr-tools';
import {
	SESSION_STORAGE_KEY,
	SIGNER_TIMEOUT_MS,
	BUNKER_CONNECT_TIMEOUT_MS
} from '$lib/utils/constants';
import { isValidRelayUrl } from '$lib/utils/relay-validation';
import {
	BOUNTY_KIND,
	SOLUTION_KIND,
	PLEDGE_KIND,
	VOTE_KIND,
	PAYOUT_KIND,
	RETRACTION_KIND,
	REPUTATION_KIND
} from '$lib/bounty/kinds';
import { NostrConnectSigner } from 'applesauce-signers';
import {
	signerState,
	resetEventFactory,
	setBunkerSigner,
	clearBunkerSigner,
	getBunkerSigner
} from './signer.svelte';
import { pool } from './relay-pool';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(): boolean {
	return (
		typeof window !== 'undefined' &&
		typeof window.location?.hostname === 'string' &&
		LOOPBACK_HOSTS.has(window.location.hostname)
	);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timeoutId = setTimeout(() => reject(new Error('timeout')), timeoutMs);
			})
		]);
	} finally {
		if (timeoutId !== undefined) {
			clearTimeout(timeoutId);
		}
	}
}

async function closeSignerQuietly(signer: NostrConnectSigner | null): Promise<void> {
	if (!signer) return;
	try {
		await signer.close();
	} catch {
		// Ignore cleanup errors
	}
}

function sanitizeBunkerErrorMessage(err: unknown, bunkerUri: string, secret?: string): string {
	const fallback = 'Failed to connect to bunker. Please check the URI and try again.';
	if (!(err instanceof Error) || !err.message) return fallback;
	let message = err.message;
	if (bunkerUri) {
		message = message.split(bunkerUri).join('bunker://[redacted]');
	}
	if (secret) {
		message = message.split(secret).join('[redacted]');
	}
	message = message
		.replace(/bunker:\/\/[^\s"'<>]+/gi, 'bunker://[redacted]')
		.replace(/([?&]secret=)[^&\s"'<>]+/gi, '$1[redacted]')
		.replace(/\bsecret\s*[:=]\s*[^\s,&"'<>]+/gi, 'secret=[redacted]');
	return message.trim() || fallback;
}

export type LoginMethod = 'nip07' | 'bunker';

export type LoginError = {
	type: 'no-extension' | 'rejected' | 'timeout' | 'unknown' | 'bunker-error' | 'mismatch';
	message: string;
};

/**
 * Reactive account state store using Svelte 5 runes.
 * Tracks current user's public key and derived properties.
 */
export class AccountState {
	/** Active signer-verified public key. */
	pubkey = $state<string | null>(null);
	/** Last explicitly authenticated account restored for display/reconnect only. */
	rememberedPubkey = $state<string | null>(null);

	/** Whether a login operation is in progress */
	loading = $state(false);

	/** Last login error, if any */
	error = $state<LoginError | null>(null);

	/** How the user logged in (not persisted) */
	loginMethod = $state<LoginMethod | null>(null);

	/** Whether a bunker connection is being established */
	bunkerConnecting = $state(false);

	/** Monotonic counter used to cancel superseded async auth flows. */
	private authGeneration = 0;

	/** NIP-19 encoded npub derived from the hex pubkey */
	get npub(): string | null {
		if (!this.pubkey) return null;
		return nip19.npubEncode(this.pubkey);
	}

	/** Authentication requires an active account matching a ready signer. */
	get isAuthenticated(): boolean {
		return (
			this.pubkey !== null && signerState.ready && signerState.pubkey === this.pubkey.toLowerCase()
		);
	}

	constructor() {
		if (typeof window !== 'undefined') {
			this.restoreSession();
		}
	}

	/** Restore session from localStorage */
	private restoreSession(): void {
		try {
			const stored = localStorage.getItem(SESSION_STORAGE_KEY);
			if (stored && /^[0-9a-f]{64}$/i.test(stored)) {
				this.rememberedPubkey = stored.toLowerCase();
			}
		} catch {
			// localStorage may be unavailable
		}
	}

	/** Persist session to localStorage */
	private persistSession(): void {
		try {
			if (this.rememberedPubkey) {
				localStorage.setItem(SESSION_STORAGE_KEY, this.rememberedPubkey);
			} else {
				localStorage.removeItem(SESSION_STORAGE_KEY);
			}
		} catch {
			// localStorage may be unavailable
		}
	}

	/**
	 * Login via NIP-07 browser extension.
	 * Calls window.nostr.getPublicKey() with a timeout.
	 */
	async login(): Promise<void> {
		const generation = ++this.authGeneration;
		this.error = null;
		this.loading = true;
		this.bunkerConnecting = false;

		try {
			await clearBunkerSigner(true);
			if (generation !== this.authGeneration) return;
			resetEventFactory();
			signerState.clearReady();
			this.pubkey = null;
			if (!signerState.available && !window.nostr) {
				this.error = {
					type: 'no-extension',
					message: 'No Nostr signer extension detected. Please install nos2x or Alby.'
				};
				return;
			}

			const pubkey = await withTimeout(window.nostr!.getPublicKey(), SIGNER_TIMEOUT_MS);
			if (generation !== this.authGeneration) return;

			if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) {
				this.error = {
					type: 'unknown',
					message: 'Received an invalid public key from the signer extension.'
				};
				return;
			}

			const normalized = pubkey.toLowerCase();
			this.pubkey = normalized;
			this.rememberedPubkey = normalized;
			this.loginMethod = 'nip07';
			signerState.setReady(normalized, 'nip07');
			this.persistSession();
		} catch (err) {
			if (generation !== this.authGeneration) return;
			if (err instanceof Error && err.message === 'timeout') {
				this.error = {
					type: 'timeout',
					message: 'Signer timed out. Please try again.'
				};
			} else {
				this.error = {
					type: 'rejected',
					message: 'Login cancelled.'
				};
			}
		} finally {
			if (generation === this.authGeneration) {
				this.loading = false;
			}
		}
	}

	/**
	 * Login via NIP-46 bunker (remote signer).
	 * Parses a bunker:// URI, establishes connection, and retrieves the user's pubkey.
	 * The bunker URI is used only to establish the current in-memory session.
	 */
	async loginWithBunker(bunkerUri: string): Promise<void> {
		const generation = ++this.authGeneration;
		const trimmedUri = bunkerUri.trim();
		this.error = null;
		this.bunkerConnecting = true;
		this.loading = true;
		signerState.clearReady();
		this.pubkey = null;

		let signer: NostrConnectSigner | null = null;
		let committed = false;
		let secretForRedaction: string | undefined;

		try {
			if (!trimmedUri.startsWith('bunker://')) {
				this.error = {
					type: 'bunker-error',
					message: 'Invalid URI. Must start with bunker://'
				};
				return;
			}

			let parsedUrl: URL;
			try {
				parsedUrl = new URL(trimmedUri);
			} catch {
				this.error = {
					type: 'bunker-error',
					message: 'Invalid bunker URI format.'
				};
				return;
			}

			if (parsedUrl.protocol !== 'bunker:') {
				this.error = {
					type: 'bunker-error',
					message: 'Invalid URI. Must start with bunker://'
				};
				return;
			}

			secretForRedaction = parsedUrl.searchParams.get('secret') ?? undefined;
			const relays = parsedUrl.searchParams.getAll('relay');
			if (relays.length === 0) {
				this.error = {
					type: 'bunker-error',
					message: 'Bunker URI must include at least one valid relay.'
				};
				return;
			}

			const isLoopback = isLoopbackHost();
			for (const relay of relays) {
				const validation = isValidRelayUrl(relay, {
					allowPrivate: isLoopback,
					allowInsecureLocal: isLoopback
				});
				if (!validation.valid) {
					this.error = {
						type: 'bunker-error',
						message: `Invalid bunker relay URL: ${validation.error ?? 'disallowed relay'}`
					};
					return;
				}
			}

			// Always discard any previous bunker signer when connecting with a new URI
			await clearBunkerSigner(true);
			if (generation !== this.authGeneration) return;
			resetEventFactory();

			// Set static pool so NostrConnectSigner can communicate over relays
			NostrConnectSigner.pool = pool;

			signer = await NostrConnectSigner.fromBunkerURI(trimmedUri, {
				permissions: NostrConnectSigner.buildSigningPermissions([
					BOUNTY_KIND,
					SOLUTION_KIND,
					PLEDGE_KIND,
					VOTE_KIND,
					PAYOUT_KIND,
					RETRACTION_KIND,
					REPUTATION_KIND
				])
			});
			if (generation !== this.authGeneration) {
				await closeSignerQuietly(signer);
				signer = null;
				return;
			}

			await signer.open();
			if (generation !== this.authGeneration) {
				await closeSignerQuietly(signer);
				signer = null;
				return;
			}

			// Extract secret from URI for connect call
			const parsed = NostrConnectSigner.parseBunkerURI(trimmedUri);
			if (parsed.secret) secretForRedaction = parsed.secret;

			await withTimeout(signer.connect(parsed.secret), BUNKER_CONNECT_TIMEOUT_MS);
			if (generation !== this.authGeneration) {
				await closeSignerQuietly(signer);
				signer = null;
				return;
			}

			const pubkey = await withTimeout(signer.getPublicKey(), BUNKER_CONNECT_TIMEOUT_MS);
			if (generation !== this.authGeneration) {
				await closeSignerQuietly(signer);
				signer = null;
				return;
			}

			if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) {
				await closeSignerQuietly(signer);
				signer = null;
				this.error = {
					type: 'bunker-error',
					message: 'Remote signer returned an invalid public key.'
				};
				return;
			}

			// Store signer for EventFactory
			setBunkerSigner(signer);
			committed = true;
			resetEventFactory();

			const normalized = pubkey.toLowerCase();
			this.pubkey = normalized;
			this.rememberedPubkey = normalized;
			this.loginMethod = 'bunker';
			signerState.setReady(normalized, 'bunker');
			this.persistSession();
		} catch (err) {
			if (signer && !committed) {
				await closeSignerQuietly(signer);
			}
			if (generation !== this.authGeneration) return;
			if (err instanceof Error && err.message === 'timeout') {
				this.error = {
					type: 'timeout',
					message: 'Bunker connection timed out. Please check the URI and try again.'
				};
			} else {
				this.error = {
					type: 'bunker-error',
					message: sanitizeBunkerErrorMessage(err, trimmedUri, secretForRedaction)
				};
			}
		} finally {
			if (generation === this.authGeneration) {
				this.bunkerConnecting = false;
				this.loading = false;
			}
		}
	}

	/**
	 * Logout — clear pubkey and session data.
	 * Any remote signer connection is closed and discarded.
	 */
	async logout(): Promise<void> {
		const generation = ++this.authGeneration;
		this.pubkey = null;
		signerState.clearReady();
		this.error = null;
		this.loginMethod = null;
		this.loading = false;
		this.bunkerConnecting = false;
		resetEventFactory();
		await clearBunkerSigner(true);
		if (generation === this.authGeneration) {
			resetEventFactory();
		}
	}

	/**
	 * Reconnect using an existing bunker signer (after logout without page refresh).
	 * Does NOT call connect() — the connection is already established.
	 */
	async reconnectBunker(): Promise<void> {
		const generation = ++this.authGeneration;
		this.error = null;
		this.loading = true;
		this.bunkerConnecting = true;

		try {
			const signer = getBunkerSigner();
			if (!signer || !signer.isConnected) {
				this.error = {
					type: 'bunker-error',
					message: 'No active bunker connection. Please enter a new bunker:// URI.'
				};
				return;
			}

			const pubkey = await withTimeout(signer.getPublicKey(), BUNKER_CONNECT_TIMEOUT_MS);
			if (generation !== this.authGeneration) return;

			if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) {
				this.error = {
					type: 'bunker-error',
					message: 'Remote signer returned an invalid public key.'
				};
				return;
			}
			const normalized = pubkey.toLowerCase();
			if (this.rememberedPubkey && normalized !== this.rememberedPubkey) {
				this.error = {
					type: 'mismatch',
					message: 'The connected signer does not control the remembered account.'
				};
				return;
			}

			setBunkerSigner(signer);
			resetEventFactory();
			this.pubkey = normalized;
			this.rememberedPubkey = normalized;
			this.loginMethod = 'bunker';
			signerState.setReady(normalized, 'bunker');
			this.persistSession();
		} catch {
			if (generation !== this.authGeneration) return;
			this.error = {
				type: 'bunker-error',
				message: 'Bunker connection is no longer active. Please enter a new bunker:// URI.'
			};
		} finally {
			if (generation === this.authGeneration) {
				this.bunkerConnecting = false;
				this.loading = false;
			}
		}
	}

	/**
	 * Fully disconnect from bunker and clear all state.
	 * Use this when the user wants to switch to a different signer.
	 */
	async disconnectBunker(): Promise<void> {
		const generation = ++this.authGeneration;
		this.pubkey = null;
		this.rememberedPubkey = null;
		signerState.clearReady();
		this.loginMethod = null;
		this.error = null;
		this.loading = false;
		this.bunkerConnecting = false;
		resetEventFactory();
		this.persistSession();
		await clearBunkerSigner(true);
		if (generation === this.authGeneration) {
			resetEventFactory();
		}
	}
}

export const accountState = new AccountState();
