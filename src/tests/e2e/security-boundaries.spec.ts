import { expect, SECONDARY_RELAY_URL, test } from './helpers/test';
import {
	detailUrl,
	expectNoFinancialAuthority,
	login,
	publishBounty,
	publishPledge,
	publishSolution,
	publishVote
} from './helpers/bounty';

const maliciousMarkdown = `
## Safe markdown heading
**Safe emphasis** and [safe HTTPS link](https://example.test/deliverable).

<script>window.__securityExecuted = true</script>
<img src="https://example.test/broken-image" onerror="window.__securityExecuted = true" alt="broken attack image">
<svg onload="window.__securityExecuted = true"><a href="javascript:window.__securityExecuted=true">svg attack</a></svg>
<iframe srcdoc="<script>parent.__securityExecuted = true</script>"></iframe>
<a href="jav&#x61;script:window.__securityExecuted=true">entity attack</a>
<a href="data:text/html,<script>window.__securityExecuted=true</script>">data attack</a>
<img src="data:image/svg+xml,<svg onload='window.__securityExecuted=true'/>" alt="data attack image">
<a href="https://user:password@example.test/private">credential attack</a>
<form action="https://example.test/steal"><input autofocus onfocus="window.__securityExecuted=true"></form>
<div class="fixed inset-0 z-50 bg-background" id="spoof-overlay">overlay attempt</div>
`;

