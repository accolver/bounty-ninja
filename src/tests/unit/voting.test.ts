import { describe, it, expect, vi } from 'vitest';
import type { NostrEvent } from 'nostr-tools';
import type { Vote } from '$lib/bounty/types';

// Mock env to return 66% quorum (0.66 fraction)
vi.mock('$lib/utils/env', () => ({
	getVoteQuorumFraction: () => 0.66
}));

const { calculateVoteWeight, tallyVotes } = await import('$lib/bounty/voting');

function mockEvent(overrides: Partial<NostrEvent> = {}): NostrEvent {
	return {
		id: 'a'.repeat(64),
		pubkey: 'b'.repeat(64),
		created_at: Math.floor(Date.now() / 1000),
		kind: 1,
		tags: [],
		content: '',
		sig: 'c'.repeat(128),
		...overrides
	};
}

function mockVote(overrides: Partial<Vote> = {}): Vote {
	return {
		event: mockEvent(),
		id: 'a'.repeat(64),
		pubkey: 'b'.repeat(64),
		bountyAddress: '37300:pub:bounty',
		solutionId: 'solution1'.padEnd(64, '0'),
		choice: 'approve',
		pledgeAmount: 0,
		weight: 0,
		createdAt: Math.floor(Date.now() / 1000),
		...overrides
	};
}

describe('calculateVoteWeight', () => {
	it('returns the pledge amount for positive values', () => {
		expect(calculateVoteWeight(50000)).toBe(50000);
	});

	it('returns the pledge amount for small positive values', () => {
		expect(calculateVoteWeight(1)).toBe(1);
	});

	it('returns 0 for zero pledge', () => {
		expect(calculateVoteWeight(0)).toBe(0);
	});

	it('returns 0 for negative pledge', () => {
		expect(calculateVoteWeight(-100)).toBe(0);
	});

	it('handles large amounts', () => {
		expect(calculateVoteWeight(21_000_000 * 100_000_000)).toBe(21_000_000 * 100_000_000);
	});
});

