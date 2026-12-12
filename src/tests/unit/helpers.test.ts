import { describe, it, expect, vi } from 'vitest';
import type { NostrEvent } from 'nostr-tools';

// Mock env before importing helpers (which transitively imports voting → env)
vi.mock('$lib/utils/env', () => ({
	getVoteQuorumFraction: () => 0.66
}));

import {
	parseBountySummary,
	parsePledge,
	parseSolution,
	parseVote,
	parsePayout,
	parseBountyDetail,
	parseRetraction,
	parseReputationEvent
} from '$lib/bounty/helpers';
import { RETRACTION_KIND, REPUTATION_KIND } from '$lib/bounty/kinds';

// Valid hex constants for reuse across tests
const PUBKEY_A = 'a'.repeat(64);
const PUBKEY_B = 'b'.repeat(64);
const PUBKEY_C = 'c'.repeat(64);
const PUBKEY_D = 'd'.repeat(64);
const EVENT_ID_1 = '1'.repeat(64);
const EVENT_ID_2 = '2'.repeat(64);
const EVENT_ID_3 = '3'.repeat(64);
const SIG = 'c'.repeat(128);
const VALID_TASK_ADDR = `37300:${PUBKEY_B}:bounty-123`;
const VALID_MINT_URL = 'https://mint.example.com';

function mockEvent(overrides: Partial<NostrEvent> = {}): NostrEvent {
	return {
		id: PUBKEY_A,
		pubkey: PUBKEY_B,
		created_at: Math.floor(Date.now() / 1000),
		kind: 1,
		tags: [],
		content: '',
		sig: SIG,
		...overrides
	};
}

describe('parseBountySummary', () => {
	it('parses a bounty event with all tags', () => {
		const event = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-123'],
				['title', 'Fix the login bug'],
				['reward', '50000'],
				['t', 'bug'],
				['t', 'frontend'],
				['expiration', '1800000000']
			],
			content: 'Detailed description of the bug'
		});

		const summary = parseBountySummary(event)!;

		expect(summary.id).toBe(PUBKEY_A);
		expect(summary.dTag).toBe('bounty-123');
		expect(summary.pubkey).toBe(PUBKEY_B);
		expect(summary.title).toBe('Fix the login bug');
		expect(summary.rewardAmount).toBe(50000);
		expect(summary.tags).toEqual(['bug', 'frontend']);
		expect(summary.deadline).toBe(1800000000);
		expect(summary.status).toBe('open');
		expect(summary.totalPledged).toBe(0);
		expect(summary.solutionCount).toBe(0);
	});

	it('falls back to subject tag when title tag is missing', () => {
		const event = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-456'],
				['subject', 'Implement dark mode'],
				['reward', '10000']
			]
		});

		const summary = parseBountySummary(event)!;
		expect(summary.title).toBe('Implement dark mode');
	});

	it('returns null when title and subject are missing (validation failure)', () => {
		const event = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-789'],
				['reward', '5000']
			],
			content: 'Build a REST API\nWith proper error handling\nAnd tests'
		});

		const result = parseBountySummary(event);
		expect(result).toBeNull();
	});

	it('returns null when title/subject missing even with long content (validation failure)', () => {
		const longLine = 'A'.repeat(100);
		const event = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-long'],
				['reward', '5000']
			],
			content: longLine
		});

		const result = parseBountySummary(event);
		expect(result).toBeNull();
	});

	it('returns null when required tags are missing (validation failure)', () => {
		const event = mockEvent({
			kind: 37300,
			tags: [['d', 'bounty-empty']],
			content: ''
		});

		const result = parseBountySummary(event);
		expect(result).toBeNull();
	});

	it('returns null when all tags are missing (validation failure)', () => {
		const event = mockEvent({
			kind: 37300,
			tags: [],
			content: ''
		});

		const result = parseBountySummary(event);
		expect(result).toBeNull();
	});

	it('returns null for malformed reward tag (validation failure)', () => {
		const event = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-bad'],
				['title', 'Test bounty'],
				['reward', 'not-a-number']
			]
		});

		const result = parseBountySummary(event);
		expect(result).toBeNull();
	});

	it('handles malformed expiration tag', () => {
		const event = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-bad-exp'],
				['title', 'Test bounty'],
				['reward', '5000'],
				['expiration', 'invalid']
			]
		});

		const summary = parseBountySummary(event)!;
		expect(summary.deadline).toBeNull();
	});
});

