import { storageKey } from '$lib/config';

const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/i;

let activeSettingsPubkey: string | null = null;

/** Track the currently authenticated pubkey for account-scoped browser settings. */
export function setActiveSettingsPubkey(pubkey: string | null): void {
	activeSettingsPubkey = pubkey && HEX_PUBKEY_RE.test(pubkey) ? pubkey.toLowerCase() : null;
}

export function getActiveSettingsPubkey(): string | null {
	return activeSettingsPubkey;
}

/** Return the localStorage key for account-scoped settings, or null when signed out. */
export function getScopedSettingsKey(pubkey: string | null = activeSettingsPubkey): string | null {
	if (!pubkey || !HEX_PUBKEY_RE.test(pubkey)) return null;
	return storageKey(`settings:${pubkey.toLowerCase()}`);
}
