// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
const settings = vi.hoisted(() => ({ mint: 'https://mint.example' }));
vi.mock('$lib/utils/env', () => ({ getDefaultMint: () => settings.mint }));
import {
	assertMintAccess,
	createMintAccess,
	MINT_ACCESS_TTL_MS,
	MintAccessDeniedError,
	normalizeMintAccessUrl,
	revokeMintAccess,
	type MintAccess
} from '$lib/cashu/mint-access';

afterEach(() => {
	vi.useRealTimers();
	settings.mint = 'https://mint.example';
});

describe('scoped mint contact policy', () => {
	it('allows only the configured public mint implicitly, normalizing path and port', () => {
		expect(assertMintAccess('https://MINT.example:443///')).toBe(settings.mint);
		expect(() => assertMintAccess('https://other.example')).toThrow(MintAccessDeniedError);
		expect(() => assertMintAccess('https://mint.example/path')).toThrow(MintAccessDeniedError);
		expect(normalizeMintAccessUrl('https://8.8.8.8')).toBe('https://8.8.8.8');
		expect(normalizeMintAccessUrl('https://[2606:4700::1111]')).toBe('https://[2606:4700::1111]');
		expect(normalizeMintAccessUrl('https://[2001:4860:4860::8888]')).toBe(
			'https://[2001:4860:4860::8888]'
		);
	});

	it('requires explicit true and a live, authentic, exact-mint capability', () => {
		vi.useFakeTimers();
		const mint = 'https://other.example/path';
		expect(() => createMintAccess({ expectedMint: mint, allowMintContact: false })).toThrow();
		const access = createMintAccess({ expectedMint: mint, allowMintContact: true });
		expect(assertMintAccess(`${mint}/`, access)).toBe(mint);
		expect(() => assertMintAccess(`${mint}/other`, access)).toThrow();
		expect(() => assertMintAccess(mint, {} as MintAccess)).toThrow();
		expect(() => assertMintAccess(mint, { ...access })).toThrow();
		expect(() => assertMintAccess(mint)).toThrow();
		vi.advanceTimersByTime(MINT_ACCESS_TTL_MS);
		expect(() => assertMintAccess(mint, access)).toThrow();
	});

	it('supports revocation and does not fall back to implicit access for an invalid capability', () => {
		const access = createMintAccess({ expectedMint: settings.mint, allowMintContact: true });
		revokeMintAccess(access);
		expect(() => assertMintAccess(settings.mint, access)).toThrow();
	});

	it.each([
		'http://mint.example',
		'https://user:pass@mint.example',
		'https://@mint.example',
		'https://mint.example?secret',
		'https://mint.example?',
		'https://mint.example#fragment',
		'https://mint.example#',
		'https://localhost',
		'https://localhost.',
		'https://foo.local',
		'https://foo.internal',
		'https://printer',
		'https://127.0.0.1',
		'https://127.1',
		'https://2130706433',
		'https://0x7f000001',
		'https://10.1.2.3',
		'https://172.31.1.2',
		'https://192.168.1.1',
		'https://169.254.169.254',
		'https://100.64.0.1',
		'https://0.0.0.0',
		'https://224.0.0.1',
		'https://[::1]',
		'https://[fc00::1]',
		'https://[fe80::1]',
		'https://[::ffff:127.0.0.1]',
		'https://[::ffff:0:127.0.0.1]',
		'https://[::ffff:8.8.8.8]',
		'https://[::1:0:0:1]',
		'https://[64:ff9b::a00:1]',
		'https://[2002:a00:1::]',
		'https://[2001::1]',
		'https://[2001:1ff::1]',
		'https://[2001:db8::1]',
		'https://mint.example\u0000',
		'https://mint.example\n',
		'not a URL'
	])('rejects %s even configured or explicitly consented', (mint) => {
		settings.mint = mint;
		expect(() => normalizeMintAccessUrl(mint)).toThrow(MintAccessDeniedError);
		expect(() => assertMintAccess(mint)).toThrow(MintAccessDeniedError);
		expect(() => createMintAccess({ expectedMint: mint, allowMintContact: true })).toThrow();
	});
});