describe('parsePledge', () => {
	it('parses a pledge event with all tags', () => {
		const event = mockEvent({
			kind: 7302,
			tags: [
				['a', VALID_TASK_ADDR],
				['amount', '25000'],
				['cashu', 'cashuAtoken123'],
				['payment', 'cashu', PUBKEY_C],
				['mint', VALID_MINT_URL]
			],
			content: 'Happy to fund this!'
		});

		const pledge = parsePledge(event)!;

		expect(pledge.id).toBe(PUBKEY_A);
		expect(pledge.pubkey).toBe(PUBKEY_B);
		expect(pledge.bountyAddress).toBe(VALID_TASK_ADDR);
		expect(pledge.amount).toBe(25000);
		expect(pledge.cashuToken).toBe('cashuAtoken123');
		expect(pledge.paymentPubkey).toBe(PUBKEY_C);
		expect(pledge.mintUrl).toBe(VALID_MINT_URL);
		expect(pledge.message).toBe('Happy to fund this!');
	});

	it('returns null when tags are missing (validation failure)', () => {
		const event = mockEvent({ kind: 7302, tags: [] });

		const result = parsePledge(event);
		expect(result).toBeNull();
	});

	it('returns null for malformed amount (validation failure)', () => {
		const event = mockEvent({
			kind: 7302,
			tags: [
				['a', VALID_TASK_ADDR],
				['amount', 'xyz'],
				['cashu', 'token123'],
				['mint', VALID_MINT_URL]
			]
		});

		const result = parsePledge(event);
		expect(result).toBeNull();
	});
});

describe('parseSolution', () => {
	it('parses a solution event with all tags', () => {
		const event = mockEvent({
			kind: 7301,
			tags: [
				['a', VALID_TASK_ADDR],
				['cashu', 'cashuBtoken456'],
				['amount', '100'],
				['payment', 'cashu', PUBKEY_C],
				['r', 'https://github.com/user/repo/pull/1']
			],
			content: 'Here is my solution with full implementation'
		});

		const solution = parseSolution(event)!;

		expect(solution.bountyAddress).toBe(VALID_TASK_ADDR);
		expect(solution.description).toBe('Here is my solution with full implementation');
		expect(solution.antiSpamTokens).toEqual(['cashuBtoken456']);
		expect(solution.antiSpamAmount).toBe(100);
		expect(solution.deliverableUrl).toBe('https://github.com/user/repo/pull/1');
		expect(solution.voteWeight).toBe(0);
		expect(solution.paymentPubkey).toBe(PUBKEY_C);
	});

	it('returns null when content is empty (validation failure)', () => {
		const event = mockEvent({
			kind: 7301,
			tags: [
				['a', VALID_TASK_ADDR],
				['fee', 'feeToken789']
			]
		});

		const result = parseSolution(event);
		expect(result).toBeNull();
	});

	it('returns null when tags are missing (validation failure)', () => {
		const event = mockEvent({ kind: 7301, tags: [] });

		const result = parseSolution(event);
		expect(result).toBeNull();
	});
});

describe('parseVote', () => {
	it('parses an approve vote', () => {
		const event = mockEvent({
			kind: 1018,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1],
				['vote', 'approve']
			]
		});

		const vote = parseVote(event)!;

		expect(vote.bountyAddress).toBe(VALID_TASK_ADDR);
		expect(vote.solutionId).toBe(EVENT_ID_1);
		expect(vote.choice).toBe('approve');
	});

	it('parses a reject vote', () => {
		const event = mockEvent({
			kind: 1018,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1],
				['vote', 'reject']
			]
		});

		const vote = parseVote(event)!;
		expect(vote.choice).toBe('reject');
	});

	it('returns null for unknown vote value (validation failure)', () => {
		const event = mockEvent({
			kind: 1018,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1],
				['vote', 'maybe']
			]
		});

		const result = parseVote(event);
		expect(result).toBeNull();
	});

	it('returns null when vote tag is missing (validation failure)', () => {
		const event = mockEvent({
			kind: 1018,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1]
			]
		});

		const result = parseVote(event);
		expect(result).toBeNull();
	});

	it('returns null when all tags are missing (validation failure)', () => {
		const event = mockEvent({ kind: 1018, tags: [] });

		const result = parseVote(event);
		expect(result).toBeNull();
	});
});

