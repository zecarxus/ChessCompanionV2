import type { User } from "firebase/auth"
import {
	collection,
	doc,
	getDoc,
	getDocs,
	limit,
	orderBy,
	query,
	serverTimestamp,
	setDoc,
	updateDoc,
	where,
	writeBatch,
} from "firebase/firestore"
import {
	ADMIN_EMAIL,
	db,
	handleFirestoreError,
	isSafeHttpsUrl,
	OperationType,
} from "./firebase"

export type LicensePlan = "monthly" | "yearly" | "lifetime"
export type LicenseStatus = "inactive" | "active" | "revoked"
export type KeyStatus = "unused" | "active" | "revoked"
export type OrderStatus = "pending" | "approved" | "rejected"
export type CryptoNetwork =
	| "USDT_TRC20"
	| "USDT_ERC20"
	| "USDC_POLYGON"
	| "ETH"
	| "SOL"
	| "BTC"

export interface StoreSettings {
	brandName: string
	monthlyPriceUsd: number
	lifetimePriceUsd: number
	monthlyPriceInr: number
	yearlyPriceInr: number
	walletEvm: string
	walletSol: string
	walletBtc: string
	walletTron: string
	qrImageUrl: string
	apkDownloadUrl: string
	appPortalUrl: string
	supportEmail: string
}

export interface UserProfile {
	uid: string
	email: string
	displayName: string
	activeKeyId: string
	licensePlan: "none" | LicensePlan
	licenseStatus: LicenseStatus
	boundDeviceId: string
	expiresAtMs: number
}

export interface CryptoOrder {
	orderId: string
	userId: string
	userEmail: string
	plan: LicensePlan
	amountUsd: number
	network: CryptoNetwork
	txHash: string
	senderWallet: string
	deviceId: string
	status: OrderStatus
	issuedKeyId: string
	adminNote: string
	createdAtMs: number
}

export interface LicenseKeyRecord {
	keyId: string
	plan: LicensePlan
	status: KeyStatus
	durationDays: number
	orderId: string
	boundUserId: string
	boundDeviceId: string
	boundEmail: string
	createdBy: string
	expiresAtMs: number
	createdAtMs: number
	activatedAtMs: number | null
}

export interface NetworkOption {
	id: CryptoNetwork
	label: string
	shortLabel: string
	walletField: "walletEvm" | "walletSol" | "walletBtc" | "walletTron"
	tokenSymbol: string
	feeNote: string
	approxPerUsd: number
}

export const NETWORK_OPTIONS: NetworkOption[] = [
	{
		id: "USDT_TRC20",
		label: "USDT (TRON · TRC-20)",
		shortLabel: "USDT TRC-20",
		walletField: "walletTron",
		tokenSymbol: "USDT",
		feeNote: "Lowest transfer fee (~$1)",
		approxPerUsd: 1,
	},
	{
		id: "USDC_POLYGON",
		label: "USDC (Polygon · EVM)",
		shortLabel: "USDC Polygon",
		walletField: "walletEvm",
		tokenSymbol: "USDC",
		feeNote: "Near-zero fee · WalletVerse / Brave",
		approxPerUsd: 1,
	},
	{
		id: "USDT_ERC20",
		label: "USDT (Ethereum · ERC-20)",
		shortLabel: "USDT ERC-20",
		walletField: "walletEvm",
		tokenSymbol: "USDT",
		feeNote: "WalletVerse / Brave EVM address",
		approxPerUsd: 1,
	},
	{
		id: "ETH",
		label: "Ethereum (ETH Mainnet)",
		shortLabel: "ETH",
		walletField: "walletEvm",
		tokenSymbol: "ETH",
		feeNote: "WalletVerse / Brave EVM address",
		approxPerUsd: 1 / 3200,
	},
	{
		id: "SOL",
		label: "Solana (SOL)",
		shortLabel: "SOL",
		walletField: "walletSol",
		tokenSymbol: "SOL",
		feeNote: "Fast & low fee",
		approxPerUsd: 1 / 180,
	},
	{
		id: "BTC",
		label: "Bitcoin (BTC)",
		shortLabel: "BTC",
		walletField: "walletBtc",
		tokenSymbol: "BTC",
		feeNote: "Standard BTC network",
		approxPerUsd: 1 / 95000,
	},
]

