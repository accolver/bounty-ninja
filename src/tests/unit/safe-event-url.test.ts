import { describe, expect, it } from 'vitest';
import { safeEventUrl } from '$lib/utils/safe-event-url';

describe('safeEventUrl', () => {
	it('normalizes HTTPS links', () => {
		expect(safeEventUrl('  HTTPS://Example.COM/path  ', 'external-link')).toBe(
			'https://example.com/path'
		);
	});

	it.each([
		'javascript:alert(1)',
		'JaVaScRiPt:alert(1)',
		'java\nscript:alert(1)',
		'data:text/html,<script>alert(1)</script>',
		'data:image/svg+xml,<svg onload=alert(1)>',
		'blob:https://example.com/id',
		'file:///etc/passwd',
		'vbscript:msgbox(1)',
		'http://example.com',
		'//example.com/path',
		'/relative',
		'https://user:pass@example.com',
		'https://localhost/path',
		'https://localhost./path',
		'https://foo.localhost./path',
		'https://printer.local./path',
		'https://127.0.0.1/path',
		'https://[::1]/path',
		'https://[::ffff:127.0.0.1]/path',
		'https://[::ffff:0:127.0.0.1]/path',
		'https://192.168.1.1/path',
		'https://169.254.169.254/latest/meta-data',
		'https://10.0.0.1/path',
		'https://100.64.0.1/path'
	])('rejects unsafe URL %s', (value) => {
		expect(safeEventUrl(value, 'external-link')).toBeNull();
	});

	it('accepts public HTTPS URLs including domains starting with fc/fd', () => {
		expect(safeEventUrl('https://fc.example.com/avatar.png', 'image')).toBe(
			'https://fc.example.com/avatar.png'
		);
		expect(safeEventUrl('https://[2606:4700:4700::1111]/', 'external-link')).toBe(
			'https://[2606:4700:4700::1111]/'
		);
	});

	it('rejects malformed, non-string, and oversized input', () => {
		expect(safeEventUrl('not a url', 'external-link')).toBeNull();
		expect(safeEventUrl(null, 'external-link')).toBeNull();
		expect(safeEventUrl(`https://example.com/${'a'.repeat(2048)}`, 'image')).toBeNull();
	});
});