describe('parsePayout', () => {
	it('parses a payout event with all tags', () => {
		const sourcePledgeId = 'f'.repeat(64);
		const event = mockEvent({
			kind: 7304,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1, '', 'solution'],
				['e', sourcePledgeId, '', 'source'],
				['p', PUBKEY_C],
				['payment', 'cashu', PUBKEY_D],
				['amount', '75000'],
				['cashu', 'cashuCpayoutToken'],
				['mint', VALID_MINT_URL]
			]
		});

		const payout = parsePayout(event)!;

		expect(payout.bountyAddress).toBe(VALID_TASK_ADDR);
		expect(payout.solutionId).toBe(EVENT_ID_1);
		expect(payout.solverPubkey).toBe(PUBKEY_C);
		expect(payout.paymentPubkey).toBe(PUBKEY_D);
		expect(payout.amount).toBe(75000);
		expect(payout.cashuToken).toBe('cashuCpayoutToken');
		expect(payout.sourcePledgeId).toBe(sourcePledgeId);
		expect(payout.mintUrl).toBe(VALID_MINT_URL);
	});

	it('keeps legacy events parseable with no payment key', () => {
		const event = mockEvent({
			kind: 7302,
			tags: [
				['a', VALID_TASK_ADDR],
				['amount', '1'],
				['cashu', 'legacy'],
				['mint', VALID_MINT_URL]
			]
		});
		expect(parsePledge(event)?.paymentPubkey).toBeNull();
	});

	it('returns null when tags are missing (validation failure)', () => {
		const event = mockEvent({ kind: 7304, tags: [] });

		const result = parsePayout(event);
		expect(result).toBeNull();
	});

	it('returns null when pubkey is not in pledgerPubkeys', () => {
		const event = mockEvent({
			kind: 7304,
			pubkey: PUBKEY_D,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1],
				['p', PUBKEY_C],
				['amount', '50000'],
				['cashu', 'cashuCtoken']
			]
		});

		// PUBKEY_D is not a pledger
		const result = parsePayout(event, [PUBKEY_A, PUBKEY_B]);
		expect(result).toBeNull();
	});

	it('succeeds when pubkey is in pledgerPubkeys', () => {
		const event = mockEvent({
			kind: 7304,
			pubkey: PUBKEY_B,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1],
				['p', PUBKEY_C],
				['amount', '50000'],
				['cashu', 'cashuCtoken']
			]
		});

		const result = parsePayout(event, [PUBKEY_A, PUBKEY_B]);
		expect(result).not.toBeNull();
		expect(result!.amount).toBe(50000);
	});

	it('skips authorization check when pledgerPubkeys omitted', () => {
		const event = mockEvent({
			kind: 7304,
			pubkey: PUBKEY_D,
			tags: [
				['a', VALID_TASK_ADDR],
				['e', EVENT_ID_1],
				['p', PUBKEY_C],
				['amount', '50000'],
				['cashu', 'cashuCtoken']
			]
		});

		// No pledgerPubkeys — backward compat, no authorization check
		const result = parsePayout(event);
		expect(result).not.toBeNull();
	});
});

