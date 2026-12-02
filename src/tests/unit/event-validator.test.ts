import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	finalizeEvent,
	generateSecretKey,
	verifiedSymbol,
	verifyEvent,
	type EventTemplate
} from 'nostr-tools';
import { from, lastValueFrom, toArray } from 'rxjs';

vi.mock('nostr-tools', async (importOriginal) => {
	const actual = await importOriginal<typeof import('nostr-tools')>();
	return { ...actual, verifyEvent: vi.fn(actual.verifyEvent) };
});

import { validateEvent, validateIncomingEvent } from '$lib/nostr/event-validator';
import { onlyValidEvents } from '$lib/nostr/valid-events';
import { ingestEventsFrom } from '$lib/nostr/event-ingestion';
import { createIngestionDiagnostics } from '$lib/nostr/ingestion-budget';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

const secret = generateSecretKey();
function signed(overrides: Partial<EventTemplate> = {}) {
	return finalizeEvent({ kind: 0, content: '{}', tags: [], created_at: 1, ...overrides }, secret);
}

describe('nonthrowing shared event boundary', () => {
	beforeEach(() => {
		vi.mocked(verifyEvent).mockClear();
	});

	it('verifies real signatures on fresh wire objects, ignoring verifiedSymbol', () => {
		const event = signed();
		expect(validateEvent(event)).toBe(true);
		event.content = 'mutated after signing';
		event[verifiedSymbol] = true;
		expect(validateEvent(event)).toBe(false);
		expect(validateIncomingEvent(event).valid).toBe(false);
	});

	it('does not trust malicious symbols or accessors and leaves wire objects untouched', () => {
		const event = signed();
		Object.defineProperty(event, Symbol('malicious'), {
			get() {
				throw new Error('secret');
			}
		});
		const result = validateIncomingEvent(event);
		expect(result.valid).toBe(true);
		if (!result.valid) throw new Error('Expected valid event');
		expect(Object.getOwnPropertySymbols(result.event)).toEqual([]);
		expect(result.event).not.toBe(event);
		expect(() => {
			result.event.tags.push(['x']);
		}).toThrow();
		expect(() => {
			result.event.sig = '0'.repeat(128);
		}).toThrow();
		const accessor = { ...event };
		const get = vi.fn(() => 'payload');
		Object.defineProperty(accessor, 'content', { get });
		expect(validateIncomingEvent(accessor).valid).toBe(false);
		expect(get).not.toHaveBeenCalled();
	});

	it.each(
		[
			null,
			1,
			[],
			{ kind: 37300, content: null, tags: [] },
			{ tags: null },
			{ tags: {} },
			{ tags: [null] },
			{ tags: [['x', 1]] },
			{ tags: [['x', {}]] },
			{ tags: [[]] },
			{ kind: -1 },
			{ kind: 65536 },
			{ kind: 0.5 },
			{ created_at: -1 },
			{ created_at: 0.5 },
			{ created_at: Number.MAX_SAFE_INTEGER + 1 },
			{ created_at: NaN },
			{ id: 'a'.repeat(65) },
			{ pubkey: 'not hex' },
			{ sig: '0' }
		].map((value) => ({ value }))
	)('rejects malformed input before cryptographic work: $value', ({ value }) => {
		const input =
			value && !Array.isArray(value) && typeof value === 'object'
				? { ...signed(), ...value }
				: value;
		expect(validateIncomingEvent(input).valid).toBe(false);
		expect(verifyEvent).not.toHaveBeenCalled();
	});

	it('rejects missing fields before cryptographic work', () => {
		expect(validateIncomingEvent({}).valid).toBe(false);
		expect(validateIncomingEvent({ kind: 0, content: '{}', tags: [] }).valid).toBe(false);
		expect(verifyEvent).not.toHaveBeenCalled();
	});

	it('rejects excessive collection lengths without reading their entries', () => {
		const tags = new Array(1_000_000);
		const get = vi.fn(() => {
			throw new Error('must not visit');
		});
		Object.defineProperty(tags, '0', { get });
		expect(validateIncomingEvent({ ...signed(), tags }).valid).toBe(false);
		expect(get).not.toHaveBeenCalled();
		expect(verifyEvent).not.toHaveBeenCalled();
	});

	it('rejects aggregate UTF-8 bytes and per-field limits before hashing', () => {
		const base = {
			...signed(),
			kind: 7301,
			content: 'solution',
			tags: [
				['client', 'bounty.ninja'],
				['a', `37300:${'b'.repeat(64)}:d`]
			]
		};
		for (const tags of [
			[...base.tags, ['cashu', 'x'.repeat(262_144)], ['cashu', 'x'.repeat(262_144)]],
			[...base.tags, ['cashu', '界'.repeat(262_144)]]
		])
			expect(validateIncomingEvent({ ...base, tags }).valid).toBe(false);
		expect(validateIncomingEvent({ ...signed(), content: 'x'.repeat(16_385) }).valid).toBe(false);
		expect(verifyEvent).not.toHaveBeenCalled();
	});

	it('accepts exactly the aggregate byte limit and rejects the next byte before hashing', () => {
		const tags = [
			['client', 'bounty.ninja'],
			['a', `37300:${'b'.repeat(64)}:d`],
			['cashu', 'x'.repeat(262_144)],
			['cashu', '']
		];
		const base = signed({ kind: 7301, content: 'solution', tags });
		const remaining =
			SECURITY_LIMITS.maxEventBytes - new TextEncoder().encode(JSON.stringify(base)).length;
		tags[3][1] = 'x'.repeat(remaining);
		const exact = signed({ kind: 7301, content: 'solution', tags });
		expect(validateIncomingEvent(exact).valid).toBe(true);
		vi.mocked(verifyEvent).mockClear();
		tags[3][1] += 'x';
		expect(validateIncomingEvent({ ...exact, tags }).valid).toBe(false);
		expect(verifyEvent).not.toHaveBeenCalled();
	});

	it('captures bounded array lengths without invoking proxy property getters', () => {
		const get = vi.fn(() => {
			throw new Error('untrusted getter');
		});
		const tags = new Proxy<string[][]>([], { get });
		expect(validateIncomingEvent({ ...signed(), tags }).valid).toBe(true);
		expect(get).not.toHaveBeenCalled();
		const proxy = Proxy.revocable({}, {});
		proxy.revoke();
		expect(validateIncomingEvent(proxy.proxy).valid).toBe(false);
	});

	it('contains cryptographic exceptions', () => {
		vi.mocked(verifyEvent).mockImplementationOnce(() => {
			throw new Error('sensitive error');
		});
		expect(validateIncomingEvent(signed())).toEqual({
			valid: false,
			errors: ['Event validation failed']
		});
		expect(validateIncomingEvent(signed()).valid).toBe(true);
	});

	it('does not hash twice across validation, ingestion, and EventStore', async () => {
		const event = signed({ created_at: 2 });
		const events = await lastValueFrom(
			from([event]).pipe(onlyValidEvents(), ingestEventsFrom('relay'), toArray())
		);
		expect(events.map((e) => e.id)).toEqual([event.id]);
		expect(verifyEvent).toHaveBeenCalledTimes(1);
	});

	it.each(['relay', 'search', 'profile', 'cache'] as const)(
		'keeps %s streams alive after malformed JSON and invalid signatures',
		async (source) => {
			const event = signed({ created_at: 10 });
			const invalid = { ...signed(), sig: '0'.repeat(128), [verifiedSymbol]: true };
			const inputs = [
				JSON.parse('null'),
				JSON.parse('{"kind":37300,"content":null,"tags":[]}'),
				invalid,
				event
			];
			const values = await lastValueFrom(
				from(inputs).pipe(onlyValidEvents(), ingestEventsFrom(source), toArray())
			);
			expect(values.map((e) => e.id)).toEqual([event.id]);
			const direct = await lastValueFrom(from(inputs).pipe(ingestEventsFrom(source), toArray()));
			expect(direct.map((e) => e.id)).toEqual([event.id]);
		}
	);

	it('rate limits redacted diagnostics', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		let time = 0;
		const report = createIngestionDiagnostics(100, () => time);
		for (let i = 0; i < 100; i++) report();
		expect(warn).toHaveBeenCalledTimes(1);
		time = 100;
		report();
		expect(warn).toHaveBeenCalledTimes(2);
		expect(
			warn.mock.calls.every(
				(call) =>
					call.length === 1 &&
					call[0] === '[event-ingestion] Rejected event or unavailable public cache operation'
			)
		).toBe(true);
		warn.mockRestore();
	});
});
