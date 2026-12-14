import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BountyDetail, FinancialProjection, Pledge, Solution } from '$lib/bounty/types';
import type { PaymentOperationRecord } from '$lib/cashu/payment-journal';
import { PAYMENT_JOURNAL_SCHEMA_VERSION } from '$lib/cashu/payment-journal-version';

const mocks = vi.hoisted(() => ({
	env: { PUBLIC_PAYMENT_WRITES_ENABLED: 'true' },
	listPending: vi.fn(),
	create: vi.fn(),
	transition: vi.fn(),
	publish: vi.fn(),
	sign: vi.fn(),
	verifyToken: vi.fn(),
	verifySpent: vi.fn(),
	decode: vi.fn(),
	toastError: vi.fn()
}));
vi.mock('$env/dynamic/public', () => ({ env: mocks.env }));
vi.mock('$lib/nostr/account.svelte', () => ({
	accountState: { pubkey: 'a'.repeat(64), isAuthenticated: true }
}));
vi.mock('$lib/nostr/signer.svelte', () => ({
	signEventTemplate: mocks.sign,
	publishEvent: vi.fn(),
	signerState: { ready: true, pubkey: 'a'.repeat(64), generation: 1 }
}));
vi.mock('$lib/cashu/payment-journal', () => ({
	paymentJournal: {
		listPending: mocks.listPending,
		listPendingForAccount: mocks.listPending,
		create: mocks.create,
		transition: mocks.transition
	}
}));
vi.mock('$lib/cashu/publish-journaled-event', () => ({ publishJournaledEvent: mocks.publish }));
vi.mock('$lib/cashu/manual-token-verifier', () => ({
	normalizeMinibitsPaymentPubkey: (key: string) => key,
	verifyManualP2PKToken: mocks.verifyToken,
	verifySourceProofsSpent: mocks.verifySpent
}));
vi.mock('$lib/cashu/token', () => ({ decodeToken: mocks.decode }));
vi.mock('$lib/nostr/rate-limiter', () => ({
	rateLimiter: { canPublish: () => ({ allowed: true }), recordPublish: vi.fn() }
}));
vi.mock('$lib/stores/connectivity.svelte', () => ({ connectivity: { online: true } }));
vi.mock('$lib/stores/toast.svelte', () => ({
	toastStore: { error: mocks.toastError, success: vi.fn() }
}));
vi.mock('$lib/nostr/loaders/profile-loader', () => ({
	createProfileLoader: () => ({ unsubscribe: vi.fn() })
}));
vi.mock('$lib/stores/reputation.svelte', () => ({
	reputationStore: { getReputation: () => null }
}));
vi.mock('$lib/stores/currency.svelte', () => ({
	currencyStore: { isUsd: false, toggle: vi.fn() }
}));

import PledgeForm from '$lib/components/pledge/PledgeForm.svelte';
import PledgeButton from '$lib/components/pledge/PledgeButton.svelte';
import PayoutTrigger from '$lib/components/voting/PayoutTrigger.svelte';
import RetractPledgeButton from '$lib/components/pledge/RetractPledgeButton.svelte';
import BountyDetailView from '$lib/components/bounty/BountyDetailView.svelte';
import { PROOF_CLAIM_UNAVAILABLE_MESSAGE } from '$lib/cashu/proof-claim-policy';

const AUTHOR = 'a'.repeat(64);
const ADDRESS = `37300:${AUTHOR}:policy`;
const pledge: Pledge = {
	id: 'pledge',
	pubkey: AUTHOR,
	paymentPubkey: `02${AUTHOR}`,
	bountyAddress: ADDRESS,
	amount: 10,
	cashuToken: 'cashuAsource',
	mintUrl: 'https://mint.example',
	createdAt: 1,
	message: '',
	event: { id: 'pledge', pubkey: AUTHOR, created_at: 1, kind: 7302, tags: [], content: '', sig: '' }
};
const solution: Solution = {
	event: pledge.event,
	id: 'solution',
	pubkey: 'b'.repeat(64),
	paymentPubkey: `02${'b'.repeat(64)}`,
	bountyAddress: ADDRESS,
	description: '',
	antiSpamTokens: [],
	antiSpamAmount: 0,
	deliverableUrl: null,
	createdAt: 2,
	voteWeight: 0
};

function saved(kind: 'pledge' | 'release', signed: boolean): PaymentOperationRecord {
	return {
		id: 'saved',
		schemaVersion: PAYMENT_JOURNAL_SCHEMA_VERSION,
		status: signed ? 'event-signed' : 'token-verified',
		intent: {
			kind,
			sourceEventIds: kind === 'pledge' ? [] : [pledge.id],
			mintUrl: pledge.mintUrl,
			amount: pledge.amount,
			requiresWalletHandoff: false,
			targetPaymentPubkey: pledge.paymentPubkey!,
			bountyAddress: ADDRESS
		},
		createdAt: 1,
		updatedAt: 1,
		recovery: { token: 'cashuAsaved' },
		...(signed
			? {
					signedEvent: {
						...pledge.event,
						id: 'exact-signed-event',
						kind: kind === 'pledge' ? 7302 : 7304,
						tags: [['a', ADDRESS]]
					}
				}
			: {})
	};
}