export const DEFAULT_STORE_SETTINGS: StoreSettings = {
	brandName: "ChessCompanion",
	monthlyPriceUsd: 4.99,
	lifetimePriceUsd: 9.99,
	monthlyPriceInr: 499,
	yearlyPriceInr: 999,
	walletEvm: "",
	walletSol: "",
	walletBtc: "",
	walletTron: "",
	qrImageUrl: "",
	apkDownloadUrl: "",
	appPortalUrl: "",
	supportEmail: ADMIN_EMAIL,
}

const KEY_ID_REGEX = /^[A-Z0-9][A-Z0-9-]{7,63}$/
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

export function normalizeKeyId(raw: string): string {
	return raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "")
}

export function isValidKeyFormat(keyId: string): boolean {
	return KEY_ID_REGEX.test(keyId)
}

export function generateLicenseKeyCode(): string {
	const bytes = new Uint8Array(12)
	crypto.getRandomValues(bytes)
	const chars = Array.from(bytes, (b) => KEY_ALPHABET[b % KEY_ALPHABET.length])
	return `CC-${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8, 12).join("")}`
}

export function generateOrderId(): string {
	const bytes = new Uint8Array(6)
	crypto.getRandomValues(bytes)
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
	return `ord-${Date.now().toString(36)}-${hex}`
}

export function isAdminUser(user: User | null): boolean {
	if (!user) return false
	return Boolean(user.emailVerified && user.email?.toLowerCase() === ADMIN_EMAIL)
}

export async function checkIsAdmin(user: User | null): Promise<boolean> {
	if (!user || !user.emailVerified) return false
	if (user.email?.toLowerCase() === ADMIN_EMAIL) return true
	try {
		const snap = await getDoc(doc(db, "admins", user.uid))
		return snap.exists()
	} catch {
		return false
	}
}

export function isLicenseCurrentlyValid(profile: UserProfile | null): boolean {
	if (!profile || profile.licenseStatus !== "active" || !profile.activeKeyId) return false
	if (profile.licensePlan === "lifetime" && profile.expiresAtMs === 0) return true
	if (profile.licensePlan === "monthly" || profile.licensePlan === "yearly") {
		return profile.expiresAtMs > Date.now()
	}
	return false
}

export function formatPlanLabel(plan: LicensePlan | "none"): string {
	if (plan === "yearly") return "Yearly Access"
	if (plan === "lifetime") return "Lifetime Pro"
	if (plan === "monthly") return "Monthly Pass"
	return "Free"
}

function normalizePlan(raw: unknown): LicensePlan {
	if (raw === "monthly") return "monthly"
	if (raw === "yearly") return "yearly"
	return "lifetime"
}

function roundUsd(value: unknown, fallback: number, max: number): number {
	const num = Number(value)
	if (!Number.isFinite(num) || num < 1) return fallback
	return Math.min(max, Math.round(num * 100) / 100)
}

export function formatCryptoEstimate(amountUsd: number, option: NetworkOption): string {
	const raw = amountUsd * option.approxPerUsd
	if (option.tokenSymbol === "USDT" || option.tokenSymbol === "USDC") {
		return `${amountUsd.toFixed(2)} ${option.tokenSymbol}`
	}
	if (option.tokenSymbol === "BTC") return `~${raw.toFixed(5)} BTC`
	if (option.tokenSymbol === "ETH") return `~${raw.toFixed(4)} ETH`
	return `~${raw.toFixed(3)} ${option.tokenSymbol}`
}

export function getExplorerUrl(network: CryptoNetwork, txHash: string): string | null {
	const safeHash = txHash.trim()
	if (!/^[a-zA-Z0-9]+$/.test(safeHash) || safeHash.length < 10) return null
	switch (network) {
		case "ETH":
		case "USDT_ERC20":
			return `https://etherscan.io/tx/${safeHash}`
		case "USDC_POLYGON":
			return `https://polygonscan.com/tx/${safeHash}`
		case "USDT_TRC20":
			return `https://tronscan.org/#/transaction/${safeHash}`
		case "SOL":
			return `https://solscan.io/tx/${safeHash}`
		case "BTC":
			return `https://mempool.space/tx/${safeHash}`
		default:
			return null
	}
}

