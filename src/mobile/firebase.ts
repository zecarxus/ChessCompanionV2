import { initializeApp } from "firebase/app"
import { getAuth, GoogleAuthProvider } from "firebase/auth"
import { doc, getDocFromServer, getFirestore } from "firebase/firestore"
import firebaseConfig from "../../firebase-applet-config.json"

export const ADMIN_EMAIL = "playzcurse@gmail.com"
export const FIREBASE_DATABASE_ID = firebaseConfig.firestoreDatabaseId
export const FIREBASE_PROJECT_ID = firebaseConfig.projectId

const app = initializeApp(firebaseConfig)
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId)
export const auth = getAuth(app)
export const googleProvider = new GoogleAuthProvider()

googleProvider.setCustomParameters({ prompt: "select_account" })

export enum OperationType {
	CREATE = "create",
	UPDATE = "update",
	DELETE = "delete",
	LIST = "list",
	GET = "get",
	WRITE = "write",
}

export interface FirestoreErrorInfo {
	error: string
	operationType: OperationType
	path: string | null
	authInfo: {
		userId?: string | null
		email?: string | null
		emailVerified?: boolean | null
		isAnonymous?: boolean | null
		tenantId?: string | null
		providerInfo?: {
			providerId?: string | null
			email?: string | null
		}[]
	}
}

export function handleFirestoreError(
	error: unknown,
	operationType: OperationType,
	path: string | null,
): never {
	const errInfo: FirestoreErrorInfo = {
		error: error instanceof Error ? error.message : String(error),
		authInfo: {
			userId: auth.currentUser?.uid,
			email: auth.currentUser?.email,
			emailVerified: auth.currentUser?.emailVerified,
			isAnonymous: auth.currentUser?.isAnonymous,
			tenantId: auth.currentUser?.tenantId,
			providerInfo:
				auth.currentUser?.providerData?.map((provider) => ({
					providerId: provider.providerId,
					email: provider.email,
				})) || [],
		},
		operationType,
		path,
	}
	console.error("Firestore Error: ", JSON.stringify(errInfo))
	throw new Error(JSON.stringify(errInfo))
}

export async function testConnection(): Promise<void> {
	try {
		await getDocFromServer(doc(db, "test", "connection"))
	} catch (error) {
		if (error instanceof Error && error.message.includes("the client is offline")) {
			console.error("Please check your Firebase configuration.")
		}
	}
}

testConnection()

const DEVICE_STORAGE_KEY = "cc-device-id-v1"
const DEVICE_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/

export function sanitizeDeviceId(raw: string | null | undefined): string | null {
	if (!raw) return null
	const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "")
	return DEVICE_ID_REGEX.test(cleaned) ? cleaned : null
}

export function getExternalAndroidDeviceId(): string | null {
	if (typeof window === "undefined") return null
	const params = new URLSearchParams(window.location.search)
	return sanitizeDeviceId(params.get("deviceId"))
}

export function getOrCreateDeviceId(): string {
	const androidId = getExternalAndroidDeviceId()
	if (androidId) return androidId

	try {
		const existing = sanitizeDeviceId(localStorage.getItem(DEVICE_STORAGE_KEY))
		if (existing) return existing
	} catch {
		// Ignore storage restrictions
	}

	const randomPart =
		typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
			? crypto.randomUUID().replace(/-/g, "").slice(0, 20)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
	const generated = `web-${randomPart}`

	try {
		localStorage.setItem(DEVICE_STORAGE_KEY, generated)
	} catch {
		// Ignore storage restrictions
	}
	return generated
}

export function isSafeHttpsUrl(value: string): boolean {
	const trimmed = value.trim()
	if (!trimmed) return true
	try {
		const parsed = new URL(trimmed)
		return parsed.protocol === "https:"
	} catch {
		return false
	}
}
