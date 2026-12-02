import type { RelayOptions } from 'applesauce-relay';
import { SECURITY_LIMITS } from '$lib/utils/security-limits';

/**
 * One admission budget per Relay's WebSocket constructor, shared by every
 * subscription and socket generation. Exhaustion requires a new Relay instance.
 */
export function boundedWebSocket(
	Base: NonNullable<RelayOptions['WebSocket']>,
	onExhausted: () => void
): NonNullable<RelayOptions['WebSocket']> {
	let exhausted = false;
	let attemptedEvents = 0;
	let receivedFrames = 0;
	let receivedBytes = 0;
	// Allow a control-frame allowance alongside maxQueryEvents, but also bound
	// parsing work for floods of tiny NOTICE, unknown or malformed/empty frames.
	const maxFrames = SECURITY_LIMITS.maxQueryEvents * 2;
	const encoder = new TextEncoder();
	return new Proxy(Base, {
		construct(Target, args) {
			// Automatic retries must not create a fresh socket/budget after a flood.
			if (exhausted) throw new Error('Relay transport budget exhausted');
			const socket = Reflect.construct(Target, args) as WebSocket;
			const exhaust = () => {
				if (exhausted) return;
				exhausted = true;
				try {
					// Withdraw financial coverage BEFORE closing the shared socket.
					onExhausted();
				} finally {
					if (socket.readyState < 2) socket.close(1000, 'Client relay budget exhausted');
				}
			};
			return new Proxy(socket, {
				get(target, key) {
					const value = Reflect.get(target, key, target);
					return typeof value === 'function' ? value.bind(target) : value;
				},
				set(target, key, value) {
					if (key === 'onmessage' && typeof value === 'function') {
						target.onmessage = (event: MessageEvent) => {
							if (exhausted) return;
							if (++receivedFrames > maxFrames) {
								exhaust();
								return;
							}
							if (typeof event.data !== 'string') {
								exhaust();
								return;
							}
							// Check code units first to avoid allocating an oversized byte array.
							if (event.data.length > SECURITY_LIMITS.maxRelayMessageBytes) {
								exhaust();
								return;
							}
							const bytes = encoder.encode(event.data).byteLength;
							receivedBytes += bytes;
							if (
								bytes > SECURITY_LIMITS.maxRelayMessageBytes ||
								receivedBytes > SECURITY_LIMITS.maxQueryBytes
							) {
								exhaust();
								return;
							}
							try {
								const message: unknown = JSON.parse(event.data);
								if (!Array.isArray(message)) return;
								if (message[0] === 'EVENT') {
									// Count malformed, off-filter and duplicate attempts before
									// ANY subscriber or cryptographic validator sees the frame.
									if (++attemptedEvents > SECURITY_LIMITS.maxQueryEvents) {
										exhaust();
										return;
									}
								} else if (
									!['AUTH', 'EOSE', 'OK', 'CLOSED', 'COUNT', 'NEG-MSG', 'NEG-ERR'].includes(
										message[0]
									)
								) {
									// In particular, NEVER forward NOTICE to Relay's unbounded
									// scan accumulator. Keep no notice/unknown-frame metadata.
									// Their raw bytes still consume the lifetime byte budget.
									return;
								}
							} catch {
								return;
							}
							value.call(target, event);
						};
						return true;
					}
					return Reflect.set(target, key, value, target);
				}
			});
		}
	});
}