let component: ReturnType<typeof mount> | undefined;

async function settle() {
	flushSync();
	await Promise.resolve();
	flushSync();
}

async function renderPledge(complete = true) {
	component = mount(PledgeForm, {
		target: document.body,
		props: {
			bountyAddress: ADDRESS,
			creatorPubkey: AUTHOR,
			mintUrl: pledge.mintUrl,
			financialDataComplete: complete,
			deadline: null,
			open: true
		}
	});
	await settle();
}

async function renderRelease(withAuthority = true) {
	component = mount(PayoutTrigger, {
		target: document.body,
		props: {
			bountyAddress: ADDRESS,
			winningSolution: withAuthority ? solution : undefined,
			pledges: withAuthority ? [pledge] : [],
			recoveryPledges: [pledge],
			payouts: [],
			financialDataComplete: withAuthority
		}
	});
	await settle();
}

function button(text: string): HTMLButtonElement {
	const found = [...document.querySelectorAll('button')].find(
		(node) => node.textContent?.trim() === text
	);
	expect(found, text).toBeDefined();
	return found!;
}

function forceClick(target: HTMLButtonElement) {
	// Exercise handler guards independently of disabled HTML controls.
	flushSync(() => {
		target.disabled = false;
		target.click();
	});
}

async function submitPledge() {
	flushSync(() =>
		document
			.querySelector('form')!
			.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
	);
	await settle();
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.env.PUBLIC_PAYMENT_WRITES_ENABLED = 'true';
	mocks.listPending.mockResolvedValue([]);
	mocks.decode.mockResolvedValue(null);
	mocks.publish.mockImplementation(async (record: PaymentOperationRecord) => ({
		...record,
		status: 'confirmed'
	}));
});

afterEach(async () => {
	if (component) await unmount(component);
	component = undefined;
	// Bits UI restores body styles on a delayed timer after dialog destruction.
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(document.body.style.overflow).not.toBe('hidden');
	expect(document.body.style.pointerEvents).not.toBe('none');
	document.body.replaceChildren();
});

function expectNoNewPayment() {
	expect(mocks.create).not.toHaveBeenCalled();
	expect(mocks.transition).not.toHaveBeenCalled();
	expect(mocks.verifyToken).not.toHaveBeenCalled();
	expect(mocks.verifySpent).not.toHaveBeenCalled();
	expect(mocks.sign).not.toHaveBeenCalled();
}

