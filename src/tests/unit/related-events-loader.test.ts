import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BehaviorSubject, of, timer } from 'rxjs';
import { Relay, type RelayOptions } from 'applesauce-relay';
import { FinancialRelay, type FinancialCoverage } from '$lib/nostr/financial-relay';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';
import { verifyEvent, type NostrEvent } from 'nostr-tools';

const mocks = vi.hoisted(() => ({ ingest: vi.fn(), validate: vi.fn(), relay: vi.fn() }));
const admission = new BehaviorSubject({ exhausted: false, generation: 0 });
vi.mock('$lib/nostr/event-store', () => ({
	ingestionCapacity$: {
		subscribe: (callback: (value: { exhausted: boolean; generation: number }) => void) =>
			admission.subscribe(callback)
	}
}));
vi.mock('$lib/nostr/event-ingestion', () => ({
	ingestEvent: mocks.ingest,
	validateIncomingEvent: mocks.validate
}));
vi.mock('$lib/nostr/relay-pool', () => ({ pool: { relay: mocks.relay } }));
vi.mock('$lib/utils/env', () => ({ getDefaultRelays: vi.fn(() => []) }));

import {
	createGlobalProofOwnershipLoader,
	createRelatedEventsLoader
} from '$lib/nostr/loaders/related-events-loader';

