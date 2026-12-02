import { nip19 } from 'nostr-tools';
import { bountyBlueprint } from '$lib/bounty/blueprints';
import { BOUNTY_KIND } from '$lib/bounty/kinds';
import { expect, MINT_URL, TEST_PUBKEYS, test } from './helpers/test';

test.describe('Service worker offline cache and payment persistence', () => {
	test('serves a cached deep link and preserves pending payment recovery across an offline reload', async ({
		page,
		context,
		services
	}) => {
		const dTag = 'offline-deep-link';
		const title = 'Verified offline deep link bounty';
		await services.publish(
			'creator',
			bountyBlueprint({
				dTag,
				title,
				description: 'This fixture must remain available without relay or document traffic.',
				rewardAmount: 50,
				mintUrl: MINT_URL,
				submissionFee: 0
			})
		);
		const url = `/bounty/${nip19.naddrEncode({
			identifier: dTag,
			pubkey: TEST_PUBKEYS.creator,
			kind: BOUNTY_KIND
		})}`;

		await page.goto(url);
		await expect(page.getByRole('heading', { name: title })).toBeVisible();
		await page.evaluate(async () => navigator.serviceWorker.ready);
		await expect
			.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
			.toBe(true);
		const cachedShell = await page.evaluate(async () => (await caches.match('/'))?.text());
		expect(cachedShell).toContain('"/_app/');
		await page.evaluate(async () => {
			const request = indexedDB.open('bounty.ninja:payment-journal', 2);
			const database = await new Promise<IDBDatabase>((resolve, reject) => {
				request.onupgradeneeded = () => {
					if (!request.result.objectStoreNames.contains('operations')) {
						request.result.createObjectStore('operations', { keyPath: 'id' });
					}
				};
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			});
			const transaction = database.transaction('operations', 'readwrite');
			transaction.objectStore('operations').put({
				id: 'pending-across-offline-reload',
				schemaVersion: 2,
				status: 'recovery-required',
				intent: {
					kind: 'release',
					sourceEventIds: ['a'.repeat(64)],
					mintUrl: 'http://localhost:3338',
					amount: 21,
					requiresWalletHandoff: false
				},
				createdAt: 1,
				updatedAt: 1,
				recovery: { token: 'cashuB-local-fixture-only' }
			});
			await new Promise<void>((resolve, reject) => {
				transaction.oncomplete = () => resolve();
				transaction.onerror = () => reject(transaction.error);
			});
			database.close();
		});

		await context.setOffline(true);
		await page.goto(`${url}?offline=1`);
		const offlineHeading = page.getByRole('heading', { name: title });
		try {
			await expect(offlineHeading).toBeVisible({ timeout: 3000 });
		} catch {
			const diag = await page.evaluate(async () => {
				const out: Record<string, unknown> = { body: document.body.innerText.slice(0, 600) };
				try {
					const db = await new Promise<IDBDatabase>((resolve, reject) => {
						const request = indexedDB.open('nostr-idb');
						request.onsuccess = () => resolve(request.result);
						request.onerror = () => reject(request.error);
					});
					out.eventCount = await new Promise((resolve) => {
						const count = db.transaction('events', 'readonly').objectStore('events').count();
						count.onsuccess = () => resolve(count.result);
					});
					out.keys = await new Promise((resolve) => {
						const keys = db.transaction('events', 'readonly').objectStore('events').getAllKeys();
						keys.onsuccess = () => resolve(keys.result);
					});
					db.close();
				} catch (error) {
					out.dbError = String(error);
				}
				out.controller = navigator.serviceWorker.controller !== null;
				try {
					out.caches = await caches.keys();
				} catch {}
				return out;
			});
			throw new Error(`OFFLINE_DIAG ${JSON.stringify(diag)}`);
		}
		await expect(
			page.getByText('Showing verified cached bounty data while relays reconnect.')
		).toBeVisible();
		await expect(page.getByText('Status: recovery-required')).toBeVisible();
		const pendingId = await page.evaluate(async () => {
			const request = indexedDB.open('bounty.ninja:payment-journal', 2);
			const database = await new Promise<IDBDatabase>((resolve, reject) => {
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			});
			const transaction = database.transaction('operations', 'readonly');
			const get = transaction.objectStore('operations').get('pending-across-offline-reload');
			const record = await new Promise<{ id?: string } | undefined>((resolve, reject) => {
				get.onsuccess = () => resolve(get.result);
				get.onerror = () => reject(get.error);
			});
			database.close();
			return record?.id;
		});
		expect(pendingId).toBe('pending-across-offline-reload');
	});
});
