import { flushSync, mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
	BountyDetail,
	FinancialProjection,
	Payout,
	Pledge,
	Retraction
} from '$lib/bounty/types';

vi.mock('$env/dynamic/public', () => ({ env: { PUBLIC_PAYMENT_WRITES_ENABLED: 'false' } }));
vi.mock('$lib/cashu/mint', () => ({ getWallet: vi.fn() }));
vi.mock('$lib/nostr/account.svelte', () => ({
	accountState: { pubkey: null, isAuthenticated: false }
}));
vi.mock('$lib/nostr/signer.svelte', () => ({
	publishEvent: vi.fn(),
	signEventTemplate: vi.fn()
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

import PledgeList from '$lib/components/pledge/PledgeList.svelte';
import BountyDetailView from '$lib/components/bounty/BountyDetailView.svelte';
import { getWallet } from '$lib/cashu/mint';
import { PROOF_CLAIM_UNAVAILABLE_MESSAGE } from '$lib/cashu/proof-claim-policy';

const AUTHOR = 'a'.repeat(64);
const ADDRESS = `37300:${AUTHOR}:rows`;

function pledge(id: string, mintUrl = 'https://unknown-mint.example'): Pledge {
	return {
		id,
		pubkey: AUTHOR,
		paymentPubkey: `02${AUTHOR}`,
		bountyAddress: ADDRESS,
		amount: 1,
		// Decodable, unlocked, no-DLEQ token: the retired validator contacted its mint.
		cashuToken: `cashuA${btoa(
			JSON.stringify({
				token: [
					{
						mint: mintUrl,
						proofs: [{ id: '009a1f293253e41e', amount: 1, secret: id, C: `02${AUTHOR}` }]
					}
				],
				unit: 'sat'
			})
		)}`,
		mintUrl,
		createdAt: 1,
		message: id,
		event: {
			id,
			pubkey: AUTHOR,
			created_at: 1,
			kind: 7302,
			tags: [],
			content: '',
			sig: 'b'.repeat(128)
		}
	};
}

function projection(overrides: Partial<FinancialProjection> = {}): FinancialProjection {
	return {
		policyVersion: 1,
		projectedAt: Math.floor(Date.now() / 1000),
		bountyAddress: ADDRESS,
		validatedPledges: [],
		activePledges: [],
		pendingPledges: [],
		unavailablePledges: [],
		invalidPledges: [],
		proofOwners: new Map(),
		globalProofSetComplete: true,
		financialDataComplete: true,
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
		status: 'open',
		...overrides
	};
}

let component: ReturnType<typeof mount> | undefined;

function render(pledges: Pledge[], initial?: FinancialProjection) {
	const current = new SvelteMap<string, FinancialProjection | undefined>([['projection', initial]]);
	component = mount(PledgeList, {
		target: document.body,
		props: {
			pledges,
			bountyAddress: ADDRESS,
			isReleasePhase: true,
			get projection() {
				return current.get('projection');
			}
		}
	});
	flushSync();
	return (next?: FinancialProjection) => flushSync(() => current.set('projection', next));
}

function badges(index: number) {
	return [
		...document
			.querySelectorAll('ul[aria-label="Pledge list"] > li')
			[index].querySelectorAll('[role="status"]')
	].map((node) => node.textContent?.trim());
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal('fetch', vi.fn());
});

afterEach(async () => {
	if (component) await unmount(component);
	component = undefined;
	// Nested Bits UI dialogs can schedule body-style restoration after unmount.
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(document.body.style.overflow).not.toBe('hidden');
	expect(document.body.style.pointerEvents).not.toBe('none');
	expect(getWallet).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

describe('actual pledge list — authoritative financial status', () => {
	it('receives projection status through the detail view and ignores raw lifecycle claims', () => {
		const item = pledge('invalid');
		const rawPayout: Payout = {
			...item,
			id: 'raw-payout',
			sourcePledgeId: item.id,
			solutionId: 'solution',
			solverPubkey: AUTHOR
		};
		const rawRetraction: Retraction = {
			event: item.event,
			id: 'raw-retraction',
			pubkey: AUTHOR,
			taskAddress: ADDRESS,
			type: 'pledge',
			pledgeEventId: item.id,
			reason: 'Untrusted claim',
			createdAt: 2,
			hasSolutions: false
		};
		const detail: BountyDetail = {
			event: item.event,
			id: 'bounty',
			dTag: 'rows',
			pubkey: AUTHOR,
			title: 'Rows',
			description: '',
			rewardAmount: 10,
			rewardCurrency: 'sat',
			tags: [],
			deadline: null,
			status: 'open',
			totalPledged: 0,
			solutionCount: 0,
			createdAt: 1,
			mintUrl: item.mintUrl,
			submissionFee: 0,
			pledges: [item],
			solutions: [],
			votesBySolution: new Map(),
			payouts: [rawPayout],
			creatorProfile: null
		};
		component = mount(BountyDetailView, {
			target: document.body,
			props: {
				detail,
				projection: projection({ invalidPledges: [item] }),
				retractions: [rawRetraction]
			}
		});
		flushSync();
		expect(badges(0)).toEqual(['Invalid']);
		expect(document.querySelector('[aria-label="Retraction history"]')).toBeNull();
		expect(document.querySelector('[aria-label="Funding claim policy"]')?.textContent).toContain(
			PROOF_CLAIM_UNAVAILABLE_MESSAGE
		);
		expect(document.body.textContent).toContain('does not mean the mint is offline');
	});

	it('does not contact unknown or private mints when viewing unverified rows with writes disabled', () => {
		render([pledge('unknown'), pledge('private', 'https://127.0.0.1')]);
		expect(badges(0)).toEqual(['Pending']);
		expect(badges(1)).toEqual(['Pending']);
	});

	it('does not invite new funding when the pledge list is empty', () => {
		render([]);
		expect(document.body.textContent).toContain('New funding is unavailable');
		expect(document.body.textContent).not.toContain('Be the first to fund');
	});

	it('only badges current trusted active pledges as verified, including under a newer policy', () => {
		const [valid, invalid, unavailable, pending, inactive, absent] = [
			'valid',
			'invalid',
			'unavailable',
			'pending',
			'inactive',
			'absent'
		].map((id) => pledge(id));
		render(
			[valid, invalid, unavailable, pending, inactive, absent],
			projection({
				policyVersion: 2,
				validatedPledges: [valid, inactive],
				activePledges: [valid],
				invalidPledges: [invalid],
				unavailablePledges: [unavailable],
				pendingPledges: [pending]
			})
		);
		expect(badges(0)).toEqual(['Pending Release', 'Verified']);
		expect(badges(1)).toEqual(['Invalid']);
		expect(badges(2)).toEqual(['Unavailable']);
		expect(badges(3)).toEqual(['Pending']);
		expect(badges(4)).toEqual(['Inactive']);
		expect(badges(5)).toEqual(['Pending']);
	});

	it.each(['financialDataComplete', 'globalProofSetComplete'] as const)(
		'withholds assurance when %s is false, even if membership still looks valid',
		(field) => {
			const item = pledge('incomplete');
			render(
				[item],
				projection({
					validatedPledges: [item],
					activePledges: [item],
					[field]: false
				})
			);
			expect(badges(0)).toEqual(['Incomplete data']);
		}
	);

	it('does not call incomplete global ownership evidence an invalid token', () => {
		const item = pledge('incomplete');
		render(
			[item],
			projection({
				invalidPledges: [item],
				financialDataComplete: false,
				globalProofSetComplete: false
			})
		);
		expect(badges(0)).toEqual(['Incomplete data']);
	});

	it('reacts to expiry, refresh, policy rejection and scope changes without retaining a badge cache', () => {
		const item = pledge('refresh');
		const valid = projection({ validatedPledges: [item], activePledges: [item] });
		const update = render([item], valid);
		expect(badges(0)).toContain('Verified');
		// The projector moves expired verification records to unavailablePledges.
		update(projection({ unavailablePledges: [item] }));
		expect(badges(0)).toEqual(['Unavailable']);
		update(valid);
		expect(badges(0)).toContain('Verified');
		update(projection({ policyVersion: 2, invalidPledges: [item] }));
		expect(badges(0)).toEqual(['Invalid']);
		update({ ...valid, bountyAddress: `${ADDRESS}-other` });
		expect(badges(0)).toEqual(['Pending']);
		update();
		expect(badges(0)).toEqual(['Pending']);
	});

	it('renders authorized release/retraction without a second verified or pending-release badge', () => {
		const released = pledge('released');
		const retracted = pledge('retracted');
		const payout: Payout = {
			...released,
			id: 'payout',
			sourcePledgeId: released.id,
			solutionId: 'solution',
			solverPubkey: AUTHOR
		};
		const retraction: Retraction = {
			event: retracted.event,
			id: 'retraction',
			pubkey: AUTHOR,
			taskAddress: ADDRESS,
			type: 'pledge',
			pledgeEventId: retracted.id,
			reason: '',
			createdAt: 2,
			hasSolutions: false
		};
		const initial = projection({
			validatedPledges: [released, retracted],
			activePledges: [released]
		});
		const update = render([released, retracted], initial);
		expect(badges(0)).toContain('Verified');
		expect(badges(1)).toEqual(['Inactive']);
		update({ ...initial, validPayouts: [payout], authorizedRetractions: [retraction] });
		expect(badges(0)).toEqual(['Released']);
		expect(badges(1)).toEqual(['Retracted']);
		update({
			...initial,
			financialDataComplete: false,
			validPayouts: [payout],
			authorizedRetractions: [retraction]
		});
		expect(badges(0)).toEqual(['Incomplete data']);
		expect(badges(1)).toEqual(['Incomplete data']);
	});
});