describe('parseBountyDetail', () => {
	it('composes all parsers into a full BountyDetail', () => {
		const taskAddr = `37300:${PUBKEY_B}:bounty-full`;

		const bountyEvent = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-full'],
				['title', 'Full bounty test'],
				['reward', '100000'],
				['t', 'test'],
				['currency', 'sat'],
				['mint', VALID_MINT_URL]
			],
			content: 'A full bounty description'
		});

		const pledgeEvent = mockEvent({
			id: EVENT_ID_1,
			pubkey: PUBKEY_C,
			kind: 7302,
			tags: [
				['a', taskAddr],
				['amount', '50000'],
				['cashu', 'token1'],
				['mint', VALID_MINT_URL]
			],
			content: 'Funding this'
		});

		const solutionEvent = mockEvent({
			id: EVENT_ID_2,
			pubkey: PUBKEY_D,
			kind: 7301,
			tags: [
				['a', taskAddr],
				['cashu', 'feeToken'],
				['r', 'https://github.com/pr/1']
			],
			content: 'My solution'
		});

		const voteEvent = mockEvent({
			id: EVENT_ID_3,
			pubkey: PUBKEY_C,
			kind: 1018,
			tags: [
				['a', taskAddr],
				['e', EVENT_ID_2],
				['vote', 'approve']
			]
		});

		const detail = parseBountyDetail(
			bountyEvent,
			[pledgeEvent],
			[solutionEvent],
			[voteEvent],
			[],
			[]
		)!;

		expect(detail.title).toBe('Full bounty test');
		expect(detail.rewardAmount).toBe(100000);
		expect(detail.totalPledged).toBe(50000);
		expect(detail.solutionCount).toBe(1);
		expect(detail.pledges).toHaveLength(1);
		expect(detail.solutions).toHaveLength(1);
		expect(detail.payouts).toEqual([]);
		// The sole pledger (PUBKEY_C) approved the solution → 100% > 66% quorum → consensus reached
		expect(detail.status).toBe('consensus_reached');
		expect(detail.mintUrl).toBe(VALID_MINT_URL);
		expect(detail.description).toBe('A full bounty description');
		expect(detail.creatorProfile).toBeNull();

		// Votes grouped by solution
		const solutionVotes = detail.votesBySolution.get(EVENT_ID_2);
		expect(solutionVotes).toHaveLength(1);
		expect(solutionVotes![0].choice).toBe('approve');
	});

	it('handles empty related events', () => {
		const bountyEvent = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-empty'],
				['title', 'Empty bounty'],
				['reward', '5000']
			],
			content: ''
		});

		const detail = parseBountyDetail(bountyEvent, [], [], [], [], [])!;

		expect(detail.totalPledged).toBe(0);
		expect(detail.solutionCount).toBe(0);
		expect(detail.pledges).toEqual([]);
		expect(detail.solutions).toEqual([]);
		expect(detail.votesBySolution.size).toBe(0);
		expect(detail.payouts).toEqual([]);
		expect(detail.status).toBe('draft');
	});

	it('sets status to completed when payouts exist', () => {
		const taskAddr = `37300:${PUBKEY_B}:bounty-paid`;

		const bountyEvent = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-paid'],
				['title', 'Paid bounty'],
				['reward', '100000']
			]
		});

		// Need a pledge event so the payout pubkey passes authorization
		const pledgeEvent = mockEvent({
			kind: 7302,
			pubkey: PUBKEY_C,
			tags: [
				['a', taskAddr],
				['amount', '100000'],
				['cashu', 'pledgeToken'],
				['mint', VALID_MINT_URL]
			]
		});

		const payoutEvent = mockEvent({
			kind: 7304,
			pubkey: PUBKEY_C, // Must match a pledger pubkey
			tags: [
				['a', taskAddr],
				['e', EVENT_ID_1],
				['p', PUBKEY_D],
				['amount', '100000'],
				['cashu', 'payoutToken']
			]
		});

		const detail = parseBountyDetail(bountyEvent, [pledgeEvent], [], [], [payoutEvent], [])!;

		expect(detail.status).toBe('completed');
		expect(detail.payouts).toHaveLength(1);
		expect(detail.payouts[0].amount).toBe(100000);
	});

	it('sets status to cancelled when delete events exist', () => {
		const bountyEvent = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-cancelled'],
				['title', 'Cancelled bounty'],
				['reward', '5000']
			]
		});

		const deleteEvent = mockEvent({ kind: 5 });

		const detail = parseBountyDetail(bountyEvent, [], [], [], [], [deleteEvent])!;

		expect(detail.status).toBe('cancelled');
	});

	it('parses submissionFee from fee tag', () => {
		const bountyEvent = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-fee'],
				['title', 'Fee bounty'],
				['reward', '5000'],
				['fee', '100']
			]
		});

		const detail = parseBountyDetail(bountyEvent, [], [], [], [], [])!;
		expect(detail.submissionFee).toBe(100);
	});

	it('defaults submissionFee to 0 when no fee tag', () => {
		const bountyEvent = mockEvent({
			kind: 37300,
			tags: [
				['d', 'bounty-no-fee'],
				['title', 'No fee bounty'],
				['reward', '5000']
			]
		});

		const detail = parseBountyDetail(bountyEvent, [], [], [], [], [])!;
		expect(detail.submissionFee).toBe(0);
	});

	it('filters out invalid and cross-bounty events before deriving status', () => {
		const otherTaskAddr = `37300:${PUBKEY_B}:other-bounty`;
		const bountyEvent = mockEvent({
			kind: 37300,
			pubkey: PUBKEY_B,
			tags: [
				['d', 'bounty-isolated'],
				['title', 'Isolated bounty'],
				['reward', '5000']
			]
		});

		// Invalid pledge + pledge for another bounty
		const invalidPledge = mockEvent({ kind: 7302, tags: [] });
		const crossBountyPledge = mockEvent({
			kind: 7302,
			pubkey: PUBKEY_C,
			tags: [
				['a', otherTaskAddr],
				['amount', '5000'],
				['cashu', 'token'],
				['mint', VALID_MINT_URL]
			]
		});
		// Retraction by creator, but targeting a different bounty
		const crossBountyRetraction = mockEvent({
			kind: RETRACTION_KIND,
			pubkey: PUBKEY_B,
			tags: [
				['a', otherTaskAddr],
				['type', 'bounty']
			]
		});

		const detail = parseBountyDetail(
			bountyEvent,
			[invalidPledge, crossBountyPledge],
			[],
			[],
			[],
			[],
			[crossBountyRetraction]
		)!;

		expect(detail.pledges).toEqual([]);
		expect(detail.totalPledged).toBe(0);
		expect(detail.status).toBe('draft');
	});
});

