import { Relay, ReqCloseError, type RelayOptions } from 'applesauce-relay';
import type { Filter } from 'nostr-tools';
import {
	defer,
	EMPTY,
	endWith,
	filter,
	finalize,
	ignoreElements,
	merge,
	Observable,
	of,
	repeat,
	ReplaySubject,
	share,
	Subject,
	takeUntil,
	tap
} from 'rxjs';
import { boundedWebSocket } from './bounded-relay-transport';

export type CoverageStatus = 'loading' | 'ready' | 'timed-out' | 'disconnected' | 'truncated';
export interface RelayCoverage {
	generation: number;
	status: CoverageStatus;
}
export interface FinancialCoverage {
	status: CoverageStatus;
	ready: boolean;
	relays: Readonly<Record<string, RelayCoverage>>;
}

// bounty.ninja never consumes NIP-11 relay metadata documents. Disable applesauce-relay's
// automatic HTTP fetchInformationDocument() so malicious relays cannot trigger unguarded
// redirects or oversized JSON responses on connect/subscribe.
Relay.fetchInformationDocument = () => of(null);

let generation = 0;

/**
 * Raw protocol adapter on the SAME socket as normal Applesauce traffic.
 * Keep its ready/auth/watchtower/retry machinery, but never consume req()'s
 * synthesized EOSE. Every retry gets a new ID, so old frames cannot finish it.
 */
export class FinancialRelay extends Relay {
	readonly transportTruncated$: ReplaySubject<void>;
	#transportExhausted = false;

	constructor(url: string, options?: RelayOptions) {
		const truncated = new ReplaySubject<void>(1);
		let exhaust = () => {};
		const Base = options?.WebSocket ?? globalThis.WebSocket;
		super(url, {
			...options,
			...(Base ? { WebSocket: boundedWebSocket(Base, () => exhaust()) } : {})
		});
		this.transportTruncated$ = truncated;
		exhaust = () => {
			this.#transportExhausted = true;
			truncated.next();
			this._ready$.next(false);
			this.socket.complete();
		};
	}

	get transportExhausted(): boolean {
		return this.#transportExhausted;
	}

	protected override startReconnectTimer(error: Error | CloseEvent): void {
		if (!this.#transportExhausted) super.startReconnectTimer(error);
	}

	/** Complete ordinary requests too; exhaustion must not yield synthetic EOSE. */
	override req(...args: Parameters<Relay['req']>): ReturnType<Relay['req']> {
		return super.req(...args).pipe(takeUntil(this.transportTruncated$));
	}

	override subscription(
		...args: Parameters<Relay['subscription']>
	): ReturnType<Relay['subscription']> {
		return super.subscription(...args).pipe(takeUntil(this.transportTruncated$));
	}

	override request(...args: Parameters<Relay['request']>): ReturnType<Relay['request']> {
		return super.request(...args).pipe(takeUntil(this.transportTruncated$));
	}

	financialMessages(
		query: Filter,
		onCoverage: (coverage: RelayCoverage) => void
	): Observable<unknown[]> {
		return defer(() => {
			if (this.#transportExhausted) {
				onCoverage({ generation: ++generation, status: 'truncated' });
				return EMPTY;
			}
			let current = 0;
			return this.#liveFinancialMessages(query, (coverage) => {
				current = coverage.generation;
				onCoverage(coverage);
			}).pipe(
				takeUntil(
					this.transportTruncated$.pipe(
						tap(() => {
							onCoverage({ generation: current, status: 'truncated' });
						})
					)
				)
			);
		});
	}

	#liveFinancialMessages(
		query: Filter,
		onCoverage: (coverage: RelayCoverage) => void
	): Observable<unknown[]> {
		return defer(() => {
			const current = ++generation;
			const id = `financial:${current}`;
			let live = true;
			let requested = false;
			const reset = new Subject<never>();
			const state = (status: CoverageStatus) => {
				if (live && !this.#transportExhausted) onCoverage({ generation: current, status });
			};
			state('loading');
			const messages = this.multiplex<unknown[]>(
				() => {
					requested = true;
					state('loading');
					return ['REQ', id, query];
				},
				() => ['CLOSE', id],
				(message: unknown) => Array.isArray(message) && message[1] === id
			).pipe(
				tap((message) => {
					if (message[0] === 'CLOSED') {
						// Only preserve the protocol prefix needed by Applesauce's AUTH gate.
						throw new ReqCloseError(
							typeof message[2] === 'string' && message[2].startsWith('auth-required:')
								? 'auth-required:'
								: 'Financial request closed'
						);
					}
				}),
				this.handleAuthRequiredForReq('REQ'),
				share()
			);
			// Invalidate synchronously, including explicit pool close and watchtower reset.
			const loss = merge(this.close$, this.closing$).subscribe(() => state('disconnected'));
			const invalidate = () => {
				state('disconnected');
				// A watchtower reset can leave the physical socket open. End this
				// request too, so retry sends a new ID and cannot reuse its old EOSE.
				if (requested) reset.error(new Error('Financial relay coverage reset'));
			};
			const resets = merge(
				this.error$.pipe(filter((error) => error !== null)),
				this.ready$.pipe(filter((ready) => !ready))
			).subscribe(invalidate);
			let opened = this.connected;
			const open = this.open$.subscribe(() => {
				if (opened) invalidate();
				opened = true;
			});
			return this.waitForReady(
				this.waitForAuth(
					this.authRequiredForRead$,
					merge(reset, this.watchTower, messages).pipe(
						takeUntil(messages.pipe(ignoreElements(), endWith(true)))
					)
				)
			).pipe(
				finalize(() => {
					state('disconnected');
					live = false;
					loss.unsubscribe();
					resets.unsubscribe();
					open.unsubscribe();
				})
			);
		}).pipe(
			this.customRetryOperator(true, this.subscriptionReconnect),
			// A clean socket close completes multiplex; a new request needs new EOSE.
			repeat({ delay: 1000 })
		);
	}

	override close(): void {
		// Relay.close() unsubscribes the socket without notifying close$.
		this.closing$.next();
		super.close();
	}
}