/** Exercise the installed RxJS WebSocketSubject and Relay, not a mocked EOSE stream. */
class TestSocket {
	static instances: TestSocket[] = [];
	readyState = 0;
	sent: unknown[][] = [];
	onopen: ((event: unknown) => void) | null = null;
	onclose: ((event: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	constructor(readonly url: string) {
		TestSocket.instances.push(this);
	}
	open() {
		this.readyState = 1;
		this.onopen?.({});
	}
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	frame(data: unknown) {
		this.raw(JSON.stringify(data));
	}
	raw(data: string) {
		this.onmessage?.({ data });
	}
	close() {
		this.readyState = 3;
		this.onclose?.({ wasClean: true });
	}
	drop() {
		this.readyState = 3;
		this.onclose?.({ wasClean: false });
	}
	get id() {
		return this.sent.filter((message) => message[0] === 'REQ').at(-1)?.[1] as string;
	}
}
const options: RelayOptions = {
	WebSocket: TestSocket as unknown as NonNullable<RelayOptions['WebSocket']>,
	keepAlive: 30_000,
	subscriptionRetry: { count: 3, delay: 1 }
};
const address = '37300:author:id';
const event = {
	id: 'a'.repeat(64),
	pubkey: 'b'.repeat(64),
	kind: 7302,
	created_at: 1,
	content: '',
	tags: [['a', address]],
	sig: 'c'.repeat(128)
};

describe('financial wire coverage with applesauce-relay 5.1', () => {
	const cleanups: Array<{ unsubscribe(): void }> = [];
	let relays: Map<string, FinancialRelay>;
	beforeEach(() => {
		vi.useFakeTimers();
		TestSocket.instances = [];
		admission.next({ exhausted: false, generation: 0 });
		relays = new Map();
		mocks.ingest.mockReset().mockReturnValue(true);
		mocks.validate.mockReset().mockReturnValue({ valid: false });
		mocks.relay.mockImplementation((url: string) => {
			let relay = relays.get(url);
			if (!relay) {
				relay = new FinancialRelay(url, options);
				relay.information$ = of(null);
				relay.reconnectTimer = () => timer(1);
				relays.set(url, relay);
			}
			return relay;
		});
	});
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup.unsubscribe();
		vi.restoreAllMocks();
		vi.clearAllTimers();
		vi.useRealTimers();
	});
	function load(urls = ['wss://one']) {
		const updates: FinancialCoverage[] = [];
		const loader = createRelatedEventsLoader(address, urls, (state) => updates.push(state));
		cleanups.push(loader);
		for (const socket of TestSocket.instances) socket.open();
		return { loader, updates, latest: () => updates.at(-1)!, socket: TestSocket.instances[0] };
	}

	it('shares attempted EVENT admission across ordinary subscriptions and invalidates financial coverage before closing', async () => {
		const current = load();
		const relay = relays.get('wss://one')!;
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(true);
		const verifier = vi.fn((input: NostrEvent) => verifyEvent(input));
		const complete = vi.fn();
		for (const id of ['ordinary-one', 'ordinary-two']) {
			cleanups.push(
				relay.subscription({ kinds: [7302] }, { id }).subscribe({
					next: (response) => {
						if (response !== 'EOSE') verifier(response);
					},
					complete
				})
			);
		}
		const ids = ['ordinary-one', 'ordinary-two'];
		for (let i = 0; i < 6000; i++) {
			current.socket.frame(['EVENT', ids[i % 2], event]);
		}
		expect(verifier).toHaveBeenCalledTimes(SECURITY_LIMITS.maxQueryEvents);
		expect(verifier.mock.results.every((result) => result.value === false)).toBe(true);
		expect(complete).toHaveBeenCalledTimes(2);
		expect(current.latest().status).toBe('truncated');
		expect(current.socket.readyState).toBe(3);
		const sockets = TestSocket.instances.length;
		const late = vi.fn();
		// Even explicit library resubscribe options cannot resurrect the budget.
		cleanups.push(
			relay.subscription({ kinds: [7302] }, { resubscribe: true }).subscribe({
				next: late,
				complete: late
			})
		);
		const updates: FinancialCoverage[] = [];
		cleanups.push(createGlobalProofOwnershipLoader(['wss://one'], (state) => updates.push(state)));
		expect(updates.at(-1)?.status).toBe('truncated');
		await vi.advanceTimersByTimeAsync(31_000);
		expect(TestSocket.instances).toHaveLength(sockets);
		expect(late).toHaveBeenCalledExactlyOnceWith();
	});

	it('retains a shared EVENT budget across a reconnect before exhaustion', async () => {
		const relay = mocks.relay('wss://one') as FinancialRelay;
		const verifier = vi.fn((input: NostrEvent) => verifyEvent(input));
		cleanups.push(
			relay.subscription({ kinds: [7302] }, { id: 'ordinary' }).subscribe((response) => {
				if (response !== 'EOSE') verifier(response);
			})
		);
		const first = TestSocket.instances[0];
		first.open();
		for (let i = 0; i < 2500; i++) first.frame(['EVENT', 'ordinary', event]);
		first.drop();
		await vi.advanceTimersByTimeAsync(10);
		const second = TestSocket.instances.at(-1)!;
		expect(second).not.toBe(first);
		second.open();
		for (let i = 0; i < 3500; i++) second.frame(['EVENT', 'ordinary', event]);
		expect(verifier).toHaveBeenCalledTimes(SECURITY_LIMITS.maxQueryEvents);
		expect(second.readyState).toBe(3);
		await vi.advanceTimersByTimeAsync(31_000);
		expect(TestSocket.instances).toHaveLength(2);
	});

	it('enforces cumulative raw bytes for ordinary subscriptions before signature work', () => {
		const relay = mocks.relay('wss://one') as FinancialRelay;
		const verifier = vi.fn((input: NostrEvent) => verifyEvent(input));
		cleanups.push(
			relay.subscription({ kinds: [7302] }, { id: 'ordinary' }).subscribe((response) => {
				if (response !== 'EOSE') verifier(response);
			})
		);
		const socket = TestSocket.instances[0];
		socket.open();
		const raw = JSON.stringify(['EVENT', 'ordinary', { ...event, content: 'x'.repeat(400_000) }]);
		const allowed = Math.floor(
			SECURITY_LIMITS.maxQueryBytes / new TextEncoder().encode(raw).byteLength
		);
		for (let i = 0; i < allowed + 10; i++) socket.raw(raw);
		expect(verifier).toHaveBeenCalledTimes(allowed);
		expect(socket.readyState).toBe(3);
	});

	it('drops NOTICE and unknown frames without retaining diagnostic history, while preserving small controls', () => {
		const relay = mocks.relay('wss://one') as FinancialRelay;
		const responses = vi.fn();
		cleanups.push(relay.subscription({ kinds: [0] }, { id: 'ordinary' }).subscribe(responses));
		const notices = vi.fn();
		cleanups.push(relay.notices$.subscribe(notices));
		const messages = vi.fn();
		cleanups.push(relay.message$.subscribe(messages));
		const socket = TestSocket.instances[0];
		socket.open();
		for (let i = 0; i < 1000; i++) {
			socket.frame(['NOTICE', 'x'.repeat(1024)]);
			socket.frame(['UNKNOWN', 'x'.repeat(1024)]);
		}
		expect(relay.notices).toEqual([]);
		expect(notices).toHaveBeenCalledExactlyOnceWith([]);
		expect(messages).not.toHaveBeenCalled();
		socket.frame(['AUTH', 'small-challenge']);
		socket.frame(['EOSE', 'ordinary']);
		expect(relay.challenge).toBe('small-challenge');
		expect(responses).toHaveBeenCalledExactlyOnceWith('EOSE');
		expect(socket.readyState).toBe(1);
	});

	it.each(['NOTICE', 'UNKNOWN'])(
		'%s floods consume raw byte budget and stop all further parsing',
		(verb) => {
			const relay = mocks.relay('wss://one') as FinancialRelay;
			cleanups.push(relay.subscription({ kinds: [0] }).subscribe());
			const socket = TestSocket.instances[0];
			socket.open();
			const raw = JSON.stringify([verb, 'x'.repeat(400_000)]);
			for (let i = 0; i < 100; i++) socket.raw(raw);
			expect(relay.notices).toEqual([]);
			expect(socket.readyState).toBe(3);
			const parse = vi.spyOn(JSON, 'parse');
			for (let i = 0; i < 1000; i++) socket.raw(raw);
			expect(parse).not.toHaveBeenCalled();
		}
	);

	it.each(['["NOTICE",""]', '["UNKNOWN"]', ''])('bounds tiny/empty frame floods: %s', (raw) => {
		const relay = mocks.relay('wss://one') as FinancialRelay;
		cleanups.push(relay.subscription({ kinds: [0] }).subscribe());
		const socket = TestSocket.instances[0];
		socket.open();
		for (let i = 0; i < SECURITY_LIMITS.maxQueryEvents * 2; i++) socket.raw(raw);
		expect(socket.readyState).toBe(1);
		expect(relay.notices).toEqual([]);
		socket.raw(raw);
		expect(socket.readyState).toBe(3);
		const parse = vi.spyOn(JSON, 'parse');
		for (let i = 0; i < 1000; i++) socket.raw(raw);
		expect(parse).not.toHaveBeenCalled();
	});

	it('reproduces installed req synthetic EOSE, while silence never grants coverage', async () => {
		const relay = new Relay('wss://baseline', options);
		relay.information$ = of(null);
		const responses: unknown[] = [];
		cleanups.push(relay.req({ kinds: [7302] }).subscribe((value) => responses.push(value)));
		TestSocket.instances[0].open();
		const current = load();
		await vi.advanceTimersByTimeAsync(10_001);
		expect(responses).toEqual(['EOSE']);
		expect(current.latest().status).toBe('timed-out');
		expect(current.updates.some((state) => state.ready)).toBe(false);
	});

	it('requires real EOSE from every selected relay; duplicate and late EOSE cannot help', async () => {
		const current = load(['wss://one', 'wss://two']);
		const [one, two] = TestSocket.instances;
		one.frame(['EOSE', one.id]);
		one.frame(['EOSE', one.id]);
		expect(current.latest().ready).toBe(false);
		await vi.advanceTimersByTimeAsync(10_001);
		two.frame(['EOSE', two.id]);
		expect(current.latest().status).toBe('timed-out');
		expect(current.latest().ready).toBe(false);
	});

	it('invalidates immediately on disconnect and requires a fresh-generation wire EOSE', async () => {
		const current = load();
		const oldId = current.socket.id;
		current.socket.frame(['EOSE', oldId]);
		expect(current.latest().ready).toBe(true);
		current.socket.drop();
		expect(current.latest().ready).toBe(false);
		await vi.advanceTimersByTimeAsync(10);
		const reconnected = TestSocket.instances.at(-1)!;
		reconnected.open();
		expect(reconnected.id).not.toBe(oldId);
		reconnected.frame(['EOSE', oldId]);
		expect(current.latest().ready).toBe(false);
		reconnected.frame(['EOSE', reconnected.id]);
		expect(current.latest().ready).toBe(true);
	});

	it('invalidates explicit close and watchtower reset', () => {
		const current = load();
		current.socket.frame(['EOSE', current.socket.id]);
		relays.get('wss://one')!.error$.next(new Error('reset'));
		expect(current.latest().ready).toBe(false);
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(false);
		relays.get('wss://one')!.close();
		expect(current.latest().status).toBe('disconnected');
	});

	it('watchtower reset on an open socket reissues a fresh query rather than hanging disconnected', async () => {
		const current = load();
		const oldId = current.socket.id;
		current.socket.frame(['EOSE', oldId]);
		relays.get('wss://one')!.error$.next(new Error('reset'));
		expect(current.latest().ready).toBe(false);
		await vi.advanceTimersByTimeAsync(2);
		expect(current.socket.id).not.toBe(oldId);
		current.socket.frame(['EOSE', oldId]);
		expect(current.latest().ready).toBe(false);
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(true);
	});

	it('keeps AUTH gating on the shared relay', async () => {
		const current = load();
		current.socket.frame(['AUTH', 'challenge']);
		current.socket.frame(['CLOSED', current.socket.id, 'auth-required: authenticate']);
		await vi.advanceTimersByTimeAsync(10);
		const relay = relays.get('wss://one')!;
		expect(relay.challenge).toBe('challenge');
		let required = false;
		cleanups.push(
			relay.authRequiredForRead$.subscribe((value) => {
				required = value;
			})
		);
		expect(required).toBe(true);
		expect(current.latest().ready).toBe(false);
		const oldId = current.socket.id;
		expect(current.socket.sent.filter((frame) => frame[0] === 'REQ')).toHaveLength(1);
		const authenticated = relay.auth({ ...event, kind: 22242 });
		current.socket.frame(['OK', event.id, true, '']);
		await authenticated;
		expect(current.socket.id).not.toBe(oldId);
		current.socket.frame(['EOSE', oldId]);
		expect(current.latest().ready).toBe(false);
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(true);
	});

	it('ignores malformed raw JSON/objects and off-filter events, then ingests a matching event', () => {
		const current = load();
		current.socket.raw('{');
		current.socket.raw('null');
		current.socket.frame(['EVENT', current.socket.id, null]);
		current.socket.frame(['EVENT', current.socket.id, { ...event, tags: [null] }]);
		current.socket.frame(['EVENT', current.socket.id, { ...event, kind: 1 }]);
		current.socket.frame(['EVENT', current.socket.id, event]);
		expect(mocks.ingest).toHaveBeenCalledExactlyOnceWith(event, 'relay');
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(true);
	});

	it('counts invalid and duplicate events against a hard query-event budget', () => {
		const current = load();
		for (let i = 0; i < SECURITY_LIMITS.maxQueryEvents; i++)
			current.socket.frame(['EVENT', current.socket.id, null]);
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(true);
		current.socket.frame(['EVENT', current.socket.id, null]);
		expect(current.latest().status).toBe('truncated');
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(false);
		expect(mocks.ingest).not.toHaveBeenCalled();
	});

	it('an EVENT without wire EOSE still times out and a second relay error stays incomplete', async () => {
		const current = load(['wss://one', 'wss://two']);
		current.socket.frame(['EVENT', current.socket.id, event]);
		const two = TestSocket.instances[1];
		two.frame(['EOSE', two.id]);
		two.drop();
		expect(current.latest().ready).toBe(false);
		await vi.advanceTimersByTimeAsync(10_001);
		expect(current.latest().relays['wss://one'].status).toBe('timed-out');
		expect(current.updates.some((state) => state.ready)).toBe(false);
	});

	it('a clean connection close also invalidates ready coverage and resubscribes', async () => {
		const current = load();
		current.socket.frame(['EOSE', current.socket.id]);
		current.socket.close();
		expect(current.latest().ready).toBe(false);
		await vi.advanceTimersByTimeAsync(1001);
		const next = TestSocket.instances.at(-1)!;
		next.open();
		expect(next.id).not.toBe(current.socket.id);
		next.frame(['EOSE', next.id]);
		expect(current.latest().ready).toBe(true);
	});

	it('enforces cumulative bytes and raw preparse frame bounds', () => {
		const current = load();
		const payload = { ...event, content: 'x'.repeat(400_000) };
		for (let i = 0; i < 90; i++) current.socket.frame(['EVENT', current.socket.id, payload]);
		expect(current.latest().status).toBe('truncated');
		const next = load(['wss://two']);
		TestSocket.instances.at(-1)!.raw('x'.repeat(SECURITY_LIMITS.maxRelayMessageBytes + 1));
		expect(next.latest().status).toBe('truncated');
	});

	it.each(['frame', 'capacity', 'timeout'])(
		'%s exhaustion withdraws peer readiness too and never accepts late frames',
		async (cause) => {
			const current = load(['wss://one', 'wss://two']);
			const [one, two] = TestSocket.instances;
			one.frame(['EOSE', one.id]);
			if (cause !== 'timeout') two.frame(['EOSE', two.id]);
			if (cause === 'frame') {
				// UTF-8 bytes exceed the bound even though code-unit length does not.
				one.raw('é'.repeat(Math.floor(SECURITY_LIMITS.maxRelayMessageBytes / 2) + 1));
			} else if (cause === 'capacity') {
				admission.next({ exhausted: true, generation: 0 });
			} else {
				await vi.advanceTimersByTimeAsync(10_001);
			}
			expect(current.latest().status).toBe(cause === 'timeout' ? 'timed-out' : 'truncated');
			expect(Object.values(current.latest().relays).some((state) => state.status === 'ready')).toBe(
				false
			);
			const count = current.updates.length;
			for (const socket of [one, two]) {
				socket.frame(['EOSE', socket.id]);
				socket.frame(['EVENT', socket.id, event]);
			}
			await vi.advanceTimersByTimeAsync(1000);
			expect(current.updates).toHaveLength(count);
			expect(mocks.ingest).not.toHaveBeenCalled();
		}
	);

	it('invalidates already-ready coverage when a valid event cannot be admitted', () => {
		const current = load();
		current.socket.frame(['EOSE', current.socket.id]);
		mocks.ingest.mockReturnValue(false);
		mocks.validate.mockReturnValue({ valid: true });
		current.socket.frame(['EVENT', current.socket.id, event]);
		expect(current.latest().status).toBe('truncated');
	});

	it('invalidates all scopes on residency exhaustion or public-cache reset', () => {
		const current = load();
		current.socket.frame(['EOSE', current.socket.id]);
		admission.next({ exhausted: true, generation: 0 });
		expect(current.latest().status).toBe('truncated');
		const sticky = load(['wss://sticky']);
		expect(sticky.latest().status).toBe('truncated');
		admission.next({ exhausted: false, generation: 1 });
		const fresh = load(['wss://fresh']);
		const socket = TestSocket.instances.at(-1)!;
		socket.frame(['EOSE', socket.id]);
		expect(fresh.latest().ready).toBe(true);
		admission.next({ exhausted: false, generation: 2 });
		expect(fresh.latest().status).toBe('truncated');
	});

	it('empty scopes and unsubscribed callbacks never become ready', () => {
		const empty = load([]);
		expect(empty.latest().ready).toBe(false);
		const current = load();
		current.loader.unsubscribe();
		const count = current.updates.length;
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.updates).toHaveLength(count);
	});

	it('uses bounded global pledge/payout query coverage', () => {
		const updates: FinancialCoverage[] = [];
		cleanups.push(createGlobalProofOwnershipLoader(['wss://one'], (state) => updates.push(state)));
		const socket = TestSocket.instances[0];
		socket.open();
		expect(socket.sent[0]).toEqual(['REQ', socket.id, { kinds: [7302, 7304] }]);
		socket.frame(['EOSE', socket.id]);
		expect(updates.at(-1)?.ready).toBe(true);
	});

	it('normalizes equivalent relay URLs before deduplicating subscriptions', () => {
		const current = load(['wss://one', 'WSS://ONE:443/']);
		expect(TestSocket.instances).toHaveLength(1);
		current.socket.frame(['EOSE', current.socket.id]);
		expect(current.latest().ready).toBe(true);
		expect(Object.keys(current.latest().relays)).toEqual(['wss://one']);
	});
});