test.describe('Public event security boundaries', () => {
	test('sanitizes malicious bounty and solution Markdown while preserving safe formatting and link protections', async ({
		page,
		services
	}) => {
		await page.addInitScript(() => {
			Object.assign(window, { __securityExecuted: false });
		});
		const dialogs: string[] = [];
		page.on('dialog', async (dialog) => {
			dialogs.push(dialog.type());
			await dialog.dismiss();
		});
		const dTag = 'malicious-markdown';
		await publishBounty(services, dTag, { description: maliciousMarkdown });
		await publishSolution(services, dTag, { description: maliciousMarkdown });
		await page.goto(detailUrl(dTag));
		await expect(page.getByRole('heading', { name: `Hermetic bounty ${dTag}` })).toBeVisible();
		await page
			.getByRole('region', { name: 'Solutions', exact: true })
			.getByRole('heading', { level: 3 })
			.getByRole('button')
			.first()
			.click();
		for (const region of [
			page.getByRole('region', { name: 'Bounty description' }).getByLabel('Markdown content'),
			page.getByRole('region', { name: 'Solutions', exact: true }).getByLabel('Markdown content')
		]) {
			await expect(region.getByRole('heading', { name: 'Safe markdown heading' })).toBeVisible();
			await expect(region.locator('strong')).toHaveText('Safe emphasis');
			const safeLink = region.getByRole('link', { name: 'safe HTTPS link' });
			await expect(safeLink).toHaveAttribute('href', 'https://example.test/deliverable');
			await expect(safeLink).toHaveAttribute('target', '_blank');
			await expect(safeLink).toHaveAttribute('rel', 'noopener noreferrer');
			await expect(
				region.locator(
					'script, iframe, svg, form, input, [onerror], [onload], [onfocus], [onclick]'
				)
			).toHaveCount(0);
			await expect(
				region.locator(
					'a[href^="javascript:"], a[href^="data:"], a[href*="password@"], img[src^="data:"]'
				)
			).toHaveCount(0);
			await expect(region.locator('[class*="fixed"], #spoof-overlay')).toHaveCount(0);
			await expect(region.getByAltText('broken attack image')).toHaveAttribute(
				'referrerpolicy',
				'no-referrer'
			);
			// Trigger any surviving image handlers, independently of network timing.
			await region.getByAltText('broken attack image').dispatchEvent('error');
			await region.getByText('entity attack', { exact: true }).click();
		}
		expect(await page.evaluate(() => Reflect.get(window, '__securityExecuted'))).toBe(false);
		expect(dialogs).toEqual([]);
		await expect(page).toHaveURL(new RegExp(`/bounty/`));
	});

	test('rejects unsafe deliverable events and retains safe HTTPS deliverables', async ({
		page,
		services
	}) => {
		await page.addInitScript(() => {
			Object.assign(window, { __securityExecuted: false });
		});
		const unsafe = [
			'javascript:window.__securityExecuted=true',
			'data:text/html,<script>opener.__securityExecuted=true</script>',
			'//example.test/relative',
			'http://example.test/insecure',
			'https://user:password@example.test/secret',
			'java\tscript:window.__securityExecuted=true'
		];
		const dTag = 'malicious-deliverables';
		await publishBounty(services, dTag);
		const receivedIds = new Set<string>();
		page.on('websocket', (socket) =>
			socket.on('framereceived', ({ payload }) => {
				const frame = JSON.parse(String(payload));
				if (frame[0] === 'EVENT') receivedIds.add(frame[2].id);
			})
		);
		const maliciousIds: string[] = [];
		for (const [index, deliverableUrl] of unsafe.entries()) {
			const event = await publishSolution(services, dTag, {
				description: `Unsafe deliverable ${index}`,
				deliverableUrl
			});
			maliciousIds.push(event.id);
		}
		await page.goto(detailUrl(dTag));
		await expect.poll(() => maliciousIds.every((id) => receivedIds.has(id))).toBe(true);
		await expect(page.getByRole('heading', { name: 'Solutions (0)', exact: true })).toBeVisible();
		await expect(
			page.getByRole('link', { name: 'Deliverable link (opens in new tab)' })
		).toHaveCount(0);
		// Deliver a valid event live after the malicious batch was rejected.
		await publishSolution(services, dTag, {
			description: 'Safe deliverable',
			deliverableUrl: 'https://example.test/result'
		});
		await page
			.getByRole('region', { name: 'Solutions', exact: true })
			.getByRole('heading', { level: 3 })
			.getByRole('button')
			.first()
			.click();
		const safe = page.getByRole('link', { name: 'Deliverable link (opens in new tab)' });
		await expect(safe).toHaveCount(1);
		await expect(safe).toHaveAttribute('href', 'https://example.test/result');
		await expect(safe).toHaveAttribute('target', '_blank');
		await expect(safe).toHaveAttribute('rel', 'noopener noreferrer');
		expect(await page.evaluate(() => Reflect.get(window, '__securityExecuted'))).toBe(false);
		expect(page.context().pages()).toHaveLength(1);
	});

	test('pledge rows never contact an unknown mint before consent, including after reload', async ({
		page,
		services
	}) => {
		const unknownMint = 'https://unknown-mint.example.test';
		const requests: string[] = [];
		page.on('request', (request) => {
			if (request.url().startsWith(unknownMint)) requests.push(request.url());
		});
		const dTag = 'unknown-mint';
		await publishBounty(services, dTag, { mintUrl: unknownMint });
		await publishPledge(services, dTag, 'pledger', { mintUrl: unknownMint });
		await publishPledge(services, dTag, 'pledger2', { mintUrl: unknownMint });
		await login(page, 'solver', detailUrl(dTag));
		for (let load = 0; load < 2; load++) {
			await expect(page.getByText(/This bounty uses an unknown mint/)).toBeVisible();
			await expect(page.getByRole('button', { name: 'Contact this mint' })).toBeVisible();
			await expect(
				page.getByRole('list', { name: 'Pledge list' }).getByRole('listitem')
			).toHaveCount(2);
			await expect(
				page.getByRole('status', { name: 'Pledge verification unavailable or stale' })
			).toHaveCount(2);
			await expectNoFinancialAuthority(page);
			expect(requests).toEqual([]);
			if (load === 0) await page.reload();
		}
	});

	test('one selected relay withholding wire EOSE keeps funding and reclaim read-only after timeout', async ({
		page,
		services
	}) => {
		test.setTimeout(45_000);
		let withheldEose = 0;
		await page.routeWebSocket(SECONDARY_RELAY_URL, (socket) => {
			const server = socket.connectToServer();
			server.onMessage((message) => {
				const frame = JSON.parse(String(message));
				if (frame[0] === 'EOSE') withheldEose++;
				else socket.send(message);
			});
		});
		const dTag = 'incomplete-wire-history';
		await publishBounty(services, dTag);
		await publishPledge(services, dTag);
		const solution = await publishSolution(services, dTag);
		await publishVote(services, dTag, solution);
		await login(page, 'pledger', detailUrl(dTag));
		await expect.poll(() => withheldEose).toBeGreaterThan(0);
		await expect(
			page.getByRole('status', { name: 'Financial data incomplete — pledge unverified' })
		).toBeVisible();
		await expect(page.getByRole('button', { name: 'Reclaim and retract pledge' })).toBeDisabled();
		// Exceed the loader's 8s safety spinner timeout and library synthetic EOSE window.
		await page.waitForTimeout(12_000);
		await expect(
			page.getByRole('status', { name: 'Financial data incomplete — pledge unverified' })
		).toBeVisible();
		await expect(page.getByRole('button', { name: 'Reclaim and retract pledge' })).toBeDisabled();
		await expectNoFinancialAuthority(page);
		await expect(page.getByRole('status', { name: 'Active pledge verified' })).toHaveCount(0);
	});
});
