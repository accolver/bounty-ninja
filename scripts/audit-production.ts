/**
 * Production dependency audit with explicit, reviewed exceptions.
 *
 * `bun audit --production` exits non-zero for every advisory. A few advisories
 * affect SvelteKit features this application does not build or deploy: it is a
 * static client-rendered SPA (`ssr = false`, `prerender = false`) with no
 * adapter-node server, no form actions, no remote functions, and no
 * `query.batch` handlers. Allowing those specific findings keeps the gate
 * meaningful (any new or unlisted advisory still fails) without forcing a
 * speculative major framework upgrade.
 *
 * When a patched 2.x release exists and is adopted, delete the matching entry
 * so the advisory is enforced again.
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

interface Advisory {
	id?: number;
	url?: string;
	title?: string;
	severity?: string;
	vulnerable_versions?: string;
}

type AuditReport = Record<string, Advisory[]>;

interface ApprovedException {
	pkg: string;
	rationale: string;
}

const GHSA_PATTERN = /GHSA-[a-z0-9]+(?:-[a-z0-9]+)+/i;

// Reviewed 2026-12: no patched 2.x exists; the fixes are only in SvelteKit 3.x.
const APPROVED: Record<string, ApprovedException> = {
	'GHSA-3r8g-jcqq-3p5j': {
		pkg: '@sveltejs/kit',
		rationale: 'DoS while parsing remote-functions form data; no remote functions are used.'
	},
	'GHSA-6cf5-gc4q-fm3x': {
		pkg: '@sveltejs/kit',
		rationale: 'Private query.batch collisions; no query.batch handlers are used.'
	},
	'GHSA-pfhg-q3qv-9q6r': {
		pkg: '@sveltejs/kit',
		rationale: 'Redirect via enhanced form submission; no form actions are used.'
	},
	'GHSA-27mw-82g8-phjj': {
		pkg: '@sveltejs/kit',
		rationale: 'XSS via cache-control on prerendered pages; prerendering is disabled.'
	}
};

export interface AuditViolation {
	pkg: string;
	id: string;
	title: string;
	severity: string;
}

export interface AuditAccepted {
	pkg: string;
	id: string;
	title: string;
	rationale: string;
}

export function evaluateAudit(
	report: AuditReport,
	approved: Record<string, ApprovedException> = APPROVED
): { violations: AuditViolation[]; accepted: AuditAccepted[]; unknownShape: boolean } {
	const violations: AuditViolation[] = [];
	const accepted: AuditAccepted[] = [];
	let unknownShape = false;

	if (!report || typeof report !== 'object' || Array.isArray(report)) {
		return { violations, accepted, unknownShape: true };
	}

	for (const [pkg, advisories] of Object.entries(report)) {
		if (!Array.isArray(advisories)) {
			unknownShape = true;
			continue;
		}
		for (const advisory of advisories) {
			const match = advisory.url?.match(GHSA_PATTERN);
			const id = match ? match[0] : '';
			const title = advisory.title ?? '(untitled advisory)';
			const severity = advisory.severity ?? 'unknown';
			const exception = id ? approved[id] : undefined;
			if (!id || !exception || exception.pkg !== pkg) {
				violations.push({ pkg, id: id || '(no GHSA id)', title, severity });
				continue;
			}
			accepted.push({ pkg, id, title, rationale: exception.rationale });
		}
	}

	return { violations, accepted, unknownShape };
}

async function readReport(): Promise<string> {
	const injected = process.env.AUDIT_REPORT_FILE;
	if (injected) return readFileSync(injected, 'utf8');

	const result = spawnSync('bun', ['audit', '--production', '--json'], { encoding: 'utf8' });
	// A non-zero exit is expected when advisories exist; only fail on no output.
	const output = (result.stdout ?? '').trim();
	if (!output) {
		const error = (result.stderr ?? '').trim();
		throw new Error(`bun audit produced no output${error ? `: ${error}` : ''}`);
	}
	return output;
}

export async function main(): Promise<void> {
	let report: AuditReport;
	try {
		report = JSON.parse(await readReport()) as AuditReport;
	} catch (error) {
		console.error(`production audit could not be evaluated: ${(error as Error).message}`);
		process.exit(1);
	}

	const { violations, accepted, unknownShape } = evaluateAudit(report);

	for (const item of accepted) {
		console.log(`accepted ${item.id} for ${item.pkg}: ${item.rationale}`);
	}

	if (unknownShape || violations.length > 0) {
		if (unknownShape) console.error('audit report had an unexpected shape');
		for (const item of violations) {
			console.error(`UNRESOLVED ${item.severity} ${item.pkg} ${item.id}: ${item.title}`);
		}
		process.exit(1);
	}

	console.log(`production audit clean (${accepted.length} reviewed exception(s))`);
}

if (import.meta.main) {
	await main();
}
