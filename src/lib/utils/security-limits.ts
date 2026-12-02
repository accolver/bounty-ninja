/** Client-side admission budgets; hitting a financial budget means incomplete data. */
export const SECURITY_LIMITS = {
	maxEventBytes: 512 * 1024,
	maxRelayMessageBytes: 512 * 1024 + 4096,
	maxResidentEvents: 10_000,
	maxResidentBytes: 64 * 1024 * 1024,
	maxQueryEvents: 5_000,
	maxQueryBytes: 32 * 1024 * 1024,
	maxTokenCharacters: 262_144,
	maxTokenProofs: 256,
	maxVerificationConcurrency: 4,
	maxVerificationQueue: 256,
	maxMintCacheEntries: 32,
	maxFinancialClaims: 5_000
} as const;
