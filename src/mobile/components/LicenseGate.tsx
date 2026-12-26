import React, { useEffect, useState } from "react"
import type { User } from "firebase/auth"
import { ArrowLeft, KeyRound, Loader2, LogIn, ShieldCheck, Wallet } from "lucide-react"
import {
	normalizeKeyId,
	redeemLicenseKey,
	type LicensePlan,
	type UserProfile,
} from "../licenseService"

interface LicenseGateProps {
	user: User | null
	deviceId: string
	isAndroidBridge: boolean
	prefillKey?: string
	onSignIn: () => void
	onActivated: (profile: UserProfile) => void
	onOpenCheckout: (plan: LicensePlan) => void
	onBack: () => void
}

export const LicenseGate: React.FC<LicenseGateProps> = ({
	user,
	deviceId,
	isAndroidBridge,
	prefillKey = "",
	onSignIn,
	onActivated,
	onOpenCheckout,
	onBack,
}) => {
	const [keyInput, setKeyInput] = useState(prefillKey)
	const [submitting, setSubmitting] = useState(false)
	const [errorMsg, setErrorMsg] = useState<string | null>(null)

	useEffect(() => {
		if (prefillKey) setKeyInput(prefillKey)
	}, [prefillKey])

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		setErrorMsg(null)
		if (!user) {
			onSignIn()
			return
		}
		setSubmitting(true)
		try {
			const updatedProfile = await redeemLicenseKey(user, keyInput, deviceId)
			onActivated(updatedProfile)
		} catch (err) {
			setErrorMsg(err instanceof Error ? err.message : "Could not activate license key.")
		} finally {
			setSubmitting(false)
		}
	}

	return (
		<div className="flex min-h-[100dvh] items-center justify-center bg-[#111315] p-4 text-gray-100">
			<div className="w-full max-w-md rounded-2xl bg-[#1a1d21] p-6 ring-1 ring-white/10">
				{!isAndroidBridge && (
					<button
						type="button"
						onClick={onBack}
						className="mb-4 inline-flex items-center gap-1.5 text-xs font-medium text-gray-400 transition hover:text-white"
					>
						<ArrowLeft className="h-3.5 w-3.5" />
						Back to storefront
					</button>
				)}

				<div className="flex items-center gap-3">
					<div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
						<KeyRound className="h-5 w-5" />
					</div>
					<div>
						<h1 className="text-lg font-bold text-white">Activate ChessCompanion</h1>
						<p className="text-xs text-gray-400">
							One-time license key locked to 1 account and 1 device ID.
						</p>
					</div>
				</div>

				<div className="mt-5 rounded-xl bg-[#111315] p-3.5 text-xs ring-1 ring-white/8">
					<div className="flex items-center justify-between gap-2">
						<span className="text-gray-400">
							{isAndroidBridge ? "Android Device ID" : "Browser Device ID"}
						</span>
						<span className="truncate font-mono text-gray-200">{deviceId}</span>
					</div>
					{user && (
						<div className="mt-2 flex items-center justify-between gap-2 border-t border-white/8 pt-2">
							<span className="text-gray-400">Signed in as</span>
							<span className="truncate font-mono text-emerald-400">{user.email}</span>
						</div>
					)}
				</div>

				{!user ? (
					<div className="mt-5 space-y-3">
						<button
							type="button"
							onClick={onSignIn}
							className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 active:scale-[0.98]"
						>
							<LogIn className="h-4 w-4" />
							Sign in with Google
						</button>
						<p className="text-center text-xs text-gray-500">
							Sign in first so your key binds permanently to your verified ID.
						</p>
					</div>
				) : (
					<form onSubmit={handleSubmit} className="mt-5 space-y-3">
						<div>
							<label htmlFor="licenseKey" className="text-xs font-medium text-gray-300">
								License key
							</label>
							<input
								id="licenseKey"
								type="text"
								required
								autoComplete="off"
								value={keyInput}
								onChange={(e) => {
									setKeyInput(normalizeKeyId(e.target.value))
									setErrorMsg(null)
								}}
								placeholder="CC-XXXX-XXXX-XXXX"
								className="mt-1.5 min-h-[48px] w-full rounded-xl bg-[#111315] px-3.5 text-center font-mono text-sm font-semibold tracking-wider text-white placeholder:text-gray-600 ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
							/>
						</div>

						{errorMsg && (
							<p className="rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300 ring-1 ring-red-500/25">
								{errorMsg}
							</p>
						)}

						<button
							type="submit"
							disabled={submitting || keyInput.length < 8}
							className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 disabled:opacity-50"
						>
							{submitting ? (
								<>
									<Loader2 className="h-4 w-4 animate-spin" />
									Activating...
								</>
							) : (
								<>
									<ShieldCheck className="h-4 w-4" />
									Bind Key &amp; Unlock
								</>
							)}
						</button>
					</form>
				)}

				<div className="mt-5 border-t border-white/8 pt-4 text-center">
					<button
						type="button"
						onClick={() => onOpenCheckout("yearly")}
						className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-400 transition hover:text-emerald-300"
					>
						<Wallet className="h-3.5 w-3.5" />
						Need a key? Buy with crypto
					</button>
				</div>
			</div>
		</div>
	)
}
