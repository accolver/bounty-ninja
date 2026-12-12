import { payoutBlueprint, retractionBlueprint } from '$lib/bounty/blueprints';
import { BOUNTY_KIND, PAYOUT_KIND, PLEDGE_KIND, RETRACTION_KIND } from '$lib/bounty/kinds';
import type { PaymentOperationStatus } from '$lib/cashu/payment-journal';
import { mockNip07Script } from './helpers/mock-nip07';
import { expect, MINT_FIXTURE_URL, MINT_URL, TEST_PUBKEYS, test } from './helpers/test';
import {
	address,
	AMOUNT,
	detailUrl,
	expectNoFinancialAuthority,
	login,
	PAYMENT_KEYS,
	publishBounty,
	publishPledge,
	publishSolution,
	publishVote,
	seedJournal
} from './helpers/bounty';

test.describe('Hermetic bounty lifecycle under claim policy 2', () => {
	test('creates a bounty through the browser with a valid signed relay event', async ({
		page,
		services
	}) => {
		await login(page, 'creator', '/bounty/new');
		await page.locator('#bounty-title').fill('Browser-created hermetic bounty');
		await page
			.locator('#bounty-description')
			.fill('Created entirely against the local relay fixture.');
		await page.locator('#bounty-reward').fill('100');
		await page.getByRole('button', { name: 'Advanced Settings' }).click();
		await page.locator('#bounty-mint').fill(MINT_URL);
		await page.getByRole('button', { name: 'Create Bounty' }).click();
		await expect(page).toHaveURL(/\/bounty\/naddr1/);
		await expect(
			page.getByRole('heading', { name: 'Browser-created hermetic bounty' })
		).toBeVisible();
		const bounties = await services.events(BOUNTY_KIND);
		expect(bounties).toHaveLength(1);
		expect(bounties[0].pubkey).toBe(TEST_PUBKEYS.creator);
		expect(bounties[0].sig).toMatch(/^[0-9a-f]{128}$/);
	});

	test('keeps an unfunded draft read-only for solution submission', async ({ page, services }) => {
		const dTag = 'solve-vote';
		await publishBounty(services, dTag);
		await publishPledge(services, dTag);
		await login(page, 'solver', detailUrl(dTag));
		await expect(page.getByLabel('Status: Draft')).toBeVisible();
		await expect(page.getByRole('button', { name: 'Submit a solution' })).toHaveCount(0);
		await expectNoFinancialAuthority(page);
		expect(await services.events(7301)).toHaveLength(0);
	});

	test('does not start a new financial handoff with payment writes enabled, including mobile recovery entry', async ({
		page,
		services
	}) => {
		// playwright.config.ts explicitly runs this origin with PUBLIC_PAYMENT_WRITES_ENABLED=true.
		await page.setViewportSize({ width: 375, height: 667 });
		const dTag = 'blocked-new-pledge';
		await publishBounty(services, dTag);
		await login(page, 'pledger', detailUrl(dTag));
		await expectNoFinancialAuthority(page);
		await page.getByRole('button', { name: 'Pledge recovery', exact: true }).click();
		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText('Funding is unavailable');
		await expect(dialog.getByRole('button', { name: 'New pledges unavailable' })).toBeDisabled();
		await expect(dialog.locator('#pledge-token, #pledge-payment-key, #pledge-amount')).toHaveCount(
			0
		);
		await expect(dialog.getByRole('button', { name: /^Pledge \d/ })).toHaveCount(0);
		const bounds = await dialog.boundingBox();
		expect(bounds).not.toBeNull();
		expect(bounds!.y).toBeGreaterThanOrEqual(0);
		expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(667);
		expect(await services.events(PLEDGE_KIND)).toHaveLength(0);
		expect(await services.events(PAYOUT_KIND)).toHaveLength(0);
		await expect(page.getByRole('heading', { name: 'Payment recovery required' })).toHaveCount(0);
	});

	for (const state of ['UNSPENT', 'SPENT'] as const) {
		test(`public ${state} proofs and approval votes grant no funding, voting, release or solver handoff`, async ({
			page,
			services
		}) => {
			const dTag = `unavailable-${state}`;
			await publishBounty(services, dTag);
			const source = await publishPledge(services, dTag);
			const solution = await publishSolution(services, dTag);
			await publishVote(services, dTag, solution);
			if (state === 'SPENT') await services.spend(source.token);
			const output = await services.token({ amount: AMOUNT, paymentPubkey: PAYMENT_KEYS.solver });
			await services.publish(
				'pledger',
				payoutBlueprint({
					bountyAddress: address(dTag),
					solutionId: solution.id,
					sourcePledgeId: source.event.id,
					solverPubkey: solution.pubkey,
					paymentPubkey: PAYMENT_KEYS.solver,
					amount: AMOUNT,
					cashuToken: output.token,
					mintUrl: MINT_URL
				})
			);
			await login(page, 'pledger', detailUrl(dTag));
			await expect(
				page.getByRole('status', { name: 'Pledge verification unavailable or stale' })
			).toBeVisible();
			await page
				.getByRole('region', { name: 'Solutions', exact: true })
				.getByRole('heading', { level: 3 })
				.getByRole('button')
				.first()
				.click();
			await expect(page.getByText('0% approval', { exact: true })).toBeVisible();
			await expectNoFinancialAuthority(page);
			// Reload as the named solver: a signed payout assertion is not an award.
			await page.reload();
			await page.evaluate(mockNip07Script('solver'));
			await page.getByRole('button', { name: 'Login', exact: true }).first().click();
			await page.getByRole('button', { name: /Browser Extension/ }).click();
			await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
			await expectNoFinancialAuthority(page);
			await expect(page.getByText(/You have been awarded/)).toHaveCount(0);
		});
	}

	test('copied claims across identities and bounties never acquire authority by arrival order', async ({
		page,
		services
	}) => {
		await publishBounty(services, 'original');
		await publishBounty(services, 'copy');
		const source = await publishPledge(services, 'original');
		await publishPledge(services, 'copy', 'pledger2', {
			token: source.token,
			paymentPubkey: PAYMENT_KEYS.pledger
		});
		await publishPledge(services, 'original', 'pledger2', {
			token: source.token,
			paymentPubkey: PAYMENT_KEYS.pledger
		});
		await login(page, 'pledger', detailUrl('original'));
		await expect(page.getByRole('list', { name: 'Pledge list' }).getByRole('listitem')).toHaveCount(
			2
		);
		await expectNoFinancialAuthority(page);
		await page.goto(detailUrl('copy'));
		await expect(page.getByRole('list', { name: 'Pledge list' }).getByRole('listitem')).toHaveCount(
			1
		);
		await expectNoFinancialAuthority(page);
	});

	test('ignores an unauthorized bounty retraction while keeping unverified claims visible', async ({
		page,
		services
	}) => {
		const dTag = 'unauthorized-events';
		await publishBounty(services, dTag);
		await publishPledge(services, dTag);
		await services.publish(
			'attacker',
			retractionBlueprint({
				taskAddress: address(dTag),
				type: 'bounty',
				creatorPubkey: TEST_PUBKEYS.creator,
				reason: 'unauthorized cancellation'
			})
		);
		await login(page, 'pledger', detailUrl(dTag));
		await expect(page.getByRole('heading', { name: `Hermetic bounty ${dTag}` })).toBeVisible();
		await expect(page.getByRole('heading', { name: 'Retraction History' })).toHaveCount(0);
		await expect(
			page.getByRole('status', { name: 'Pledge verification unavailable or stale' })
		).toBeVisible();
		await expectNoFinancialAuthority(page);
	});

	test('reclaims the source in Minibits before publishing a pledge retraction', async ({
		page,
		services
	}) => {
		const dTag = 'reclaim-retract';
		await publishBounty(services, dTag);
		const source = await publishPledge(services, dTag);
		await services.spend(source.token);
		await login(page, 'pledger', detailUrl(dTag));
		await page.getByRole('button', { name: 'Reclaim and retract pledge' }).click();
		await page.getByRole('button', { name: 'Verify spent and retract' }).click();
		await expect.poll(async () => (await services.events(RETRACTION_KIND)).length).toBe(1);
		const [retraction] = await services.events(RETRACTION_KIND);
		expect(retraction.pubkey).toBe(TEST_PUBKEYS.pledger);
		expect(retraction.tags).toContainEqual(['e', source.event.id]);
		await expectNoFinancialAuthority(page);
	});
});

