// SECURITY: This file handles private key material. Never persist or log nsec values.
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { EventFactory } from 'applesauce-core/event-factory';
import { ExtensionSigner, NostrConnectSigner } from 'applesauce-signers';
import {
	SIGNER_POLL_INTERVAL_MS,
	SIGNER_MAX_RETRIES,
	SIGNER_TIMEOUT_MS,
	CLIENT_TAG
} from '$lib/utils/constants';
import { ingestEvent } from './event-ingestion';
import { validateIncomingEvent } from './event-validator';
import { broadcastEvent } from './publish';
import type { BroadcastResult } from './publish';

/**
 * Error thrown when a NIP-07 signing operation times out.
 */
export class SignerTimeoutError extends Error {
	constructor(timeoutMs: number = SIGNER_TIMEOUT_MS) {
		super(
			`NIP-07 signer did not respond within ${timeoutMs / 1000}s. Please check your extension.`
		);
		this.name = 'SignerTimeoutError';
	}
}

/**
 * Error thrown when no NIP-07 signer extension is available.
 */
export class SignerUnavailableError extends Error {
	constructor() {
		super(
			'No Nostr signer extension detected. Please install nos2x, Alby, or another NIP-07 extension.'
		);
		this.name = 'SignerUnavailableError';
	}
}

export class SignerAccountMismatchError extends Error {
	constructor(expected: string, actual: string) {
		super(`Signer account mismatch: expected ${expected}, received ${actual}`);
		this.name = 'SignerAccountMismatchError';
	}
}

/**
 * Result of a publishEvent operation.
 */
export interface PublishResult {
	/** The signed event that was published */
	event: NostrEvent;
	/** Broadcast result from relays */
	broadcast: BroadcastResult;
}

/** Maximum allowed difference between template.created_at and signer-returned created_at. */
const MAX_SIGNER_CLOCK_SKEW_SECONDS = 300;

/** Lazily-initialized EventFactory singleton */
let factoryInstance: EventFactory | null = null;

/** NIP-46 bunker signer instance. Kept alive for the session. */
let bunkerSignerInstance: NostrConnectSigner | null = null;

/** Optional callback invoked when a signer returns a mismatched pubkey so account state tears down cleanly. */
let signerMismatchHandler: (() => void) | null = null;

export function setSignerMismatchHandler(handler: (() => void) | null): void {
	signerMismatchHandler = handler;
}

/**
 * Set the NIP-46 bunker signer instance.
 */
export function setBunkerSigner(signer: NostrConnectSigner): void {
	bunkerSignerInstance = signer;
}

/**
 * Clear the bunker signer.
 * @param disconnect - Retained for call-site compatibility. Signers are always discarded.
 */
export async function clearBunkerSigner(_disconnect: boolean = false): Promise<void> {
	if (bunkerSignerInstance) {
		try {
			await bunkerSignerInstance.close();
		} catch {
			// Ignore close errors during cleanup
		}
	}
	bunkerSignerInstance = null;
}

/**
 * Get the current bunker signer instance, if one exists.
 */
export function getBunkerSigner(): NostrConnectSigner | null {
	return bunkerSignerInstance;
}

/**
 * Get or create the EventFactory singleton.
 * Uses the NIP-46 signer if available, otherwise falls back to NIP-07.
 *
 * @throws {SignerUnavailableError} if no signer is available
 */
export function getEventFactory(): EventFactory {
	if (signerState.method === null) {
		throw new SignerUnavailableError();
	}

	if (signerState.method === 'bunker') {
		if (!bunkerSignerInstance) {
			throw new SignerUnavailableError();
		}
		if (factoryInstance) return factoryInstance;
		factoryInstance = new EventFactory({
			signer: bunkerSignerInstance,
			client: { name: CLIENT_TAG }
		});
		return factoryInstance;
	}

	if (typeof window === 'undefined' || !window.nostr) {
		throw new SignerUnavailableError();
	}
	if (factoryInstance) return factoryInstance;

	const signer = new ExtensionSigner();
	factoryInstance = new EventFactory({
		signer,
		client: { name: CLIENT_TAG }
	});

	return factoryInstance;
}

