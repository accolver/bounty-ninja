import type { NostrEvent } from 'nostr-tools';
import {
	paymentJournal,
	type PaymentOperationJournal,
	type PaymentOperationRecord
} from './payment-journal';
import { publishSignedEvent } from '$lib/nostr/signer.svelte';
import { assertPaymentWritesEnabled } from '$lib/utils/env';

type PublishSigned = (event: NostrEvent) => Promise<{ success: boolean }>;

/** Persist relay acknowledgement only after a relay accepts the exact signed event. */
export async function publishJournaledEvent(
	record: PaymentOperationRecord,
	journal: PaymentOperationJournal = paymentJournal,
	publish: PublishSigned = publishSignedEvent
): Promise<PaymentOperationRecord> {
	assertPaymentWritesEnabled();
	const current = await journal.get(record.id);
	if (!current) throw new Error(`Payment operation not found: ${record.id}`);
	if (current.status === 'confirmed') return current;
	if (current.status === 'failed') {
		throw new Error('Failed payment operation cannot be published');
	}
	if (current.status === 'published') {
		if (
			!current.intent.requiresWalletHandoff ||
			Boolean(current.recovery?.walletHandoffConfirmedAt)
		) {
			return journal.transition(current.id, 'confirmed');
		}
		return current;
	}
	if (!current.signedEvent) throw new Error('The exact signed event is unavailable');

	let broadcast: { success: boolean };
	try {
		broadcast = await publish(structuredClone(current.signedEvent));
	} catch (error) {
		const latest = (await journal.get(current.id)) ?? current;
		if (latest.status !== 'recovery-required') {
			await journal.transition(latest.id, 'recovery-required', { failureClass: 'relay' });
		}
		throw error;
	}
	if (!broadcast.success) {
		const latest = (await journal.get(current.id)) ?? current;
		if (latest.status !== 'recovery-required') {
			await journal.transition(latest.id, 'recovery-required', { failureClass: 'relay' });
		}
		throw new Error('No relay accepted the event');
	}

	const published = await journal.transition(current.id, 'published', {
		relayAcknowledgedAt: Date.now()
	});
	if (
		!published.intent.requiresWalletHandoff ||
		Boolean(published.recovery?.walletHandoffConfirmedAt)
	) {
		return journal.transition(published.id, 'confirmed');
	}
	return published;
}
