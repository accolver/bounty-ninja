import { verifyEvent, type NostrEvent } from 'nostr-tools';
import { inspectEventShape, type EventShape } from './ingestion-budget';
import { validateEventResources, validateEventTags } from './tag-validator';

export type IncomingEventValidation =
	| ({ valid: true; errors: string[] } & EventShape)
	| { valid: false; errors: string[] };

const signatures = new WeakSet<NostrEvent>();
const validated = new WeakMap<NostrEvent, IncomingEventValidation>();

/**
 * Validate a Nostr event's cryptographic signature.
 * Uses nostr-tools verifyEvent which checks id hash, pubkey format, and sig.
 *
 * @returns true if the event has a valid signature, false otherwise
 */
export function validateEvent(input: unknown): boolean {
	try {
		const shape = inspectEventShape(input);
		if (!shape) return false;
		if (signatures.has(shape.event)) return true;
		if (!validateEventResources(shape.event).valid) return false;
		return verifySnapshot(shape.event);
	} catch {
		return false;
	}
}

function verifySnapshot(event: NostrEvent): boolean {
	if (signatures.has(event)) return true;
	// verifyEvent trusts verifiedSymbol. Always give it a fresh, symbol-free
	// object, even when an internal snapshot has acquired library metadata.
	const { id, pubkey, sig, kind, created_at, content, tags } = event;
	if (!verifyEvent({ id, pubkey, sig, kind, created_at, content, tags })) return false;
	signatures.add(event);
	return true;
}

/** The single trust boundary: bounded shape/resources → signature → domain tags. */
export function validateIncomingEvent(input: unknown): IncomingEventValidation {
	try {
		const shape = inspectEventShape(input);
		if (!shape) return { valid: false, errors: ['Malformed or oversized event'] };
		const cached = validated.get(shape.event);
		if (cached) return cached;
		const resources = validateEventResources(shape.event);
		if (!resources.valid) return { valid: false, errors: resources.errors };
		if (!verifySnapshot(shape.event)) return { valid: false, errors: ['Invalid event signature'] };
		const tags = validateEventTags(shape.event);
		// Do not expose untrusted tag values in ingestion diagnostics/results.
		if (!tags.valid) return { valid: false, errors: ['Invalid event tags'] };
		const result: IncomingEventValidation = Object.freeze({ valid: true, errors: [], ...shape });
		validated.set(shape.event, result);
		return result;
	} catch {
		return { valid: false, errors: ['Event validation failed'] };
	}
}