describe('tallyVotes', () => {
	it('tallies unanimous approval correctly', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 30000],
			['bob'.padEnd(64, '0'), 20000]
		]);
		const totalPledged = 50000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'approve', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(50000);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.quorum).toBe(33000); // 50000 * 0.66
		expect(tally.isApproved).toBe(true);
		expect(tally.isRejected).toBe(false);
		expect(tally.isTied).toBe(false);
		expect(tally.quorumPercent).toBe(100);
	});

	it('tallies unanimous rejection correctly', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 30000],
			['bob'.padEnd(64, '0'), 20000]
		]);
		const totalPledged = 50000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'reject', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'reject', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(0);
		expect(tally.rejectWeight).toBe(50000);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(true);
	});

	it('handles approval below quorum', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 10000],
			['bob'.padEnd(64, '0'), 20000],
			['carol'.padEnd(64, '0'), 70000]
		]);
		const totalPledged = 100000;

		// Only alice votes (10000 weight), quorum is 50000
		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(10000);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.quorum).toBe(66000); // 100000 * 0.66
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
		expect(tally.quorumPercent).toBe(10);
	});

	it('reject wins when reject weight exceeds approve weight and meets quorum', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 10000],
			['bob'.padEnd(64, '0'), 60000]
		]);
		const totalPledged = 70000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'reject', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(10000);
		expect(tally.rejectWeight).toBe(60000);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(true);
	});

	it('excludes non-pledger votes', () => {
		const pledgesByPubkey = new Map([['alice'.padEnd(64, '0'), 50000]]);
		const totalPledged = 50000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			// bob is not a pledger — this vote should be ignored
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'reject', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(50000);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.isApproved).toBe(true);
	});

	it('deduplicates votes — latest vote per pubkey wins', () => {
		const pledgesByPubkey = new Map([['alice'.padEnd(64, '0'), 50000]]);
		const totalPledged = 50000;

		const votes: Vote[] = [
			// Alice first votes approve, then changes to reject
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'reject', createdAt: 200 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(0);
		expect(tally.rejectWeight).toBe(50000);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(true);
	});

	it('deduplicates votes — earlier reject overridden by later approve', () => {
		const pledgesByPubkey = new Map([['alice'.padEnd(64, '0'), 50000]]);
		const totalPledged = 50000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'reject', createdAt: 100 }),
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 200 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(50000);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.isApproved).toBe(true);
	});

	it('breaks equal-timestamp vote replacements by event id', () => {
		const alice = 'alice'.padEnd(64, '0');
		const votes = [
			mockVote({ id: '1'.repeat(64), pubkey: alice, choice: 'approve', createdAt: 100 }),
			mockVote({ id: '2'.repeat(64), pubkey: alice, choice: 'reject', createdAt: 100 })
		];
		const tally = tallyVotes(votes.reverse(), new Map([[alice, 50_000]]), 50_000);
		expect(tally.approveWeight).toBe(0);
		expect(tally.rejectWeight).toBe(50_000);
	});

	it('counts a replayed vote event once', () => {
		const alice = 'alice'.padEnd(64, '0');
		const replay = mockVote({ id: '1'.repeat(64), pubkey: alice, createdAt: 100 });
		const tally = tallyVotes([replay, replay], new Map([[alice, 50_000]]), 50_000);
		expect(tally.approveWeight).toBe(50_000);
	});

	it('returns zero tally when totalPledgedSats is zero', () => {
		const pledgesByPubkey = new Map<string, number>();
		const totalPledged = 0;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(0);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.quorum).toBe(0);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
		expect(tally.isTied).toBe(false);
		expect(tally.quorumPercent).toBe(0);
	});

	it('returns zero tally when totalPledgedSats is negative', () => {
		const pledgesByPubkey = new Map<string, number>();
		const totalPledged = -100;

		const tally = tallyVotes([], pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(0);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.quorum).toBe(0);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
	});

	it('handles single funder scenario', () => {
		const pledgesByPubkey = new Map([['alice'.padEnd(64, '0'), 100000]]);
		const totalPledged = 100000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(100000);
		expect(tally.quorum).toBe(66000); // 100000 * 0.66
		expect(tally.isApproved).toBe(true);
		expect(tally.quorumPercent).toBe(100);
	});

	it('handles tie — neither approved nor rejected, isTied is true', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 50000],
			['bob'.padEnd(64, '0'), 50000]
		]);
		const totalPledged = 100000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'reject', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(50000);
		expect(tally.rejectWeight).toBe(50000);
		// Tie: neither approve > reject nor reject > approve
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
		expect(tally.isTied).toBe(true);
		expect(tally.quorumPercent).toBe(100);
	});

	it('handles no votes with positive total pledged', () => {
		const pledgesByPubkey = new Map([['alice'.padEnd(64, '0'), 50000]]);
		const totalPledged = 50000;

		const tally = tallyVotes([], pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(0);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.quorum).toBe(33000); // 50000 * 0.66
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
		expect(tally.quorumPercent).toBe(0);
	});

	it('ignores pledger with zero pledge amount', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 0],
			['bob'.padEnd(64, '0'), 50000]
		]);
		const totalPledged = 50000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'reject', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'approve', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		// Alice's vote has 0 weight, so only Bob's approve counts
		expect(tally.approveWeight).toBe(50000);
		expect(tally.rejectWeight).toBe(0);
		expect(tally.isApproved).toBe(true);
		expect(tally.isTied).toBe(false);
	});

	it('exact tie with quorum met — isTied true, neither approved nor rejected', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 50000],
			['bob'.padEnd(64, '0'), 50000]
		]);
		const totalPledged = 100000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'reject', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(50000);
		expect(tally.rejectWeight).toBe(50000);
		expect(tally.isTied).toBe(true);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
		// Quorum is met (100% participation)
		expect(tally.quorumPercent).toBe(100);
	});

	it('exact tie with quorum NOT met — isTied true', () => {
		// 3 pledgers, only 2 vote (tied), so quorum is below threshold
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 10000],
			['bob'.padEnd(64, '0'), 10000],
			['carol'.padEnd(64, '0'), 80000]
		]);
		const totalPledged = 100000;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'reject', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(10000);
		expect(tally.rejectWeight).toBe(10000);
		expect(tally.isTied).toBe(true);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
		// Only 20% participation (20000 / 100000)
		expect(tally.quorumPercent).toBe(20);
	});

	it('near-tie (off by 1 sat) — not tied', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 50001],
			['bob'.padEnd(64, '0'), 50000]
		]);
		const totalPledged = 100001;

		const votes: Vote[] = [
			mockVote({ pubkey: 'alice'.padEnd(64, '0'), choice: 'approve', createdAt: 100 }),
			mockVote({ pubkey: 'bob'.padEnd(64, '0'), choice: 'reject', createdAt: 100 })
		];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(50001);
		expect(tally.rejectWeight).toBe(50000);
		expect(tally.isTied).toBe(false);
		// Approve wins by 1 sat but doesn't meet 66% quorum (50001 < 66000.66)
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
	});

	it('zero-zero (no votes cast) — not tied', () => {
		const pledgesByPubkey = new Map([
			['alice'.padEnd(64, '0'), 50000],
			['bob'.padEnd(64, '0'), 50000]
		]);
		const totalPledged = 100000;

		const votes: Vote[] = [];

		const tally = tallyVotes(votes, pledgesByPubkey, totalPledged);

		expect(tally.approveWeight).toBe(0);
		expect(tally.rejectWeight).toBe(0);
		// Zero-zero is NOT a tie — isTied requires actual votes
		expect(tally.isTied).toBe(false);
		expect(tally.isApproved).toBe(false);
		expect(tally.isRejected).toBe(false);
	});

	it('rejects NaN, non-finite, and non-integer totalPledgedSats', () => {
		const alice = 'alice'.padEnd(64, '0');
		const pledges = new Map([[alice, 100]]);
		const votes = [mockVote({ pubkey: alice, choice: 'approve', createdAt: 100 })];
		for (const badTotal of [Number.NaN, Number.POSITIVE_INFINITY, 100.5]) {
			const tally = tallyVotes(votes, pledges, badTotal);
			expect(tally.isApproved).toBe(false);
			expect(tally.isRejected).toBe(false);
			expect(tally.approveWeight).toBe(0);
		}
	});

	it('uses exact BigInt integer arithmetic at floating-point rounding boundaries (1914 / 2900 = 66%)', () => {
		const alice = 'alice'.padEnd(64, '0');
		const bob = 'bob'.padEnd(64, '0');
		// In IEEE-754 float, 2900 * 0.66 === 1914.0000000000002 > 1914.
		const pledges = new Map([
			[alice, 1914],
			[bob, 986]
		]);
		const votes = [mockVote({ pubkey: alice, choice: 'approve', createdAt: 100 })];
		const tally = tallyVotes(votes, pledges, 2900);
		expect(tally.isApproved).toBe(true);

		const below = tallyVotes(
			[mockVote({ pubkey: alice, choice: 'approve', createdAt: 100 })],
			new Map([
				[alice, 1913],
				[bob, 987]
			]),
			2900
		);
		expect(below.isApproved).toBe(false);
	});
});