test.describe('Existing payment recovery under claim policy 2', () => {
	test('retains an unsigned saved pledge but cannot resume it into a new publication', async ({
		page,
		services
	}) => {
		const dTag = 'unsigned-pledge-recovery';
		await publishBounty(services, dTag);
		const fixture = await services.token({ amount: AMOUNT, paymentPubkey: PAYMENT_KEYS.pledger });
		await page.goto('/');
		await seedJournal(page, [
			{
				id: 'existing-unsigned-pledge',
				schemaVersion: 2,
				status: 'token-verified',
				intent: {
					kind: 'pledge',
					bountyAddress: address(dTag),
					sourceEventIds: [],
					mintUrl: MINT_URL,
					amount: AMOUNT,
					targetPaymentPubkey: PAYMENT_KEYS.pledger,
					requiresWalletHandoff: false
				},
				recovery: { token: fixture.token },
				createdAt: 1,
				updatedAt: 1
			}
		]);
		const financialRequests: string[] = [];
		page.on('request', (request) => {
			if (request.url().startsWith(MINT_URL) || request.url().endsWith('/fixtures/sign'))
				financialRequests.push(request.url());
		});
		await login(page, 'pledger', detailUrl(dTag));
		await expect(page.getByText('Status: token-verified')).toBeVisible();
		await page.getByRole('button', { name: 'Pledge recovery', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Pledge recovery' });
		await expect(dialog.getByRole('button', { name: 'New pledges unavailable' })).toBeDisabled();
		await expect(
			dialog.getByRole('button', { name: /Resume saved pledge|Retry exact signed pledge event/ })
		).toHaveCount(0);
		await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
		await page.reload();
		await expect(page.getByText('Status: token-verified')).toBeVisible();
		await expect(page.getByRole('button', { name: 'Export recovery file' })).toBeVisible();
		expect(await services.events(PLEDGE_KIND)).toHaveLength(0);
		expect(financialRequests).toEqual([]);
	});

	test('reloads after relay rejection and retries only the existing signed payout without another mint spend or signature', async ({
		page,
		services,
		context
	}) => {
		const dTag = 'relay-recovery';
		await publishBounty(services, dTag);
		const source = await publishPledge(services, dTag);
		const solution = await publishSolution(services, dTag);
		const replacement = await services.token({
			amount: AMOUNT,
			paymentPubkey: PAYMENT_KEYS.solver
		});
		const signedEvent = await services.sign(
			'pledger',
			payoutBlueprint({
				bountyAddress: address(dTag),
				solutionId: solution.id,
				sourcePledgeId: source.event.id,
				solverPubkey: solution.pubkey,
				paymentPubkey: PAYMENT_KEYS.solver,
				amount: AMOUNT,
				cashuToken: replacement.token,
				mintUrl: MINT_URL
			})
		);
		await page.goto('/');
		await seedJournal(page, [
			{
				id: 'existing-signed-payout',
				schemaVersion: 2,
				status: 'recovery-required',
				intent: {
					kind: 'release',
					bountyAddress: address(dTag),
					sourceEventIds: [source.event.id],
					mintUrl: MINT_URL,
					amount: AMOUNT,
					requiresWalletHandoff: false
				},
				signedEvent,
				recovery: { token: replacement.token },
				createdAt: 1,
				updatedAt: 1
			}
		]);
		await login(page, 'pledger', detailUrl(dTag));
		const mintWriteRequests: string[] = [];
		const signingRequests: string[] = [];
		page.on('request', (request) => {
			if (
				request.url().startsWith(MINT_URL) &&
				/\/v1\/(swap|mint|melt)(\/|$)/.test(new URL(request.url()).pathname)
			)
				mintWriteRequests.push(request.url());
			if (request.url().endsWith('/fixtures/sign')) signingRequests.push(request.url());
		});
		await services.rejectRelay(true);
		await page
			.getByRole('region', { name: 'Payment recovery required' })
			.getByRole('button', { name: 'Retry exact signed event', exact: true })
			.click();
		await expect(
			page
				.getByLabel('Notifications')
				.getByRole('alert')
				.filter({ hasText: 'No relay accepted the event' })
		).toBeVisible();
		expect(await services.events(PAYOUT_KIND)).toHaveLength(0);
		await login(page, 'pledger', detailUrl(dTag));
		await expect(page.getByText('Status: recovery-required')).toBeVisible();
		await services.rejectRelay(false);
		await page
			.getByRole('region', { name: 'Payment recovery required' })
			.getByRole('button', { name: 'Retry exact signed event', exact: true })
			.click();
		await expect.poll(async () => (await services.events(PAYOUT_KIND)).length).toBe(1);
		expect((await services.events(PAYOUT_KIND))[0]).toEqual(signedEvent);
		await expect(page.getByText('Status: recovery-required')).toHaveCount(0);
		await expectNoFinancialAuthority(page);
		expect(mintWriteRequests).toEqual([]);
		expect(signingRequests).toEqual([]);
		const stats = await context.request
			.get(`${MINT_FIXTURE_URL}/fixtures/stats`)
			.then((response) => response.json());
		expect(stats.swapCalls).toBe(0);
	});

	test('preserves every nonterminal journal stage and recovery export across reload without unsigned publication', async ({
		page,
		services
	}) => {
		await page.goto('/');
		const statuses: PaymentOperationStatus[] = [
			'prepared',
			'awaiting-wallet',
			'token-verified',
			'source-spent',
			'spending',
			'outputs-created',
			'event-signed',
			'published',
			'recovery-required'
		];
		await seedJournal(
			page,
			statuses.map((status) => ({
				id: `reload-${status}`,
				schemaVersion: 2,
				status,
				intent: {
					kind: 'release',
					sourceEventIds: ['a'.repeat(64)],
					mintUrl: MINT_URL,
					amount: 1,
					requiresWalletHandoff: false
				},
				recovery: { token: 'cashuB-local-fixture-only' },
				createdAt: 1,
				updatedAt: 1
			}))
		);
		await page.reload();
		await expect(page.getByRole('heading', { name: 'Payment recovery required' })).toBeVisible();
		for (const status of statuses)
			await expect(page.getByText(`Status: ${status}`, { exact: true })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Retry exact signed event' })).toHaveCount(0);
		const downloadPromise = page.waitForEvent('download');
		await page.getByRole('button', { name: 'Export recovery file' }).first().click();
		const download = await downloadPromise;
		expect(download.suggestedFilename()).toMatch(/^bounty-ninja-payment-recovery-reload-.+\.json$/);
		const stream = await download.createReadStream();
		if (!stream) throw new Error('Recovery export stream unavailable');
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(Buffer.from(chunk));
		const exported = JSON.parse(Buffer.concat(chunks).toString());
		expect(exported.recovery.token).toBe('cashuB-local-fixture-only');
		expect(statuses).toContain(exported.status);
		expect(await services.events(PLEDGE_KIND)).toHaveLength(0);
		expect(await services.events(PAYOUT_KIND)).toHaveLength(0);
	});
});