function tsToMs(value: unknown): number {
	if (value && typeof value === "object" && "toMillis" in value && typeof (value as { toMillis: () => number }).toMillis === "function") {
		return (value as { toMillis: () => number }).toMillis()
	}
	return 0
}

export function notifyAndroidActivated(payload: {
	keyId: string
	uid: string
	plan: LicensePlan
	deviceId: string
	expiresAtMs: number
}): void {
	try {
		const bridge = (window as unknown as {
			ChessCompanionLicense?: {
				onLicenseActivated?: (json: string) => void
			}
		}).ChessCompanionLicense
		bridge?.onLicenseActivated?.(JSON.stringify(payload))
	} catch {
		// Ignore when running outside Android WebView
	}
}

export async function loadStoreSettings(): Promise<StoreSettings> {
	const path = "settings/store"
	try {
		const snap = await getDoc(doc(db, "settings", "store"))
		if (!snap.exists()) return DEFAULT_STORE_SETTINGS
		const d = snap.data()
		return {
			brandName: typeof d.brandName === "string" && d.brandName ? d.brandName : DEFAULT_STORE_SETTINGS.brandName,
			monthlyPriceUsd: typeof d.monthlyPriceUsd === "number" ? d.monthlyPriceUsd : DEFAULT_STORE_SETTINGS.monthlyPriceUsd,
			lifetimePriceUsd: typeof d.lifetimePriceUsd === "number" ? d.lifetimePriceUsd : DEFAULT_STORE_SETTINGS.lifetimePriceUsd,
			monthlyPriceInr: typeof d.monthlyPriceInr === "number" ? d.monthlyPriceInr : DEFAULT_STORE_SETTINGS.monthlyPriceInr,
			yearlyPriceInr: typeof d.yearlyPriceInr === "number" ? d.yearlyPriceInr : DEFAULT_STORE_SETTINGS.yearlyPriceInr,
			walletEvm: typeof d.walletEvm === "string" ? d.walletEvm : "",
			walletSol: typeof d.walletSol === "string" ? d.walletSol : "",
			walletBtc: typeof d.walletBtc === "string" ? d.walletBtc : "",
			walletTron: typeof d.walletTron === "string" ? d.walletTron : "",
			qrImageUrl: typeof d.qrImageUrl === "string" && isSafeHttpsUrl(d.qrImageUrl) ? d.qrImageUrl : "",
			apkDownloadUrl: typeof d.apkDownloadUrl === "string" && isSafeHttpsUrl(d.apkDownloadUrl) ? d.apkDownloadUrl : "",
			appPortalUrl: typeof d.appPortalUrl === "string" && isSafeHttpsUrl(d.appPortalUrl) ? d.appPortalUrl : "",
			supportEmail: typeof d.supportEmail === "string" ? d.supportEmail : ADMIN_EMAIL,
		}
	} catch (error) {
		handleFirestoreError(error, OperationType.GET, path)
	}
}

export async function saveStoreSettings(adminUser: User, settings: StoreSettings): Promise<void> {
	const path = "settings/store"
	if (!isSafeHttpsUrl(settings.qrImageUrl) || !isSafeHttpsUrl(settings.apkDownloadUrl) || !isSafeHttpsUrl(settings.appPortalUrl)) {
		throw new Error("All URLs must start with https:// or be left empty.")
	}
	const payload = {
		brandName: settings.brandName.trim().slice(0, 64) || "ChessCompanion",
		monthlyPriceUsd: roundUsd(settings.monthlyPriceUsd, 4.99, 999),
		lifetimePriceUsd: roundUsd(settings.lifetimePriceUsd, 9.99, 2999),
		monthlyPriceInr: Math.min(99999, Math.max(1, Math.round(Number(settings.monthlyPriceInr) || 499))),
		yearlyPriceInr: Math.min(299999, Math.max(1, Math.round(Number(settings.yearlyPriceInr) || 999))),
		walletEvm: settings.walletEvm.trim().slice(0, 128),
		walletSol: settings.walletSol.trim().slice(0, 128),
		walletBtc: settings.walletBtc.trim().slice(0, 128),
		walletTron: settings.walletTron.trim().slice(0, 128),
		qrImageUrl: settings.qrImageUrl.trim().slice(0, 512),
		apkDownloadUrl: settings.apkDownloadUrl.trim().slice(0, 512),
		appPortalUrl: settings.appPortalUrl.trim().slice(0, 512),
		supportEmail: settings.supportEmail.trim().slice(0, 128),
		updatedAt: serverTimestamp(),
		updatedBy: adminUser.uid,
	}
	try {
		await setDoc(doc(db, "settings", "store"), payload)
	} catch (error) {
		handleFirestoreError(error, OperationType.WRITE, path)
	}
}

