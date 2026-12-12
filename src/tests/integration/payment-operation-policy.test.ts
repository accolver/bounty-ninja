// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { Proof, Wallet } from '@cashu/cashu-ts';
import { finalizeEvent, type NostrEvent } from 'nostr-tools';

// Use the real payment-write guard and the UNMOCKED production claim policy.
// Only build configuration and the external mint are substituted; no network.
const publicEnv = vi.hoisted(() => ({ PUBLIC_PAYMENT_WRITES_ENABLED: 'true' }));
vi.mock('$env/dynamic/public', () => ({ env: publicEnv }));
vi.mock('$lib/cashu/mint', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/cashu/mint')>()),
	getWallet: vi.fn()
}));

import {
	PROOF_CLAIM_AUTHORIZATION_AVAILABLE,
	PROOF_CLAIM_UNAVAILABLE_MESSAGE
} from '$lib/cashu/proof-claim-policy';
import { arePaymentWritesEnabled } from '$lib/utils/env';
import { createPledgeToken, reclaimPledge, releasePledgeToSolver } from '$lib/cashu/escrow';
import { getWallet } from '$lib/cashu/mint';
import type { DecodedPledge } from '$lib/cashu/types';
import { CASHU_PAYMENT_SIGNER_PROTOCOL, type CashuPaymentSigner } from '$lib/cashu/payment-signer';
import {
	PaymentOperationJournal,
	type PaymentOperationIntent,
	type PaymentOperationKind
} from '$lib/cashu/payment-journal';
import {
	resumePaymentOperation,
	startPaymentOperation,
	type PaymentOperationDriver
} from '$lib/cashu/payment-operation';

const MINT = 'https://mint.example';
const PAYMENT_KEY = `02${'a'.repeat(64)}`;
const proofs: Proof[] = [
	{ id: 'keyset', amount: 10, secret: 'fixture-secret', C: 'fixture-point' }
];
const recovery = { token: 'cashuBexisting-output-fixture', outputProofs: proofs };
const pledge: DecodedPledge = {
	token: { mint: MINT, proofs, unit: 'sat' },
	mint: MINT,
	amount: 10,
	proofs,
	eventId: '1'.repeat(64),
	pledgerPubkey: '2'.repeat(64)
};

function intent(kind: PaymentOperationKind): PaymentOperationIntent {
	return {
		kind,
		sourceEventIds: kind === 'pledge' ? [] : [pledge.eventId],
		mintUrl: MINT,
		amount: 10,
		requiresWalletHandoff: false,
		bountyAddress: `37300:${'2'.repeat(64)}:policy-test`,
		targetPaymentPubkey: PAYMENT_KEY
	};
}

function signedEvent(kind: PaymentOperationKind): NostrEvent {
	return finalizeEvent(
		{
			kind: kind === 'pledge' ? 7302 : kind === 'release' ? 7304 : 7305,
			created_at: 1_700_000_000,
			tags: [['a', intent(kind).bountyAddress!]],
			content: 'Persist this exact recovery event'
		},
		new Uint8Array(32).fill(7)
	);
}

const unsignedCheckpoints = ['outputs-created', 'recovery-outputs'] as const;
const signedCheckpoints = ['event-signed', 'recovery-signed', 'published', 'confirmed'] as const;
const checkpoints = [...unsignedCheckpoints, ...signedCheckpoints] as const;
type Checkpoint = (typeof checkpoints)[number];

