import { describe, it, expect, vi } from 'vitest';
import type { NostrEvent } from 'nostr-tools';
import { validateEventTags } from '$lib/nostr/tag-validator';

// Suppress console.warn from the validator during tests
vi.spyOn(console, 'warn').mockImplementation(() => {});

const HEX_PUBKEY = 'b'.repeat(64);
const HEX_EVENT_ID = 'a'.repeat(64);
const VALID_A_TAG = `37300:${HEX_PUBKEY}:my-bounty`;
const VALID_MINT_URL = 'https://mint.example.com';

/** Helper to create a mock NostrEvent with the given kind and tags. */
function makeEvent(kind: number, tags: string[][], content = ''): NostrEvent {
	return {
		id: HEX_EVENT_ID,
		pubkey: HEX_PUBKEY,
		kind,
		created_at: Math.floor(Date.now() / 1000),
		content,
		tags,
		sig: 'c'.repeat(128)
	};
}

// ── Kind 37300 — Bounty ─────────────────────────────────────────────────────

describe('validateEventTags — Kind 37300 (Bounty)', () => {
	it('rejects bounty missing d tag', () => {
		const event = makeEvent(37300, [
			['title', 'Fix the bug'],
			['reward', '1000']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'d' tag"));
	});

	it('rejects bounty missing title and subject', () => {
		const event = makeEvent(37300, [
			['d', 'bounty-1'],
			['reward', '1000']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'title' or 'subject'"));
	});

	it('rejects bounty with invalid reward (non-positive integer)', () => {
		const event = makeEvent(37300, [
			['d', 'bounty-1'],
			['title', 'Fix the bug'],
			['reward', '-5']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('positive integer'));
	});

	it('rejects bounty with zero reward', () => {
		const event = makeEvent(37300, [
			['d', 'bounty-1'],
			['title', 'Fix the bug'],
			['reward', '0']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('positive integer'));
	});

	it('rejects bounty with non-numeric reward', () => {
		const event = makeEvent(37300, [
			['d', 'bounty-1'],
			['title', 'Fix the bug'],
			['reward', 'abc']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
	});

	it('rejects bounty missing reward tag entirely', () => {
		const event = makeEvent(37300, [
			['d', 'bounty-1'],
			['title', 'Fix the bug']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'reward' tag"));
	});

	it('accepts valid bounty with title', () => {
		const event = makeEvent(37300, [
			['d', 'bounty-1'],
			['title', 'Fix the bug'],
			['reward', '1000']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});

	it('accepts valid bounty with subject instead of title', () => {
		const event = makeEvent(37300, [
			['d', 'bounty-1'],
			['subject', 'Fix the bug'],
			['reward', '500']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});
});

// ── Kind 7302 — Pledge ─────────────────────────────────────────────────────

describe('validateEventTags — Kind 7302 (Pledge)', () => {
	it('rejects pledge missing a tag', () => {
		const event = makeEvent(7302, [
			['amount', '100'],
			['cashu', 'cashuAtoken123'],
			['mint', VALID_MINT_URL]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'a' tag"));
	});

	it('rejects pledge with invalid a tag format', () => {
		const event = makeEvent(7302, [
			['a', 'invalid-format'],
			['amount', '100'],
			['cashu', 'cashuAtoken123'],
			['mint', VALID_MINT_URL]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('invalid format'));
	});

	it('rejects pledge with a tag pointing to wrong kind', () => {
		const event = makeEvent(7302, [
			['a', `1:${HEX_PUBKEY}:some-id`],
			['amount', '100'],
			['cashu', 'cashuAtoken123'],
			['mint', VALID_MINT_URL]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
	});

	it('rejects pledge missing amount tag', () => {
		const event = makeEvent(7302, [
			['a', VALID_A_TAG],
			['cashu', 'cashuAtoken123'],
			['mint', VALID_MINT_URL]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'amount' tag"));
	});

	it('rejects pledge with empty cashu tag', () => {
		const event = makeEvent(7302, [
			['a', VALID_A_TAG],
			['amount', '100'],
			['cashu', ''],
			['mint', VALID_MINT_URL]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'cashu' tag"));
	});

	it('rejects pledge missing cashu tag', () => {
		const event = makeEvent(7302, [
			['a', VALID_A_TAG],
			['amount', '100'],
			['mint', VALID_MINT_URL]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'cashu' tag"));
	});

	it('rejects pledge with invalid mint URL', () => {
		const event = makeEvent(7302, [
			['a', VALID_A_TAG],
			['amount', '100'],
			['cashu', 'cashuAtoken123'],
			['mint', 'not-a-url']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(
			expect.stringContaining("'mint' tag must be a valid HTTPS URL")
		);
	});

	it('rejects pledge missing mint tag', () => {
		const event = makeEvent(7302, [
			['a', VALID_A_TAG],
			['amount', '100'],
			['cashu', 'cashuAtoken123']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'mint' tag"));
	});

	it('accepts valid pledge event', () => {
		const event = makeEvent(7302, [
			['a', VALID_A_TAG],
			['amount', '100'],
			['cashu', 'cashuAtoken123'],
			['mint', VALID_MINT_URL]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});
});

// ── Kind 7301 — Solution ───────────────────────────────────────────────────

describe('validateEventTags — Kind 7301 (Solution)', () => {
	it('rejects solution missing a tag', () => {
		const event = makeEvent(7301, [], 'My solution content');
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'a' tag"));
	});

	it('rejects solution with invalid a tag format', () => {
		const event = makeEvent(7301, [['a', 'bad-format']], 'My solution content');
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('invalid format'));
	});

	it('rejects solution with empty content', () => {
		const event = makeEvent(7301, [['a', VALID_A_TAG]], '');
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('non-empty content'));
	});

	it('rejects solution with whitespace-only content', () => {
		const event = makeEvent(7301, [['a', VALID_A_TAG]], '   \n\t  ');
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('non-empty content'));
	});

	it('accepts valid solution event', () => {
		const event = makeEvent(7301, [['a', VALID_A_TAG]], 'Here is my solution.');
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});
});

// ── Kind 1018 — Vote ────────────────────────────────────────────────────────

describe('validateEventTags — Kind 1018 (Vote)', () => {
	it('rejects vote missing a tag', () => {
		const event = makeEvent(1018, [
			['e', HEX_EVENT_ID],
			['vote', 'approve']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'a' tag"));
	});

	it('rejects vote missing e tag', () => {
		const event = makeEvent(1018, [
			['a', VALID_A_TAG],
			['vote', 'approve']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'e' tag"));
	});

	it('rejects vote with invalid e tag (not 64-char hex)', () => {
		const event = makeEvent(1018, [
			['a', VALID_A_TAG],
			['e', 'short-hex'],
			['vote', 'approve']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('valid event ID'));
	});

	it('rejects vote with invalid vote value', () => {
		const event = makeEvent(1018, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID],
			['vote', 'maybe']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'approve' or 'reject'"));
	});

	it('rejects vote missing vote tag', () => {
		const event = makeEvent(1018, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'vote' tag"));
	});

	it('accepts valid approve vote', () => {
		const event = makeEvent(1018, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID],
			['vote', 'approve']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});

	it('accepts valid reject vote', () => {
		const event = makeEvent(1018, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID],
			['vote', 'reject']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});
});

// ── Kind 7304 — Payout ─────────────────────────────────────────────────────

describe('validateEventTags — Kind 7304 (Payout)', () => {
	it('rejects payout missing a tag', () => {
		const event = makeEvent(7304, [
			['e', HEX_EVENT_ID],
			['p', HEX_PUBKEY]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'a' tag"));
	});

	it('rejects payout missing e tag', () => {
		const event = makeEvent(7304, [
			['a', VALID_A_TAG],
			['p', HEX_PUBKEY]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'e' tag"));
	});

	it('rejects payout with invalid e tag', () => {
		const event = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', 'not-hex'],
			['p', HEX_PUBKEY]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('valid event ID'));
	});

	it('rejects payout missing p tag', () => {
		const event = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining("'p' tag"));
	});

	it('rejects payout with invalid p tag (not 64-char hex)', () => {
		const event = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID],
			['p', 'short']
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(false);
		expect(result.errors).toContainEqual(expect.stringContaining('valid pubkey'));
	});

	it('accepts valid payout event', () => {
		const event = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID],
			['p', HEX_PUBKEY]
		]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});

	it('accepts exactly one source-bound pledge reference with its mint', () => {
		const event = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID, '', 'solution'],
			['e', 'd'.repeat(64), '', 'source'],
			['p', HEX_PUBKEY],
			['payment', 'cashu', 'd'.repeat(64)],
			['mint', VALID_MINT_URL]
		]);
		expect(validateEventTags(event)).toEqual({ valid: true, errors: [] });
	});

	it('rejects malformed, uppercase, wrong-scheme, and duplicate payment tags', () => {
		const base = [
			['a', VALID_A_TAG],
			['amount', '100'],
			['cashu', 'cashuAtoken123'],
			['mint', VALID_MINT_URL]
		];
		const invalidTags = [
			[['payment', 'cashu']],
			[['payment', 'cashu', 'D'.repeat(64)]],
			[['payment', 'bitcoin', 'd'.repeat(64)]],
			[
				['payment', 'cashu', 'd'.repeat(64)],
				['payment', 'cashu', 'e'.repeat(64)]
			]
		];
		for (const paymentTags of invalidTags) {
			expect(validateEventTags(makeEvent(7302, [...base, ...paymentTags])).valid).toBe(false);
		}
	});

	it('rejects malformed or multiple source pledge references', () => {
		const malformed = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID, '', 'solution'],
			['e', 'not-an-event-id', '', 'source'],
			['p', HEX_PUBKEY],
			['mint', VALID_MINT_URL]
		]);
		const duplicate = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID, '', 'solution'],
			['e', 'd'.repeat(64), '', 'source'],
			['e', 'e'.repeat(64), '', 'source'],
			['p', HEX_PUBKEY],
			['mint', VALID_MINT_URL]
		]);

		expect(validateEventTags(malformed).valid).toBe(false);
		expect(validateEventTags(duplicate).errors).toContain(
			'Payout event must reference exactly one source pledge'
		);
	});

	it('requires source and mint tags to appear together', () => {
		const sourceOnly = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID, '', 'solution'],
			['e', 'd'.repeat(64), '', 'source'],
			['p', HEX_PUBKEY]
		]);
		const mintOnly = makeEvent(7304, [
			['a', VALID_A_TAG],
			['e', HEX_EVENT_ID],
			['p', HEX_PUBKEY],
			['mint', VALID_MINT_URL]
		]);

		expect(validateEventTags(sourceOnly).valid).toBe(false);
		expect(validateEventTags(mintOnly).valid).toBe(false);
	});
});

// ── Unknown Kinds ───────────────────────────────────────────────────────────

describe('validateEventTags — Unknown kinds', () => {
	it('passes validation for kind 1 (text note) with no tags', () => {
		const event = makeEvent(1, []);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});

	it('passes validation for kind 0 (metadata) with no tags', () => {
		const event = makeEvent(0, []);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});

	it('passes validation for arbitrary unknown kind', () => {
		const event = makeEvent(65000, [['random', 'tag']]);
		const result = validateEventTags(event);
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
	});
});

// ── Strict Tag Cardinality & Lowercase Hex ─────────────────────────────────

describe('validateEventTags — cardinality & lowercase hex', () => {
	const SECOND_A_TAG = `37300:${HEX_PUBKEY}:other-bounty`;
	const SECOND_EVENT_ID = 'd'.repeat(64);
	const SECOND_PUBKEY = 'e'.repeat(64);

	it('rejects duplicate a tags on all non-bounty domain kinds', () => {
		const events = [
			makeEvent(7302, [
				['a', VALID_A_TAG],
				['a', SECOND_A_TAG],
				['amount', '100'],
				['cashu', 'token'],
				['mint', VALID_MINT_URL]
			]),
			makeEvent(
				7301,
				[
					['a', VALID_A_TAG],
					['a', SECOND_A_TAG]
				],
				'solution'
			),
			makeEvent(1018, [
				['a', VALID_A_TAG],
				['a', SECOND_A_TAG],
				['e', HEX_EVENT_ID],
				['vote', 'approve']
			]),
			makeEvent(7304, [
				['a', VALID_A_TAG],
				['a', SECOND_A_TAG],
				['e', HEX_EVENT_ID],
				['p', HEX_PUBKEY]
			]),
			makeEvent(7305, [
				['a', VALID_A_TAG],
				['a', SECOND_A_TAG],
				['type', 'bounty']
			]),
			makeEvent(7306, [
				['a', VALID_A_TAG],
				['a', SECOND_A_TAG],
				['p', HEX_PUBKEY],
				['e', HEX_EVENT_ID],
				['type', 'bounty_retraction']
			])
		];

		for (const event of events) {
			const result = validateEventTags(event);
			expect(result.valid).toBe(false);
			expect(result.errors).toContain("Tag 'a' must not be repeated");
		}
	});

	it('enforces e and p tag cardinality across votes, retractions, payouts, and reputations', () => {
		// Vote with >1 e tag
		expect(
			validateEventTags(
				makeEvent(1018, [
					['a', VALID_A_TAG],
					['e', HEX_EVENT_ID],
					['e', SECOND_EVENT_ID],
					['vote', 'approve']
				])
			).valid
		).toBe(false);

		// Pledge retraction with >1 e tag
		expect(
			validateEventTags(
				makeEvent(7305, [
					['a', VALID_A_TAG],
					['type', 'pledge'],
					['e', HEX_EVENT_ID],
					['e', SECOND_EVENT_ID]
				])
			).valid
		).toBe(false);

		// Bounty retraction with any e tag
		expect(
			validateEventTags(
				makeEvent(7305, [
					['a', VALID_A_TAG],
					['type', 'bounty'],
					['e', HEX_EVENT_ID]
				])
			).valid
		).toBe(false);

		// Payout with >1 p tag
		expect(
			validateEventTags(
				makeEvent(7304, [
					['a', VALID_A_TAG],
					['e', HEX_EVENT_ID],
					['p', HEX_PUBKEY],
					['p', SECOND_PUBKEY]
				])
			).valid
		).toBe(false);

		// Reputation with >1 e tag or >1 p tag
		expect(
			validateEventTags(
				makeEvent(7306, [
					['a', VALID_A_TAG],
					['p', HEX_PUBKEY],
					['e', HEX_EVENT_ID],
					['e', SECOND_EVENT_ID],
					['type', 'bounty_retraction']
				])
			).valid
		).toBe(false);
		expect(
			validateEventTags(
				makeEvent(7306, [
					['a', VALID_A_TAG],
					['p', HEX_PUBKEY],
					['p', SECOND_PUBKEY],
					['e', HEX_EVENT_ID],
					['type', 'bounty_retraction']
				])
			).valid
		).toBe(false);
	});

	it('rejects uppercase hex in a, e, and p tags', () => {
		const upperHex = 'A'.repeat(64);
		expect(
			validateEventTags(
				makeEvent(1018, [
					['a', `37300:${upperHex}:my-bounty`],
					['e', HEX_EVENT_ID],
					['vote', 'approve']
				])
			).valid
		).toBe(false);
		expect(
			validateEventTags(
				makeEvent(1018, [
					['a', VALID_A_TAG],
					['e', upperHex],
					['vote', 'approve']
				])
			).valid
		).toBe(false);
		expect(
			validateEventTags(
				makeEvent(7304, [
					['a', VALID_A_TAG],
					['e', HEX_EVENT_ID],
					['p', upperHex]
				])
			).valid
		).toBe(false);
	});
});