export async function loadOrCreateUserProfile(user: User): Promise<UserProfile> {
	const path = `users/${user.uid}`
	const ref = doc(db, "users", user.uid)
	try {
		const snap = await getDoc(ref)
		if (snap.exists()) {
			const d = snap.data()
			return {
				uid: user.uid,
				email: typeof d.email === "string" ? d.email : user.email ?? "",
				displayName: typeof d.displayName === "string" ? d.displayName : user.displayName ?? "",
				activeKeyId: typeof d.activeKeyId === "string" ? d.activeKeyId : "",
				licensePlan:
					d.licensePlan === "monthly" || d.licensePlan === "yearly" || d.licensePlan === "lifetime"
						? d.licensePlan
						: "none",
				licenseStatus: d.licenseStatus === "active" || d.licenseStatus === "revoked" ? d.licenseStatus : "inactive",
				boundDeviceId: typeof d.boundDeviceId === "string" ? d.boundDeviceId : "",
				expiresAtMs: typeof d.expiresAtMs === "number" ? d.expiresAtMs : 0,
			}
		}
		const fresh = {
			uid: user.uid,
			email: (user.email ?? "").slice(0, 160),
			displayName: (user.displayName ?? "").slice(0, 120),
			activeKeyId: "",
			licensePlan: "none" as const,
			licenseStatus: "inactive" as const,
			boundDeviceId: "",
			expiresAtMs: 0,
			createdAt: serverTimestamp(),
			updatedAt: serverTimestamp(),
		}
		await setDoc(ref, fresh)
		return {
			uid: fresh.uid,
			email: fresh.email,
			displayName: fresh.displayName,
			activeKeyId: "",
			licensePlan: "none",
			licenseStatus: "inactive",
			boundDeviceId: "",
			expiresAtMs: 0,
		}
	} catch (error) {
		handleFirestoreError(error, OperationType.WRITE, path)
	}
}

export async function submitCryptoOrder(params: {
	user: User
	plan: LicensePlan
	amountUsd: number
	network: CryptoNetwork
	txHash: string
	senderWallet: string
	deviceId: string
}): Promise<CryptoOrder> {
	const txHash = params.txHash.trim().slice(0, 160)
	const senderWallet = params.senderWallet.trim().slice(0, 160)
	if (txHash.length < 10) {
		throw new Error("Enter a valid transaction hash / signature (at least 10 characters).")
	}
	if (senderWallet.length < 4) {
		throw new Error("Enter your sending wallet address or label.")
	}
	if (params.deviceId.length < 8) {
		throw new Error("Missing valid device ID.")
	}
	const orderId = generateOrderId()
	const path = `orders/${orderId}`
	const orderDoc = {
		orderId,
		userId: params.user.uid,
		userEmail: (params.user.email ?? "").slice(0, 160),
		plan: params.plan,
		amountUsd: roundUsd(params.amountUsd, 9.99, 2999),
		network: params.network,
		txHash,
		senderWallet,
		deviceId: params.deviceId,
		status: "pending" as const,
		issuedKeyId: "",
		adminNote: "",
		createdAt: serverTimestamp(),
		updatedAt: serverTimestamp(),
	}
	try {
		await setDoc(doc(db, "orders", orderId), orderDoc)
		return {
			orderId,
			userId: orderDoc.userId,
			userEmail: orderDoc.userEmail,
			plan: orderDoc.plan,
			amountUsd: orderDoc.amountUsd,
			network: orderDoc.network,
			txHash,
			senderWallet,
			deviceId: orderDoc.deviceId,
			status: "pending",
			issuedKeyId: "",
			adminNote: "",
			createdAtMs: Date.now(),
		}
	} catch (error) {
		handleFirestoreError(error, OperationType.CREATE, path)
	}
}

