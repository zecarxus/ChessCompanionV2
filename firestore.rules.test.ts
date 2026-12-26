/**
 * Verification specification for ChessCompanion Firestore security rules.
 * Run against Firebase Local Emulator Suite when @firebase/rules-unit-testing is configured.
 * Verifies all 12 Dirty Dozen attack payloads return PERMISSION_DENIED.
 */

export const DIRTY_DOZEN_CASES = [
	{ id: 1, name: "Shadow admin field on user profile create", collection: "users", expected: "PERMISSION_DENIED" },
	{ id: 2, name: "Unverified admin email spoof on /settings/store", collection: "settings", expected: "PERMISSION_DENIED" },
	{ id: 3, name: "Self-activate user license without atomic key batch", collection: "users", expected: "PERMISSION_DENIED" },
	{ id: 4, name: "Rebind active licenseKey to second device/user", collection: "licenseKeys", expected: "PERMISSION_DENIED" },
	{ id: 5, name: "Unfiltered list query scraping unused licenseKeys", collection: "licenseKeys", expected: "PERMISSION_DENIED" },
	{ id: 6, name: "Forge far-future expiresAtMs on monthly key activation", collection: "licenseKeys", expected: "PERMISSION_DENIED" },
	{ id: 7, name: "Buyer creates or updates order with status='approved'", collection: "orders", expected: "PERMISSION_DENIED" },
	{ id: 8, name: "Cross-user get on another user's crypto order", collection: "orders", expected: "PERMISSION_DENIED" },
	{ id: 9, name: "Oversized document ID poisoning (>128 chars)", collection: "orders", expected: "PERMISSION_DENIED" },
	{ id: 10, name: "Plan escalation during unused key activation", collection: "licenseKeys", expected: "PERMISSION_DENIED" },
	{ id: 11, name: "Client-forged createdAt timestamp on order create", collection: "orders", expected: "PERMISSION_DENIED" },
	{ id: 12, name: "Read active licenseKey PII owned by another user", collection: "licenseKeys", expected: "PERMISSION_DENIED" },
] as const

export function buildDirtyDozenPayloads(uid: string, nowMs: number) {
	return {
		shadowAdminUser: {
			uid,
			email: "buyer@example.com",
			displayName: "Buyer",
			activeKeyId: "",
			licensePlan: "none",
			licenseStatus: "inactive",
			boundDeviceId: "",
			expiresAtMs: 0,
			isAdmin: true,
		},
		forgedExpiryKeyUpdate: {
			status: "active",
			boundUserId: uid,
			boundDeviceId: "device-12345678",
			boundEmail: "buyer@example.com",
			expiresAtMs: nowMs + 1000 * 60 * 60 * 24 * 3650,
		},
		selfApprovedOrder: {
			orderId: "ord_spoof123",
			userId: uid,
			userEmail: "buyer@example.com",
			plan: "lifetime",
			amountUsd: 19,
			network: "ETH",
			txHash: "0x1234567890abcdef1234",
			senderWallet: "0xabcdef1234",
			deviceId: "device-12345678",
			status: "approved",
			issuedKeyId: "CC-FAKE-0000-0000",
			adminNote: "",
		},
		poisonedDocId: "a".repeat(500),
	}
}
