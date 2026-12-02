// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { evaluateAudit } from '../../../scripts/audit-production';

const url = (id: string) => `https://github.com/advisories/${id}`;

describe('production audit gate', () => {
	it('treats an empty report as clean', () => {
		const result = evaluateAudit({});
		expect(result).toEqual({ violations: [], accepted: [], unknownShape: false });
	});

	it('accepts a reviewed exception for the expected package', () => {
		const result = evaluateAudit({
			'@sveltejs/kit': [{ url: url('GHSA-3r8g-jcqq-3p5j'), title: 'DoS', severity: 'high' }]
		});
		expect(result.violations).toHaveLength(0);
		expect(result.accepted).toEqual([
			expect.objectContaining({ pkg: '@sveltejs/kit', id: 'GHSA-3r8g-jcqq-3p5j' })
		]);
	});

	it('fails on any unlisted advisory', () => {
		const result = evaluateAudit({
			'@sveltejs/kit': [{ url: url('GHSA-new1111-aaaa-bbbb'), title: 'new', severity: 'high' }]
		});
		expect(result.violations).toEqual([
			{ pkg: '@sveltejs/kit', id: 'GHSA-new1111-aaaa-bbbb', title: 'new', severity: 'high' }
		]);
	});

	it('does not accept an approved GHSA on a different package', () => {
		const result = evaluateAudit({
			vite: [{ url: url('GHSA-3r8g-jcqq-3p5j'), title: 'moved', severity: 'high' }]
		});
		expect(result.violations).toHaveLength(1);
		expect(result.accepted).toHaveLength(0);
	});

	it('fails closed on a missing GHSA id or unexpected shape', () => {
		expect(evaluateAudit({ pkg: [{ title: 'no url' }] }).violations).toHaveLength(1);
		expect(evaluateAudit([] as never).unknownShape).toBe(true);
	});
});