describe('payment-operation boundaries with the real unavailable claim policy', () => {
	let factory: IDBFactory;
	let dbName: string;
	let journal: PaymentOperationJournal;
	let driver: PaymentOperationDriver;
	let signer: CashuPaymentSigner;
	let mint: Wallet;

	beforeEach(() => {
		vi.clearAllMocks();
		publicEnv.PUBLIC_PAYMENT_WRITES_ENABLED = 'true';
		factory = new IDBFactory();
		dbName = crypto.randomUUID();
		journal = new PaymentOperationJournal(factory, dbName);
		signer = {
			protocol: CASHU_PAYMENT_SIGNER_PROTOCOL,
			getPublicKey: vi.fn(async () => PAYMENT_KEY),
			signP2PKProofs: vi.fn(async ({ proofs }) =>
				proofs.map((proof: Proof) => ({ ...proof, witness: { signatures: ['fixture-signature'] } }))
			)
		};
		mint = {
			keysetId: 'keyset',
			getFeesForProofs: vi.fn(() => 0),
			send: vi.fn(async () => ({ keep: [], send: structuredClone(proofs) }))
		} as unknown as Wallet;
		vi.mocked(getWallet).mockResolvedValue(mint);
		driver = {
			spend: vi.fn(async () => ({ token: recovery.token, proofs: structuredClone(proofs) })),
			sign: vi.fn(async () => signedEvent('release')),
			publish: vi.fn(async () => ({ acknowledged: true, acknowledgedAt: 123 })),
			handoff: vi.fn(async () => {})
		};
		expect(arePaymentWritesEnabled()).toBe(true);
		expect(PROOF_CLAIM_AUTHORIZATION_AVAILABLE).toBe(false);
	});

	afterEach(async () => {
		await journal.close();
	});

	function expectNoEffects() {
		expect(getWallet).not.toHaveBeenCalled();
		expect(mint.send).not.toHaveBeenCalled();
		expect(signer.signP2PKProofs).not.toHaveBeenCalled();
		expect(driver.spend).not.toHaveBeenCalled();
		expect(driver.sign).not.toHaveBeenCalled();
		expect(driver.publish).not.toHaveBeenCalled();
	}

	async function seedRecovery(kind: 'pledge' | 'release', checkpoint: Checkpoint) {
		// Seed an existing legacy operation directly: production start is forbidden.
		const created = await journal.create({ ...intent(kind), requiresWalletHandoff: true });
		await journal.transition(created.id, 'spending');
		await journal.transition(created.id, 'outputs-created', { recovery });
		const event = signedEvent(kind);
		if (checkpoint === 'recovery-outputs') {
			await journal.transition(created.id, 'recovery-required');
		} else if (checkpoint !== 'outputs-created') {
			await journal.transition(created.id, 'event-signed', { signedEvent: event });
			if (checkpoint === 'recovery-signed') {
				await journal.transition(created.id, 'recovery-required');
			} else if (checkpoint === 'published' || checkpoint === 'confirmed') {
				await journal.transition(created.id, 'published', { relayAcknowledgedAt: 123 });
				if (checkpoint === 'confirmed') {
					await journal.transition(created.id, 'confirmed', {
						recovery: { ...recovery, walletHandoffConfirmedAt: 124 }
					});
				}
			}
		}
		return { id: created.id, event };
	}

	it.each(['pledge', 'release'] as const)(
		'blocks the exported %s swap helper before wallet access or payment signing',
		async (kind) => {
			const operation =
				kind === 'pledge'
					? createPledgeToken(proofs, PAYMENT_KEY, MINT)
					: releasePledgeToSolver(pledge, signer, PAYMENT_KEY);
			await expect(operation).rejects.toThrow(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
			expectNoEffects();
		}
	);

	it.each(['pledge', 'release'] as const)(
		'blocks new %s operations before journal allocation despite writes=true',
		async (kind) => {
			const create = vi.spyOn(journal, 'create');
			await expect(startPaymentOperation(intent(kind), driver, journal)).rejects.toThrow(
				PROOF_CLAIM_UNAVAILABLE_MESSAGE
			);
			expect(create).not.toHaveBeenCalled();
			expect(await journal.listPending()).toEqual([]);
			expectNoEffects();
		}
	);

	it.each(['pledge', 'release'] as const)(
		'blocks prepared %s resumption before spending and leaves the journal intact',
		async (kind) => {
			const prepared = await journal.create(intent(kind));
			const transition = vi.spyOn(journal, 'transition');
			await expect(resumePaymentOperation(prepared.id, driver, journal)).rejects.toThrow(
				PROOF_CLAIM_UNAVAILABLE_MESSAGE
			);
			expect(transition).not.toHaveBeenCalled();
			expect(await journal.get(prepared.id)).toEqual(prepared);
			expectNoEffects();
		}
	);

	it.each(
		(['pledge', 'release'] as const).flatMap((kind) =>
			unsignedCheckpoints.map((checkpoint) => ({ kind, checkpoint }))
		)
	)(
		'blocks unsigned $kind resumption at $checkpoint under F2 and preserves recovery material',
		async ({ kind, checkpoint }) => {
			const { id } = await seedRecovery(kind, checkpoint);
			await journal.close();
			journal = new PaymentOperationJournal(factory, dbName);
			const before = await journal.get(id);
			const transition = vi.spyOn(journal, 'transition');
			await expect(resumePaymentOperation(id, driver, journal)).rejects.toThrow(
				PROOF_CLAIM_UNAVAILABLE_MESSAGE
			);
			expect(transition).not.toHaveBeenCalled();
			expect(await journal.get(id)).toEqual(before);
			expectNoEffects();
		}
	);

	it.each(
		(['pledge', 'release'] as const).flatMap((kind) =>
			signedCheckpoints.map((checkpoint) => ({ kind, checkpoint }))
		)
	)(
		'recovers persisted signed $kind at $checkpoint after reload without a new spend',
		async ({ kind, checkpoint }) => {
			const { id, event } = await seedRecovery(kind, checkpoint);
			await journal.close();
			journal = new PaymentOperationJournal(factory, dbName);
			vi.mocked(driver.sign).mockResolvedValue(event);
			const completed = await resumePaymentOperation(id, driver, journal);
			expect(completed.status).toBe('confirmed');
			expect(completed.recovery).toMatchObject(recovery);
			expect(JSON.stringify(completed.signedEvent)).toBe(JSON.stringify(event));
			expect(driver.spend).not.toHaveBeenCalled();
			expect(getWallet).not.toHaveBeenCalled();
			expect(signer.signP2PKProofs).not.toHaveBeenCalled();
			expect(driver.sign).not.toHaveBeenCalled();
			if (checkpoint === 'published' || checkpoint === 'confirmed') {
				expect(driver.publish).not.toHaveBeenCalled();
			} else {
				// Nostr-tools' transient verification Symbol is not a persisted wire field.
				expect(driver.publish).toHaveBeenCalledExactlyOnceWith(structuredClone(event));
			}
			expect(driver.handoff).toHaveBeenCalledTimes(checkpoint === 'confirmed' ? 0 : 1);
		}
	);

	it.each(unsignedCheckpoints)(
		'allows unsigned reclaim recovery at %s under F2 without a new spend',
		async (checkpoint) => {
			const created = await journal.create(intent('reclaim'));
			await journal.transition(created.id, 'spending');
			await journal.transition(created.id, 'outputs-created', { recovery });
			if (checkpoint === 'recovery-outputs') {
				await journal.transition(created.id, 'recovery-required');
			}
			const reclaimEvent = signedEvent('reclaim');
			vi.mocked(driver.sign).mockResolvedValue(reclaimEvent);
			const completed = await resumePaymentOperation(created.id, driver, journal);
			expect(completed.status).toBe('confirmed');
			expect(driver.spend).not.toHaveBeenCalled();
			expect(driver.sign).toHaveBeenCalledExactlyOnceWith(recovery);
			expect(driver.publish).toHaveBeenCalledExactlyOnceWith(structuredClone(reclaimEvent));
		}
	);

	it.each(['start', 'resume'] as const)(
		'allows reclaim %s through the real escrow signer checks and journal',
		async (action) => {
			driver.spend = vi.fn(async () => {
				const result = await reclaimPledge(pledge, signer);
				if (!result.success) throw new Error('Reclaim failed');
				return { proofs: result.sendProofs };
			});
			vi.mocked(driver.sign).mockResolvedValue(signedEvent('reclaim'));
			const completed =
				action === 'start'
					? await startPaymentOperation(intent('reclaim'), driver, journal)
					: await resumePaymentOperation(
							(await journal.create(intent('reclaim'))).id,
							driver,
							journal
						);
			expect(completed.status).toBe('confirmed');
			expect(signer.signP2PKProofs).toHaveBeenCalledExactlyOnceWith({
				mintUrl: MINT,
				proofs,
				purpose: 'reclaim'
			});
			expect(mint.send).toHaveBeenCalledOnce();
			expect(driver.spend).toHaveBeenCalledOnce();
		}
	);

	it('preserves uncertain-spend recovery instead of starting a second spend', async () => {
		const prepared = await journal.create(intent('release'));
		await journal.transition(prepared.id, 'spending');
		await expect(resumePaymentOperation(prepared.id, driver, journal)).rejects.toThrow(
			'Mint spend outcome is unknown'
		);
		expect(await journal.get(prepared.id)).toMatchObject({ status: 'recovery-required' });
		expectNoEffects();
	});

	it.each(checkpoints)('keeps the payment-write gate on %s recovery', async (checkpoint) => {
		const { id } = await seedRecovery('release', checkpoint);
		const before = await journal.get(id);
		publicEnv.PUBLIC_PAYMENT_WRITES_ENABLED = 'false';
		await expect(resumePaymentOperation(id, driver, journal)).rejects.toThrow(
			'Payment writes are disabled'
		);
		expect(await journal.get(id)).toEqual(before);
		expectNoEffects();
	});

	it('keeps the payment-write gate on reclaim and all new journals', async () => {
		publicEnv.PUBLIC_PAYMENT_WRITES_ENABLED = 'false';
		const create = vi.spyOn(journal, 'create');
		for (const kind of ['pledge', 'release', 'reclaim'] as const) {
			await expect(startPaymentOperation(intent(kind), driver, journal)).rejects.toThrow(
				'Payment writes are disabled'
			);
		}
		await expect(reclaimPledge(pledge, signer)).rejects.toThrow('Payment writes are disabled');
		expect(create).not.toHaveBeenCalled();
		expectNoEffects();
	});
});