describe('parseRetraction (integration)', () => {
	it('parses valid bounty retraction', () => {
		const event = mockEvent({
			kind: RETRACTION_KIND,
			tags: [
				['a', VALID_TASK_ADDR],
				['type', 'bounty'],
				['p', PUBKEY_A]
			],
			content: 'No longer needed'
		});
		const result = parseRetraction(event);
		expect(result).not.toBeNull();
		expect(result!.type).toBe('bounty');
		expect(result!.reason).toBe('No longer needed');
	});

	it('parses valid pledge retraction', () => {
		const event = mockEvent({
			kind: RETRACTION_KIND,
			tags: [
				['a', VALID_TASK_ADDR],
				['type', 'pledge'],
				['e', EVENT_ID_1]
			]
		});
		const result = parseRetraction(event);
		expect(result).not.toBeNull();
		expect(result!.pledgeEventId).toBe(EVENT_ID_1);
	});

	it('rejects retraction with invalid type', () => {
		const event = mockEvent({
			kind: RETRACTION_KIND,
			tags: [
				['a', VALID_TASK_ADDR],
				['type', 'invalid']
			]
		});
		expect(parseRetraction(event)).toBeNull();
	});
});

describe('parseReputationEvent (integration)', () => {
	it('parses valid reputation event', () => {
		const event = mockEvent({
			kind: REPUTATION_KIND,
			tags: [
				['p', PUBKEY_A],
				['a', VALID_TASK_ADDR],
				['type', 'bounty_retraction'],
				['e', EVENT_ID_1]
			],
			content: 'Cancelled after solutions'
		});
		const result = parseReputationEvent(event);
		expect(result).not.toBeNull();
		expect(result!.offenderPubkey).toBe(PUBKEY_A);
		expect(result!.type).toBe('bounty_retraction');
	});

	it('rejects reputation event missing required tags', () => {
		const event = mockEvent({
			kind: REPUTATION_KIND,
			tags: [['type', 'bounty_retraction']]
		});
		expect(parseReputationEvent(event)).toBeNull();
	});

	it('rejects reputation event failing tag validation (invalid hex or duplicate tags)', () => {
		const badPubkey = mockEvent({
			kind: REPUTATION_KIND,
			tags: [
				['p', 'not-hex'],
				['a', VALID_TASK_ADDR],
				['type', 'bounty_retraction'],
				['e', EVENT_ID_1]
			]
		});
		const duplicateP = mockEvent({
			kind: REPUTATION_KIND,
			tags: [
				['p', PUBKEY_A],
				['p', PUBKEY_C],
				['a', VALID_TASK_ADDR],
				['type', 'bounty_retraction'],
				['e', EVENT_ID_1]
			]
		});
		expect(parseReputationEvent(badPubkey)).toBeNull();
		expect(parseReputationEvent(duplicateP)).toBeNull();
	});
});