/**
 * Reset the EventFactory singleton.
 * Call this on logout to ensure a fresh signer is used on next login.
 */
export function resetEventFactory(): void {
	factoryInstance = null;
}

/**
 * Sign an EventTemplate via the NIP-07 extension with a timeout guard,
 * optimistically insert into the EventStore, and broadcast to relays.
 *
 * Flow:
 * 1. Sign the template via EventFactory (NIP-07) with 30s timeout
 * 2. Optimistically insert the signed event into the EventStore
 * 3. Broadcast to all connected relays
 * 4. If ALL relays reject, log the failure (event remains in store for UX)
 *
 * @param template - Unsigned event template to sign and publish
 * @returns The signed event and broadcast result
 * @throws {SignerUnavailableError} if no NIP-07 extension is available
 * @throws {SignerTimeoutError} if signing takes longer than 30s
 */
export async function publishEvent(template: EventTemplate): Promise<PublishResult> {
	const signedEvent = await signEventTemplate(template);
	const broadcast = await publishSignedEvent(signedEvent);
	return { event: signedEvent, broadcast };
}

function tagsMatch(actual: string[][], expected: string[][]): boolean {
	if (actual.length !== expected.length) return false;
	for (let i = 0; i < expected.length; i++) {
		const actualTag = actual[i];
		const expectedTag = expected[i];
		if (!actualTag || actualTag.length !== expectedTag.length) return false;
		for (let j = 0; j < expectedTag.length; j++) {
			if (actualTag[j] !== expectedTag[j]) return false;
		}
	}
	return true;
}

/** Sign without publishing so payment journals can persist the exact event first. */
export async function signEventTemplate(template: EventTemplate): Promise<NostrEvent> {
	if (!signerState.ready || !signerState.pubkey) throw new SignerUnavailableError();
	const expectedPubkey = signerState.pubkey;
	const expectedGeneration = signerState.generation;
	const factory = getEventFactory();

	const hasClientTag = template.tags.some((tag) => tag[0] === 'client');
	const expectedTags: string[][] = hasClientTag
		? template.tags.map((tag) => [...tag])
		: [...template.tags.map((tag) => [...tag]), ['client', CLIENT_TAG]];
	const templateToSign: EventTemplate = {
		...template,
		tags: expectedTags
	};

	// Sign with timeout guard
	const signedEvent = await signWithTimeout(factory, templateToSign, SIGNER_TIMEOUT_MS);

	// Reject completion if the user logged out, switched accounts, or rotated signer while awaiting
	if (
		!signerState.ready ||
		signerState.pubkey !== expectedPubkey ||
		signerState.generation !== expectedGeneration
	) {
		throw new Error('Signing cancelled because the active session changed');
	}

	if (
		typeof signedEvent?.pubkey !== 'string' ||
		signedEvent.pubkey.toLowerCase() !== expectedPubkey
	) {
		const actual = typeof signedEvent?.pubkey === 'string' ? signedEvent.pubkey : 'unknown';
		signerState.clearReady();
		resetEventFactory();
		void clearBunkerSigner(true);
		signerMismatchHandler?.();
		throw new SignerAccountMismatchError(expectedPubkey, actual);
	}

	// Trust boundary: NIP-07/NIP-46 signers are external. Validate signature, structure, and payload fidelity.
	const validation = validateIncomingEvent(signedEvent);
	if (!validation.valid) {
		throw new Error('Signer returned an invalid Nostr event');
	}
	if (
		validation.event.kind !== templateToSign.kind ||
		validation.event.content !== templateToSign.content ||
		!tagsMatch(validation.event.tags, expectedTags) ||
		Math.abs(validation.event.created_at - templateToSign.created_at) >
			MAX_SIGNER_CLOCK_SKEW_SECONDS
	) {
		throw new Error('Signer returned a modified Nostr event');
	}

	return validation.event;
}

