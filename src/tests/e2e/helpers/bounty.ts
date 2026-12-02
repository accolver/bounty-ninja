import { nip19, type NostrEvent } from 'nostr-tools';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import type { Page } from '@playwright/test';
import {
	bountyBlueprint,
	pledgeBlueprint,
	solutionBlueprint,
	voteBlueprint
} from '$lib/bounty/blueprints';
import { BOUNTY_KIND } from '$lib/bounty/kinds';
import type { PaymentOperationRecord } from '$lib/cashu/payment-journal';
import { authenticateAs, expect, MINT_URL, TEST_PUBKEYS, type E2EServices } from './test';
import type { TestRole } from './mock-nip07';

export const AMOUNT = 21;
function paymentKey(secret: number): string {
	const privateKey = new Uint8Array(32);
	privateKey[31] = secret;
	return Array.from(secp256k1.getPublicKey(privateKey, true), (byte) =>
		byte.toString(16).padStart(2, '0')
	).join('');
}
export const PAYMENT_KEYS = {
	pledger: paymentKey(11),
	pledger2: paymentKey(12),
	solver: paymentKey(13),
	wrong: paymentKey(14)
};
export const address = (dTag: string) => `${BOUNTY_KIND}:${TEST_PUBKEYS.creator}:${dTag}`;
export const detailUrl = (dTag: string) =>
	`/bounty/${nip19.naddrEncode({ identifier: dTag, pubkey: TEST_PUBKEYS.creator, kind: BOUNTY_KIND })}`;

export async function login(page: Page, role: TestRole, route = '/'): Promise<void> {
	await authenticateAs(page, role);
	await page.goto(route);
	await page.getByRole('button', { name: 'Login', exact: true }).first().click();
	await page.getByRole('button', { name: /Browser Extension/ }).click();
	await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
	await expect(page.getByRole('button', { name: /2 of 2 relays connected/i })).toBeVisible({
		timeout: 15_000
	});
}

export async function publishBounty(
	services: E2EServices,
	dTag: string,
	overrides: Partial<{ description: string; mintUrl: string }> = {}
) {
	return services.publish(
		'creator',
		bountyBlueprint({
			dTag,
			title: `Hermetic bounty ${dTag}`,
			description: 'A deterministic local-only browser lifecycle fixture.',
			rewardAmount: 100,
			mintUrl: MINT_URL,
			submissionFee: 0,
			...overrides
		})
	);
}

export async function publishPledge(
	services: E2EServices,
	dTag: string,
	role: 'pledger' | 'pledger2' = 'pledger',
	overrides: Partial<{
		token: string;
		mintUrl: string;
		paymentPubkey: string;
		message: string;
	}> = {}
) {
	const paymentPubkey = overrides.paymentPubkey ?? PAYMENT_KEYS[role];
	const mintUrl = overrides.mintUrl ?? MINT_URL;
	const token =
		overrides.token ?? (await services.token({ amount: AMOUNT, paymentPubkey, mintUrl })).token;
	const event = await services.publish(
		role,
		pledgeBlueprint({
			bountyAddress: address(dTag),
			creatorPubkey: TEST_PUBKEYS.creator,
			paymentPubkey,
			amount: AMOUNT,
			cashuToken: token,
			mintUrl,
			message: overrides.message
		})
	);
	return { event, token };
}

export async function publishSolution(
	services: E2EServices,
	dTag: string,
	overrides: Partial<{ description: string; deliverableUrl: string }> = {}
) {
	return services.publish(
		'solver',
		solutionBlueprint({
			bountyAddress: address(dTag),
			creatorPubkey: TEST_PUBKEYS.creator,
			paymentPubkey: PAYMENT_KEYS.solver,
			description: 'solver deterministic solution',
			...overrides
		})
	);
}

export async function publishVote(services: E2EServices, dTag: string, solution: NostrEvent) {
	return services.publish(
		'pledger',
		voteBlueprint({
			bountyAddress: address(dTag),
			solutionId: solution.id,
			solutionAuthor: solution.pubkey,
			choice: 'approve'
		})
	);
}

/** Seed a pre-existing operation, rather than starting a new payment under policy 2. */
export async function seedJournal(page: Page, records: PaymentOperationRecord[]): Promise<void> {
	await page.evaluate(async (operations) => {
		const request = indexedDB.open('bounty.ninja:payment-journal', 2);
		const database = await new Promise<IDBDatabase>((resolve, reject) => {
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains('operations'))
					request.result.createObjectStore('operations', { keyPath: 'id' });
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const transaction = database.transaction('operations', 'readwrite');
		for (const operation of operations) transaction.objectStore('operations').put(operation);
		await new Promise<void>((resolve, reject) => {
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error);
		});
		database.close();
	}, records);
}

export async function expectNoFinancialAuthority(page: Page): Promise<void> {
	await expect(page.getByRole('region', { name: 'Funding claim policy' })).toBeVisible();
	const funded = page.getByText('Funded', { exact: true }).locator('..').locator('..');
	await expect(funded.getByRole('button', { name: '0 sats', exact: true })).toBeVisible();
	await expect(
		page.getByRole('button', {
			name: /^(Fund this bounty|Release \d+ sats|Approve solution|Copy Cashu token to clipboard)$/
		})
	).toHaveCount(0);
	await expect(page.getByLabel('Winning solution')).toHaveCount(0);
	await expect(page.getByText(/^(Consensus Reached|Releasing Funds|Completed)$/)).toHaveCount(0);
}
