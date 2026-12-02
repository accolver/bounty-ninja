import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/public', () => ({ env: { PUBLIC_PAYMENT_WRITES_ENABLED: 'false' } }));
vi.mock('$lib/nostr/account.svelte', () => ({
	accountState: { pubkey: 'a'.repeat(64), isAuthenticated: true }
}));
vi.mock('$lib/nostr/signer.svelte', () => ({
	publishEvent: vi.fn(async () => ({ broadcast: { success: true } }))
}));
vi.mock('$lib/nostr/rate-limiter', () => ({
	rateLimiter: { canPublish: () => ({ allowed: true }), recordPublish: vi.fn() }
}));
vi.mock('$lib/stores/connectivity.svelte', () => ({ connectivity: { online: true } }));
vi.mock('$lib/stores/toast.svelte', () => ({
	toastStore: { success: vi.fn(), error: vi.fn() }
}));

import SolutionForm from '$lib/components/solution/SolutionForm.svelte';
import { publishEvent } from '$lib/nostr/signer.svelte';

// secp256k1 generator point x-coordinate: a public constant, not a secret.
const GENERATOR_X = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const TEST_PAYMENT_PUBKEY = `02${GENERATOR_X}`;

let component: ReturnType<typeof mount> | undefined;

function input(id: string, value: string) {
	const field = document.getElementById(id) as HTMLInputElement;
	expect(field).not.toBeNull();
	flushSync(() => {
		field.value = value;
		field.dispatchEvent(new Event('input', { bubbles: true }));
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	component = mount(SolutionForm, {
		target: document.body,
		props: {
			bountyAddress: `37300:${'a'.repeat(64)}:test`,
			creatorPubkey: 'a'.repeat(64),
			bountyStatus: 'open',
			open: true
		}
	});
	flushSync();
	input('solution-description', 'A working solution');
	input('solution-payment-key', TEST_PAYMENT_PUBKEY);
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

function submit() {
	flushSync(() =>
		document
			.querySelector('form')!
			.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
	);
}

describe('SolutionForm URL policy before signing', () => {
	it.each([
		'http://example.com/demo',
		'https://user:password@example.com/demo',
		'https://user@example.com/demo',
		'javascript:alert(1)',
		'//example.com/demo',
		'/relative',
		`https://example.com/${'a'.repeat(2048)}`
	])('blocks unsafe deliverable %s before publication', (url) => {
		input('solution-url', url);
		expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
		expect(document.getElementById('solution-url')?.getAttribute('aria-invalid')).toBe('true');
		expect(document.getElementById('solution-url-error')?.textContent).toContain(
			'absolute HTTPS URL'
		);
		// Dispatch directly to exercise the guard even without native form validation.
		submit();
		expect(publishEvent).not.toHaveBeenCalled();
	});

	it.each([
		['  https://EXAMPLE.com/demo  ', 'https://example.com/demo'],
		['', undefined]
	])('publishes a fee-free solution with payment writes disabled (%s)', (url, expected) => {
		input('solution-url', url!);
		expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
			false
		);
		submit();
		expect(publishEvent).toHaveBeenCalledOnce();
		const template = vi.mocked(publishEvent).mock.calls[0][0];
		expect(template.tags.find((tag) => tag[0] === 'r')?.[1]).toBe(expected);
	});
});