/** Publish an already-signed event. Retries therefore never request a new signature. */
export async function publishSignedEvent(signedEvent: NostrEvent): Promise<BroadcastResult> {
	if (!signerState.ready || !signerState.pubkey) throw new SignerUnavailableError();
	if (signedEvent.pubkey.toLowerCase() !== signerState.pubkey) {
		throw new SignerAccountMismatchError(signerState.pubkey, signedEvent.pubkey);
	}

	// Trust boundary: NIP-07/NIP-46 signers are external. Re-verify before broadcast or persistence.
	const validation = validateIncomingEvent(signedEvent);
	if (!validation.valid) {
		throw new Error('Signer returned an invalid Nostr event');
	}
	const canonicalEvent = validation.event;

	// Broadcast to relays FIRST — only ingest locally when at least one relay accepts.
	let broadcast: BroadcastResult;
	try {
		broadcast = await broadcastEvent(canonicalEvent);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[publishEvent] Broadcast failed for event ${canonicalEvent.id}: ${message}`);

		// Return a failure result so callers can handle it
		broadcast = {
			success: false,
			acceptedCount: 0,
			rejectedCount: 0,
			results: [],
			failures: []
		};
	}

	if (broadcast.success) {
		ingestEvent(canonicalEvent, 'local');
	}

	return broadcast;
}

/**
 * Sign an event template with a timeout guard.
 * Races the NIP-07 signing against a timeout to prevent indefinite hangs
 * (e.g., user ignores the extension popup).
 */
async function signWithTimeout(
	factory: EventFactory,
	template: EventTemplate,
	timeoutMs: number
): Promise<NostrEvent> {
	let timeoutId: ReturnType<typeof setTimeout> | undefined;

	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		timeoutId = setTimeout(() => {
			reject(new SignerTimeoutError(timeoutMs));
		}, timeoutMs);
	});

	try {
		const signed = await Promise.race([factory.sign(template), timeoutPromise]);
		return signed;
	} finally {
		if (timeoutId !== undefined) {
			clearTimeout(timeoutId);
		}
	}
}

/**
 * Reactive NIP-07 signer detection store.
 * Detects window.nostr availability with polling for late-loading extensions.
 */
class SignerState {
	available = $state(false);
	checking = $state(true);
	ready = $state(false);
	pubkey = $state<string | null>(null);
	method = $state<'nip07' | 'bunker' | null>(null);
	generation = $state(0);

	private retryCount = 0;
	private intervalId: ReturnType<typeof setInterval> | null = null;

	constructor() {
		if (typeof window !== 'undefined') {
			this.detect();
		} else {
			this.checking = false;
		}
	}

	private detect(): void {
		if (window.nostr) {
			this.available = true;
			this.checking = false;
			return;
		}

		// Poll for late-loading extensions
		this.intervalId = setInterval(() => {
			this.retryCount++;

			if (window.nostr) {
				this.available = true;
				this.checking = false;
				this.stopPolling();
				return;
			}

			if (this.retryCount >= SIGNER_MAX_RETRIES) {
				this.checking = false;
				this.stopPolling();
			}
		}, SIGNER_POLL_INTERVAL_MS);
	}

	private stopPolling(): void {
		if (this.intervalId !== null) {
			clearInterval(this.intervalId);
			this.intervalId = null;
		}
	}

	/** Force a re-check for the NIP-07 extension */
	recheck(): void {
		this.available = false;
		this.retryCount = 0;
		this.checking = true;
		this.stopPolling();
		if (typeof window !== 'undefined') {
			this.detect();
		} else {
			this.checking = false;
		}
	}

	setReady(pubkey: string, method: 'nip07' | 'bunker'): void {
		this.generation += 1;
		this.pubkey = pubkey.toLowerCase();
		this.method = method;
		this.ready = true;
	}

	clearReady(): void {
		this.generation += 1;
		this.pubkey = null;
		this.method = null;
		this.ready = false;
	}

	destroy(): void {
		this.stopPolling();
	}
}

export const signerState = new SignerState();