export async function listMyOrders(uid: string): Promise<CryptoOrder[]> {
	const path = "orders"
	try {
		const q = query(
			collection(db, path),
			where("userId", "==", uid),
			orderBy("createdAt", "desc"),
			limit(30),
		)
		const snap = await getDocs(q)
		return snap.docs.map((docSnap) => {
			const d = docSnap.data()
			return {
				orderId: docSnap.id,
				userId: String(d.userId ?? ""),
				userEmail: String(d.userEmail ?? ""),
				plan: normalizePlan(d.plan),
				amountUsd: Number(d.amountUsd ?? 0),
				network: d.network as CryptoNetwork,
				txHash: String(d.txHash ?? ""),
				senderWallet: String(d.senderWallet ?? ""),
				deviceId: String(d.deviceId ?? ""),
				status: d.status === "approved" || d.status === "rejected" ? d.status : "pending",
				issuedKeyId: String(d.issuedKeyId ?? ""),
				adminNote: String(d.adminNote ?? ""),
				createdAtMs: tsToMs(d.createdAt),
			}
		})
	} catch (error) {
		// Fallback without composite index if Firestore index is still building
		if (error instanceof Error && error.message.toLowerCase().includes("index")) {
			try {
				const fallbackQ = query(collection(db, path), where("userId", "==", uid), limit(30))
				const snap = await getDocs(fallbackQ)
				return snap.docs
					.map((docSnap) => {
						const d = docSnap.data()
						return {
							orderId: docSnap.id,
							userId: String(d.userId ?? ""),
							userEmail: String(d.userEmail ?? ""),
							plan: normalizePlan(d.plan),
							amountUsd: Number(d.amountUsd ?? 0),
							network: d.network as CryptoNetwork,
							txHash: String(d.txHash ?? ""),
							senderWallet: String(d.senderWallet ?? ""),
							deviceId: String(d.deviceId ?? ""),
							status: (d.status === "approved" || d.status === "rejected" ? d.status : "pending") as OrderStatus,
							issuedKeyId: String(d.issuedKeyId ?? ""),
							adminNote: String(d.adminNote ?? ""),
							createdAtMs: tsToMs(d.createdAt),
						}
					})
					.sort((a, b) => b.createdAtMs - a.createdAtMs)
			} catch (fallbackErr) {
				handleFirestoreError(fallbackErr, OperationType.LIST, path)
			}
		}
		handleFirestoreError(error, OperationType.LIST, path)
	}
}

