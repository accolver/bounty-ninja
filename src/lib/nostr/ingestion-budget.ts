import type { NostrEvent } from 'nostr-tools';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

export interface EventShape {
	event: NostrEvent;
	bytes: number;
	residentBytes: number;
}

const shapes = new WeakMap<object, EventShape>();
const encoder = new TextEncoder();
const fields = ['id', 'pubkey', 'sig', 'kind', 'created_at', 'content', 'tags'] as const;

// Read a fixed number of own data properties. Never enumerate attacker keys or
// invoke accessors/toJSON/iterators, and never copy verification/cache symbols.
function own(object: object, key: PropertyKey): unknown {
	return Object.getOwnPropertyDescriptor(object, key)?.value;
}

/** A bounded, symbol-free wire snapshot; null includes malformed/proxy input. */
export function inspectEventShape(input: unknown): EventShape | null {
	try {
		if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
		const cached = shapes.get(input);
		if (cached) return cached;
		const id = own(input, 'id');
		const pubkey = own(input, 'pubkey');
		const sig = own(input, 'sig');
		const kind = own(input, 'kind');
		const created_at = own(input, 'created_at');
		const content = own(input, 'content');
		const tags = own(input, 'tags');
		if (
			typeof id !== 'string' ||
			id.length !== 64 ||
			!/^[0-9a-f]+$/.test(id) ||
			typeof pubkey !== 'string' ||
			pubkey.length !== 64 ||
			!/^[0-9a-f]+$/.test(pubkey) ||
			typeof sig !== 'string' ||
			sig.length !== 128 ||
			!/^[0-9a-f]+$/.test(sig) ||
			typeof kind !== 'number' ||
			!Number.isSafeInteger(kind) ||
			kind < 0 ||
			kind > 65535 ||
			typeof created_at !== 'number' ||
			!Number.isSafeInteger(created_at) ||
			created_at < 0 ||
			typeof content !== 'string' ||
			content.length > 100_000 ||
			!Array.isArray(tags)
		)
			return null;
		const tagCount = own(tags, 'length');
		if (
			typeof tagCount !== 'number' ||
			!Number.isSafeInteger(tagCount) ||
			tagCount < 0 ||
			tagCount > 32
		)
			return null;

		// Count exact canonical JSON bytes incrementally, stopping before aggregate
		// allocations can grow with the number of individually legal Cashu tags.
		const base = JSON.stringify({ id, pubkey, sig, kind, created_at, content, tags: [] });
		let bytes = encoder.encode(base).length;
		let characters = base.length;
		const copied: string[][] = [];
		for (let i = 0; i < tagCount; i++) {
			const tag = own(tags, String(i));
			if (!Array.isArray(tag)) return null;
			const arity = own(tag, 'length');
			if (typeof arity !== 'number' || !Number.isSafeInteger(arity) || arity < 1 || arity > 4)
				return null;
			const values: string[] = [];
			for (let j = 0; j < arity; j++) {
				const value = own(tag, String(j));
				const limit = j === 1 && values[0] === 'cashu' ? SECURITY_LIMITS.maxTokenCharacters : 2048;
				if (typeof value !== 'string' || value.length > limit) return null;
				values.push(value);
			}
			const encoded = JSON.stringify(values);
			bytes += encoder.encode(encoded).length + (i ? 1 : 0);
			characters += encoded.length + (i ? 1 : 0);
			if (bytes > SECURITY_LIMITS.maxEventBytes) return null;
			Object.freeze(values);
			copied.push(values);
		}
		if (bytes > SECURITY_LIMITS.maxEventBytes) return null;
		Object.freeze(copied);
		const event: NostrEvent = { id, pubkey, sig, kind, created_at, content, tags: copied };
		// Keep metadata symbols extensible for Applesauce, but wire identity immutable.
		for (const field of fields)
			Object.defineProperty(event, field, { writable: false, configurable: false });
		const result = Object.freeze({
			event,
			bytes,
			residentBytes: Math.max(bytes, characters * 2) + 256 + copied.length * 64
		});
		shapes.set(event, result);
		return result;
	} catch {
		return null;
	}
}

/** One redacted message per interval across all rejection sources. */
export function createIngestionDiagnostics(intervalMs = 30_000, now = Date.now) {
	let next = -Infinity;
	return () => {
		const time = now();
		if (time < next) return;
		next = time + intervalMs;
		console.warn('[event-ingestion] Rejected event or unavailable public cache operation');
	};
}

export const reportIngestionRejection = createIngestionDiagnostics();
