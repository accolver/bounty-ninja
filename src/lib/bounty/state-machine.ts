import type { NostrEvent } from 'nostr-tools';
import type { BountyStatus } from './types';
import { RETRACTION_KIND } from './kinds';

/**
 * Extract the expiration timestamp from a bounty event's 'expiration' tag.
 * Returns null if the tag is missing or malformed.
 */
function getExpiration(event: NostrEvent): number | null {
	const tag = event.tags.find((t) => t[0] === 'expiration');
	if (!tag?.[1]) return null;
	const value = parseInt(tag[1], 10);
	return Number.isNaN(value) ? null : value;
}

/**
 * Derive the current status of a bounty from its event and related events.
 *
 * Priority order (highest to lowest):
 * 1. cancelled          — if any delete events reference this bounty
 * 2. completed          — if payout events exist AND (NOT hasConsensus OR deadline passed)
 * 3. expired            — if the expiration tag is in the past AND no payouts
 * 4. releasing          — if payout events exist AND hasConsensus is true
 * 5. consensus_reached  — if hasConsensus is true AND no payouts AND not expired
 * 6. in_review          — if any solution events exist
 * 7. open               — published bounty (default for any bounty on relays)
 *
 * @param hasConsensus - Whether vote quorum (66%) has been reached for any solution.
 */
export function deriveBountyStatus(
	bountyEvent: NostrEvent,
	pledges: NostrEvent[],
	solutions: NostrEvent[],
	payouts: NostrEvent[],
	deleteEvents: NostrEvent[],
	now?: number,
	hasConsensus: boolean = false,
	retractions: NostrEvent[] = []
): BountyStatus {
	const currentTime = now ?? Math.floor(Date.now() / 1000);

	// 1a. Cancelled — creator-authored Kind 7305 bounty retraction exists
	const hasBountyRetraction = retractions.some((e) => {
		if (e.kind !== RETRACTION_KIND) return false;
		if (e.pubkey !== bountyEvent.pubkey) return false;
		const typeTag = e.tags.find((t) => t[0] === 'type');
		return typeTag?.[1] === 'bounty';
	});
	if (hasBountyRetraction) {
		return 'cancelled';
	}

	// 1b. Cancelled — creator-authored legacy Kind 5 delete events (fallback)
	if (deleteEvents.some((e) => e.pubkey === bountyEvent.pubkey)) {
		return 'cancelled';
	}

	// 2. Payout phase — completed when every pledge has been released, releasing otherwise.
	// When no pledge events are supplied (legacy summary callers), fall back to !hasConsensus.
	if (payouts.length > 0) {
		let allPledgesReleased: boolean;
		if (pledges.length > 0) {
			const requiredByPubkey = new Map<string, number>();
			for (const pledge of pledges) {
				requiredByPubkey.set(pledge.pubkey, (requiredByPubkey.get(pledge.pubkey) ?? 0) + 1);
			}
			const releasedByPubkey = new Map<string, number>();
			for (const payout of payouts) {
				releasedByPubkey.set(payout.pubkey, (releasedByPubkey.get(payout.pubkey) ?? 0) + 1);
			}
			allPledgesReleased = true;
			for (const [pubkey, required] of requiredByPubkey) {
				if ((releasedByPubkey.get(pubkey) ?? 0) < required) {
					allPledgesReleased = false;
					break;
				}
			}
		} else {
			allPledgesReleased = !hasConsensus;
		}
		return allPledgesReleased ? 'completed' : 'releasing';
	}

	// 3. Expired — expiration tag is in the past AND no payouts
	const expiration = getExpiration(bountyEvent);
	if (expiration !== null && expiration <= currentTime) {
		return 'expired';
	}

	// 4. Consensus reached — vote quorum met, no payouts yet
	if (hasConsensus) {
		return 'consensus_reached';
	}

	// 6. In review — solution events exist
	if (solutions.length > 0) {
		return 'in_review';
	}

	// 7. Open — has at least one pledge, accepting solutions
	if (pledges.length > 0) {
		return 'open';
	}

	// 8. Draft — published bounty with no pledges yet
	return 'draft';
}