export async function redeemLicenseKey(
	user: User,
	rawKey: string,
	deviceId: string,
): Promise<UserProfile> {
	const keyId = normalizeKeyId(rawKey)
	if (!isValidKeyFormat(keyId)) {
		throw new Error("Invalid key format. Keys look like CC-XXXX-XXXX-XXXX.")
	}
	if (deviceId.length < 8) {
		throw new Error("Device ID could not be generated. Please reload and try again.")
	}

	const keyRef = doc(db, "licenseKeys", keyId)
	const userRef = doc(db, "users", user.uid)

	let keySnap
	try {
		keySnap = await getDoc(keyRef)
	} catch (error) {
		// Permission denied occurs if key is already bound to someone else
		throw new Error("This license key is already activated on another account, or you don't have access to it.")
	}

	if (!keySnap.exists()) {
		throw new Error("License key not found. Double-check the characters and try again.")
	}

	const k = keySnap.data()
	const plan: LicensePlan = normalizePlan(k.plan)
	const durationDays = Number(k.durationDays ?? 0)

	// Already bound to THIS user? Allow re-sync only if same deviceId!
	if (k.status === "active") {
		if (k.boundUserId !== user.uid) {
			throw new Error("This key is already bound to another account.")
		}
		if (k.boundDeviceId && k.boundDeviceId !== deviceId) {
			throw new Error(`This key is locked to another device (${String(k.boundDeviceId).slice(0, 12)}...). Contact support to reset.`)
		}
		const existingExpires = Number(k.expiresAtMs ?? 0)
		if ((plan === "monthly" || plan === "yearly") && existingExpires <= Date.now()) {
			throw new Error(`This ${plan === "yearly" ? "yearly" : "30-day"} license key has expired.`)
		}
		const syncedProfile: UserProfile = {
			uid: user.uid,
			email: user.email ?? "",
			displayName: user.displayName ?? "",
			activeKeyId: keyId,
			licensePlan: plan,
			licenseStatus: "active",
			boundDeviceId: deviceId,
			expiresAtMs: existingExpires,
		}
		notifyAndroidActivated({
			keyId,
			uid: user.uid,
			plan,
			deviceId,
			expiresAtMs: existingExpires,
		})
		return syncedProfile
	}

	if (k.status === "revoked") {
		throw new Error("This license key has been revoked.")
	}

	const expiresAtMs = plan === "lifetime" ? 0 : Date.now() + Math.max(1, durationDays) * 86400000
	const userSnap = await getDoc(userRef)

	const batch = writeBatch(db)
	batch.update(keyRef, {
		status: "active",
		boundUserId: user.uid,
		boundDeviceId: deviceId,
		boundEmail: (user.email ?? "").slice(0, 160),
		activatedAt: serverTimestamp(),
		expiresAtMs,
		updatedAt: serverTimestamp(),
	})

	if (userSnap.exists()) {
		batch.update(userRef, {
			displayName: (user.displayName ?? "").slice(0, 120),
			activeKeyId: keyId,
			licensePlan: plan,
			licenseStatus: "active",
			boundDeviceId: deviceId,
			expiresAtMs,
			updatedAt: serverTimestamp(),
		})
	} else {
		batch.set(userRef, {
			uid: user.uid,
			email: (user.email ?? "").slice(0, 160),
			displayName: (user.displayName ?? "").slice(0, 120),
			activeKeyId: keyId,
			licensePlan: plan,
			licenseStatus: "active",
			boundDeviceId: deviceId,
			expiresAtMs,
			createdAt: serverTimestamp(),
			updatedAt: serverTimestamp(),
		})
	}

	try {
		await batch.commit()
	} catch (error) {
		handleFirestoreError(error, OperationType.WRITE, `licenseKeys/${keyId}`)
	}

	const profile: UserProfile = {
		uid: user.uid,
		email: user.email ?? "",
		displayName: user.displayName ?? "",
		activeKeyId: keyId,
		licensePlan: plan,
		licenseStatus: "active",
		boundDeviceId: deviceId,
		expiresAtMs,
	}
	notifyAndroidActivated({ keyId, uid: user.uid, plan, deviceId, expiresAtMs })
	return profile
}

export async function listAllOrders(): Promise<CryptoOrder[]> {
	const path = "orders"
	try {
		const q = query(collection(db, path), orderBy("createdAt", "desc"), limit(100))
		const snap = await getDocs(q)
		return snap.docs.map((docSnap) => {
			const d = docSnap.data()
			return {
				orderId: docSnap.id,
				userId: String(d.userId ?? ""),
				userEmail: String(d.userEmail ?? ""),
				plan: normalizePlan(d.plan),
				amountUsd: Number(d.amountUsd ?? 0),
				network: d.network as CryptoNetwork,
				txHash: String(d.txHash ?? ""),
				senderWallet: String(d.senderWallet ?? ""),
				deviceId: String(d.deviceId ?? ""),
				status: d.status === "approved" || d.status === "rejected" ? d.status : "pending",
				issuedKeyId: String(d.issuedKeyId ?? ""),
				adminNote: String(d.adminNote ?? ""),
				createdAtMs: tsToMs(d.createdAt),
			}
		})
	} catch (error) {
		handleFirestoreError(error, OperationType.LIST, path)
	}
}