describe('manual payment UI claim-ownership fallback', () => {
	it('keeps release recovery reachable from a zero-authority bounty detail view', async () => {
		const record = saved('release', true);
		mocks.listPending.mockResolvedValue([record]);
		const detail: BountyDetail = {
			event: pledge.event,
			id: 'bounty',
			dTag: 'policy',
			pubkey: AUTHOR,
			title: 'Unverified funding',
			description: '',
			rewardAmount: 10,
			rewardCurrency: 'sat',
			tags: [],
			deadline: null,
			status: 'draft',
			totalPledged: 0,
			solutionCount: 0,
			createdAt: 1,
			mintUrl: pledge.mintUrl,
			submissionFee: 0,
			pledges: [pledge],
			solutions: [],
			votesBySolution: new Map(),
			payouts: [],
			creatorProfile: null
		};
		const projection: FinancialProjection = {
			policyVersion: 2,
			projectedAt: 1,
			bountyAddress: ADDRESS,
			validatedPledges: [],
			activePledges: [],
			pendingPledges: [],
			unavailablePledges: [pledge],
			invalidPledges: [],
			proofOwners: new Map(),
			globalProofSetComplete: false,
			financialDataComplete: false,
			validatedFunding: 0,
			votingPowerByPubkey: new Map(),
			solutions: [],
			consensus: { state: 'none', tallies: new Map() },
			authorizedRetractions: [],
			validPayouts: [],
			payoutValidations: [],
			releaseProgress: {
				requiredPledgeIds: new Set(),
				releasedPledgeIds: new Set(),
				releasedAmount: 0,
				totalAmount: 0,
				complete: false
			},
			cancelled: false,
			status: 'draft'
		};
		component = mount(BountyDetailView, { target: document.body, props: { detail, projection } });
		await vi.waitFor(() => {
			flushSync();
			expect(button('Retry exact signed event').disabled).toBe(false);
		});
		forceClick(button('Retry exact signed event'));
		await settle();
		expect(mocks.publish).toHaveBeenCalledOnce();
		expect(mocks.publish.mock.calls[0][0].signedEvent).toEqual(record.signedEvent);
		expectNoNewPayment();
	});

	it('blocks a new pledge in its submit handler with writes enabled and hides token preparation', async () => {
		await renderPledge();
		expect(document.body.textContent).toContain(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
		expect(document.getElementById('pledge-token')).toBeNull();
		expect(document.body.textContent).not.toContain('Create the token in Minibits first');
		expect(button('New pledges unavailable').disabled).toBe(true);
		await submitPledge();
		expect(mocks.toastError).toHaveBeenCalledWith(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
		expectNoNewPayment();
		expect(mocks.publish).not.toHaveBeenCalled();
	});

	it('does not sign or discard an existing unsigned pledge operation', async () => {
		const record = saved('pledge', false);
		mocks.listPending.mockResolvedValue([record]);
		await renderPledge();
		await submitPledge();
		expectNoNewPayment();
		expect(mocks.publish).not.toHaveBeenCalled();
		expect(record.recovery?.token).toBe('cashuAsaved');
	});

	it.each(['pledge', 'release'] as const)(
		'preserves exact signed %s retries without current financial authority',
		async (kind) => {
			const record = saved(kind, true);
			mocks.listPending.mockResolvedValue([record]);
			if (kind === 'pledge') {
				await renderPledge(false);
				expect(button('Retry exact signed pledge event').disabled).toBe(false);
				await submitPledge();
			} else {
				await renderRelease(false);
				expect(button('Retry exact signed event').disabled).toBe(false);
				forceClick(button('Retry exact signed event'));
				await settle();
			}
			expect(mocks.publish).toHaveBeenCalledOnce();
			expect(mocks.publish.mock.calls[0][0].signedEvent).toEqual(record.signedEvent);
			expectNoNewPayment();
		}
	);

	it.each(['pledge', 'release'] as const)(
		'still blocks signed %s retries when payment writes are disabled',
		async (kind) => {
			mocks.env.PUBLIC_PAYMENT_WRITES_ENABLED = 'false';
			mocks.listPending.mockResolvedValue([saved(kind, true)]);
			if (kind === 'pledge') {
				await renderPledge(false);
				expect(button('Payments disabled').disabled).toBe(true);
				await submitPledge();
			} else {
				await renderRelease(false);
				expect(button('Retry exact signed event').disabled).toBe(true);
				forceClick(button('Retry exact signed event'));
				await settle();
			}
			expect(mocks.publish).not.toHaveBeenCalled();
			expectNoNewPayment();
		}
	);

	it('blocks new release journal/handoff starts in the handler even with an apparent winner', async () => {
		await renderRelease();
		expect(document.body.textContent).toContain(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
		expect(document.querySelector('textarea')).toBeNull();
		expect(document.body.textContent).not.toContain('Copy exact source token');
		expect(button('New release unavailable').disabled).toBe(true);
		forceClick(button('New release unavailable'));
		await settle();
		expect(mocks.toastError).toHaveBeenCalledWith(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
		expectNoNewPayment();
	});

	it('blocks an unsigned saved release before verification, signing or further journal transitions', async () => {
		const record = saved('release', false);
		mocks.listPending.mockResolvedValue([record]);
		await renderRelease();
		expect(button('Unsigned release cannot continue').disabled).toBe(true);
		forceClick(button('Unsigned release cannot continue'));
		await settle();
		expect(mocks.toastError).toHaveBeenCalledWith(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
		expectNoNewPayment();
		expect(mocks.publish).not.toHaveBeenCalled();
		expect(record.recovery?.token).toBe('cashuAsaved');
	});

	it('offers pledge recovery instead of a new funding invitation', () => {
		const onPledge = vi.fn();
		component = mount(PledgeButton, {
			target: document.body,
			props: { bountyStatus: 'draft', onPledge }
		});
		flushSync();
		expect(document.body.textContent).toContain('Funding unavailable');
		expect(document.body.textContent).not.toContain('Fund this bounty');
		button('Pledge recovery').click();
		expect(onPledge).toHaveBeenCalledOnce();
	});

	it('does not render duplicate F2 release banner when there is no winner, operation, or payout', async () => {
		await renderRelease(false);
		expect(document.body.textContent).not.toContain(PROOF_CLAIM_UNAVAILABLE_MESSAGE);
	});

	it('leaves reclaim through the original wallet available under the existing payment gate', async () => {
		const record = {
			...saved('release', false),
			intent: { ...saved('release', false).intent, kind: 'reclaim' as const }
		};
		mocks.create.mockResolvedValue(record);
		mocks.transition.mockResolvedValue({ ...record, status: 'awaiting-wallet' });
		component = mount(RetractPledgeButton, {
			target: document.body,
			props: { bountyAddress: ADDRESS, pledge, hasSolutions: false, financialDataComplete: true }
		});
		await settle();
		const reclaim = document.querySelector<HTMLButtonElement>(
			'[aria-label="Reclaim and retract pledge"]'
		)!;
		expect(reclaim.disabled).toBe(false);
		reclaim.click();
		await settle();
		expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reclaim' }));
		expect(document.body.textContent).toContain('ORIGINAL pending Minibits send');
	});
});