export async function listAllLicenseKeys(): Promise<LicenseKeyRecord[]> {
	const path = "licenseKeys"
	try {
		const q = query(collection(db, path), orderBy("createdAt", "desc"), limit(100))
		const snap = await getDocs(q)
		return snap.docs.map((docSnap) => {
			const d = docSnap.data()
			return {
				keyId: docSnap.id,
				plan: normalizePlan(d.plan),
				status: d.status === "active" || d.status === "revoked" ? d.status : "unused",
				durationDays: Number(d.durationDays ?? 0),
				orderId: String(d.orderId ?? ""),
				boundUserId: String(d.boundUserId ?? ""),
				boundDeviceId: String(d.boundDeviceId ?? ""),
				boundEmail: String(d.boundEmail ?? ""),
				createdBy: String(d.createdBy ?? ""),
				expiresAtMs: Number(d.expiresAtMs ?? 0),
				createdAtMs: tsToMs(d.createdAt),
				activatedAtMs: d.activatedAt ? tsToMs(d.activatedAt) : null,
			}
		})
	} catch (error) {
		handleFirestoreError(error, OperationType.LIST, path)
	}
}

export async function approveOrderAndIssueKey(
	adminUser: User,
	order: CryptoOrder,
	adminNote: string,
): Promise<string> {
	const keyId = generateLicenseKeyCode()
	const durationDays = order.plan === "lifetime" ? 0 : order.plan === "yearly" ? 365 : 30
	const batch = writeBatch(db)
	batch.set(doc(db, "licenseKeys", keyId), {
		keyId,
		plan: order.plan,
		status: "unused",
		durationDays,
		orderId: order.orderId,
		boundUserId: "",
		boundDeviceId: "",
		boundEmail: "",
		createdBy: adminUser.uid,
		createdAt: serverTimestamp(),
		activatedAt: null,
		expiresAtMs: 0,
		updatedAt: serverTimestamp(),
	})
	batch.update(doc(db, "orders", order.orderId), {
		status: "approved",
		issuedKeyId: keyId,
		adminNote: adminNote.trim().slice(0, 300),
		updatedAt: serverTimestamp(),
	})
	try {
		await batch.commit()
		return keyId
	} catch (error) {
		handleFirestoreError(error, OperationType.WRITE, `orders/${order.orderId}`)
	}
}

export async function rejectOrder(orderId: string, adminNote: string): Promise<void> {
	const path = `orders/${orderId}`
	try {
		await updateDoc(doc(db, "orders", orderId), {
			status: "rejected",
			adminNote: adminNote.trim().slice(0, 300),
			updatedAt: serverTimestamp(),
		})
	} catch (error) {
		handleFirestoreError(error, OperationType.UPDATE, path)
	}
}

export async function createManualLicenseKey(
	adminUser: User,
	plan: LicensePlan,
	durationDays?: number,
): Promise<string> {
	const keyId = generateLicenseKeyCode()
	const path = `licenseKeys/${keyId}`
	const resolvedDays =
		plan === "lifetime"
			? 0
			: Math.min(
					3650,
					Math.max(1, Math.round(durationDays ?? (plan === "yearly" ? 365 : 30))),
				)
	try {
		await setDoc(doc(db, "licenseKeys", keyId), {
			keyId,
			plan,
			status: "unused",
			durationDays: resolvedDays,
			orderId: "",
			boundUserId: "",
			boundDeviceId: "",
			boundEmail: "",
			createdBy: adminUser.uid,
			createdAt: serverTimestamp(),
			activatedAt: null,
			expiresAtMs: 0,
			updatedAt: serverTimestamp(),
		})
		return keyId
	} catch (error) {
		handleFirestoreError(error, OperationType.CREATE, path)
	}
}

export async function revokeLicenseKey(keyId: string): Promise<void> {
	const path = `licenseKeys/${keyId}`
	try {
		await updateDoc(doc(db, "licenseKeys", keyId), {
			status: "revoked",
			updatedAt: serverTimestamp(),
		})
	} catch (error) {
		handleFirestoreError(error, OperationType.UPDATE, path)
	}
}

export async function resetLicenseKeyBinding(keyId: string): Promise<void> {
	const path = `licenseKeys/${keyId}`
	try {
		await updateDoc(doc(db, "licenseKeys", keyId), {
			status: "unused",
			boundUserId: "",
			boundDeviceId: "",
			boundEmail: "",
			activatedAt: null,
			expiresAtMs: 0,
			updatedAt: serverTimestamp(),
		})
	} catch (error) {
		handleFirestoreError(error, OperationType.UPDATE, path)
	}
}
