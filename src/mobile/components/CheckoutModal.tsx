import React, { useEffect, useMemo, useState } from "react"
import type { User } from "firebase/auth"
import QRCode from "qrcode"
import {
	Check,
	Copy,
	ExternalLink,
	KeyRound,
	Loader2,
	LogIn,
	Wallet,
	X,
} from "lucide-react"
import {
	formatCryptoEstimate,
	formatPlanLabel,
	getExplorerUrl,
	listMyOrders,
	NETWORK_OPTIONS,
	submitCryptoOrder,
	type CryptoNetwork,
	type CryptoOrder,
	type LicensePlan,
	type StoreSettings,
} from "../licenseService"

interface CheckoutModalProps {
	open: boolean
	initialPlan: LicensePlan
	settings: StoreSettings
	user: User | null
	deviceId: string
	onClose: () => void
	onSignIn: () => void
	onUseKey: (keyId: string) => void
	onToast: (msg: string) => void
}

export const CheckoutModal: React.FC<CheckoutModalProps> = ({
	open,
	initialPlan,
	settings,
	user,
	deviceId,
	onClose,
	onSignIn,
	onUseKey,
	onToast,
}) => {
	const [plan, setPlan] = useState<LicensePlan>(initialPlan)
	const [network, setNetwork] = useState<CryptoNetwork>("USDC_POLYGON")
	const [qrDataUrl, setQrDataUrl] = useState<string>("")
	const [txHash, setTxHash] = useState("")
	const [senderWallet, setSenderWallet] = useState("")
	const [submitting, setSubmitting] = useState(false)
	const [formError, setFormError] = useState<string | null>(null)
	const [orders, setOrders] = useState<CryptoOrder[]>([])
	const [loadingOrders, setLoadingOrders] = useState(false)
	const [copiedField, setCopiedField] = useState<string | null>(null)

	useEffect(() => {
		setPlan(initialPlan)
	}, [initialPlan])

	const selectedOption = useMemo(
		() => NETWORK_OPTIONS.find((n) => n.id === network) ?? NETWORK_OPTIONS[0],
		[network],
	)

	const amountUsd = plan === "monthly" ? settings.monthlyPriceUsd : settings.lifetimePriceUsd
	const amountInr = plan === "monthly" ? settings.monthlyPriceInr : settings.yearlyPriceInr
	const receivingAddress = settings[selectedOption.walletField].trim()
	const cryptoAmount = formatCryptoEstimate(amountUsd, selectedOption)

	// Generate dynamic QR from configured WalletVerse/Brave Wallet address
	useEffect(() => {
		let active = true
		if (!receivingAddress) {
			setQrDataUrl("")
			return
		}
		QRCode.toDataURL(receivingAddress, {
			width: 220,
			margin: 2,
			color: { dark: "#111315", light: "#ffffff" },
		})
			.then((url) => {
				if (active) setQrDataUrl(url)
			})
			.catch(() => {
				if (active) setQrDataUrl("")
			})
		return () => {
			active = false
		}
	}, [receivingAddress])

	useEffect(() => {
		if (!open || !user) return
		let cancelled = false
		setLoadingOrders(true)
		listMyOrders(user.uid)
			.then((list) => {
				if (!cancelled) setOrders(list)
			})
			.catch(() => {
				// Errors logged by service
			})
			.finally(() => {
				if (!cancelled) setLoadingOrders(false)
			})
		return () => {
			cancelled = true
		}
	}, [open, user])

	if (!open) return null

	const copyText = async (text: string, field: string, label: string) => {
		try {
			await navigator.clipboard.writeText(text)
		} catch {
			const ta = document.createElement("textarea")
			ta.value = text
			document.body.appendChild(ta)
			ta.select()
			document.execCommand("copy")
			ta.remove()
		}
		setCopiedField(field)
		onToast(`${label} copied`)
		window.setTimeout(() => setCopiedField(null), 1600)
	}

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		setFormError(null)
		if (!user) {
			onSignIn()
			return
		}
		if (!receivingAddress) {
			setFormError("Receiving wallet address hasn't been configured for this network yet.")
			return
		}
		setSubmitting(true)
		try {
			const created = await submitCryptoOrder({
				user,
				plan,
				amountUsd,
				network,
				txHash,
				senderWallet,
				deviceId,
			})
			setOrders((prev) => [created, ...prev])
			setTxHash("")
			onToast("Payment submitted! Your key will appear here once verified.")
		} catch (err) {
			setFormError(err instanceof Error ? err.message : "Could not submit order.")
		} finally {
			setSubmitting(false)
		}
	}

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
			<div className="max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-[#1a1d21] p-5 ring-1 ring-white/12 sm:p-6">
				<div className="flex items-start justify-between gap-4">
					<div>
						<h2 className="text-lg font-bold text-white">Crypto Checkout</h2>
						<p className="mt-0.5 text-xs text-gray-400">
							Send payment from WalletVerse / Brave Wallet, then submit your tx hash.
						</p>
					</div>
					<button
						type="button"
						onClick={onClose}
						aria-label="Close checkout"
						className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-gray-400 transition hover:bg-white/8 hover:text-white"
					>
						<X className="h-5 w-5" />
					</button>
				</div>

				{/* Plan toggle */}
				<div className="mt-5 grid grid-cols-2 gap-1.5 rounded-xl bg-[#111315] p-1">
					{(["monthly", "yearly"] as const).map((p) => {
						const active = plan === p
						const price = p === "yearly" ? settings.lifetimePriceUsd : settings.monthlyPriceUsd
						const inr = p === "yearly" ? settings.yearlyPriceInr : settings.monthlyPriceInr
						return (
							<button
								key={p}
								type="button"
								onClick={() => setPlan(p)}
								className={`min-h-[44px] rounded-lg px-3 text-xs font-semibold transition sm:text-sm ${
									active ? "bg-[#262a30] text-white" : "text-gray-400 hover:text-gray-200"
								}`}
							>
								{p === "yearly" ? "Yearly" : "Monthly"} · ${price} / ₹{inr}
							</button>
						)
					})}
				</div>

				{/* Network selector */}
				<div className="mt-4">
					<label className="text-xs font-semibold text-gray-300">Select network</label>
					<div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
						{NETWORK_OPTIONS.map((opt) => {
							const active = opt.id === network
							return (
								<button
									key={opt.id}
									type="button"
									onClick={() => setNetwork(opt.id)}
									className={`min-h-[42px] rounded-lg px-2.5 text-left text-xs font-semibold ring-1 transition ${
										active
											? "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40"
											: "bg-[#111315] text-gray-300 ring-white/8 hover:bg-white/5"
									}`}
								>
									{opt.shortLabel}
								</button>
							)
						})}
					</div>
					<p className="mt-1.5 text-[11px] text-gray-500">{selectedOption.feeNote}</p>
				</div>

				{/* Payment address + QR */}
				<div className="mt-5 grid gap-4 rounded-xl bg-[#111315] p-4 ring-1 ring-white/8 sm:grid-cols-[auto_1fr] sm:items-center">
					<div className="flex flex-col items-center">
						{receivingAddress && qrDataUrl ? (
							<img
								src={qrDataUrl}
								alt={`${selectedOption.shortLabel} wallet QR code`}
								className="h-36 w-36 rounded-lg bg-white p-1.5"
							/>
						) : settings.qrImageUrl ? (
							<img
								src={settings.qrImageUrl}
								alt="WalletVerse QR code"
								className="h-36 w-36 rounded-lg bg-white object-contain p-1.5"
							/>
						) : (
							<div className="flex h-36 w-36 flex-col items-center justify-center rounded-lg bg-[#1a1d21] px-3 text-center text-[11px] text-gray-400 ring-1 ring-white/8">
								<Wallet className="mb-1.5 h-5 w-5 text-gray-500" />
								<span>Wallet QR pending owner setup</span>
							</div>
						)}
					</div>

					<div className="min-w-0 space-y-3">
						<div>
							<p className="text-[11px] text-gray-400">Amount to send ({selectedOption.shortLabel})</p>
							<div className="mt-1 flex items-center justify-between gap-2 rounded-lg bg-[#1a1d21] px-3 py-2 ring-1 ring-white/8">
								<span className="font-mono text-sm font-semibold tabular-nums text-emerald-400">
									{cryptoAmount}
								</span>
								<span className="font-mono text-xs tabular-nums text-gray-400">
									(${amountUsd.toFixed(2)} / ₹{amountInr})
								</span>
							</div>
						</div>

						<div>
							<p className="text-[11px] text-gray-400">Receiving wallet address</p>
							{receivingAddress ? (
								<div className="mt-1 flex items-center gap-2 rounded-lg bg-[#1a1d21] px-3 py-2 ring-1 ring-white/8">
									<span className="min-w-0 flex-1 break-all font-mono text-xs text-gray-200">
										{receivingAddress}
									</span>
									<button
										type="button"
										onClick={() => copyText(receivingAddress, "addr", "Wallet address")}
										className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#262a30] text-gray-200 transition hover:bg-[#32373f]"
										aria-label="Copy address"
									>
										{copiedField === "addr" ? (
											<Check className="h-3.5 w-3.5 text-emerald-400" />
										) : (
											<Copy className="h-3.5 w-3.5" />
										)}
									</button>
								</div>
							) : (
								<p className="mt-1 rounded-lg bg-[#1a1d21] px-3 py-2 text-xs text-amber-300 ring-1 ring-amber-500/25">
									Owner hasn&apos;t added a {selectedOption.shortLabel} address yet. Pick another
									network or check back shortly.
								</p>
							)}
						</div>

						<p className="text-[11px] text-gray-500">
							Target device ID: <span className="font-mono text-gray-300">{deviceId}</span>
						</p>
					</div>
				</div>

				{/* Submit payment proof */}
				<form onSubmit={handleSubmit} className="mt-5 space-y-3">
					{!user ? (
						<div className="flex flex-col items-start justify-between gap-3 rounded-xl bg-[#111315] p-4 ring-1 ring-white/8 sm:flex-row sm:items-center">
							<div>
								<p className="text-sm font-semibold text-white">Sign in to link your order</p>
								<p className="text-xs text-gray-400">
									Your one-time key is delivered to your verified Google account.
								</p>
							</div>
							<button
								type="button"
								onClick={onSignIn}
								className="inline-flex min-h-[42px] shrink-0 whitespace-nowrap items-center gap-2 rounded-lg bg-emerald-500 px-4 text-xs font-semibold text-[#0b0d10] transition hover:bg-emerald-400"
							>
								<LogIn className="h-4 w-4" />
								Sign in with Google
							</button>
						</div>
					) : (
						<>
							<div className="grid gap-3 sm:grid-cols-2">
								<div>
									<label htmlFor="txHash" className="text-xs font-medium text-gray-300">
										Transaction hash / signature
									</label>
									<input
										id="txHash"
										type="text"
										required
										minLength={10}
										maxLength={160}
										value={txHash}
										onChange={(e) => setTxHash(e.target.value)}
										placeholder="0x... or tx signature"
										className="mt-1 min-h-[44px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-gray-100 placeholder:text-gray-500 ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
									/>
								</div>
								<div>
									<label htmlFor="senderWallet" className="text-xs font-medium text-gray-300">
										Your sending wallet address
									</label>
									<input
										id="senderWallet"
										type="text"
										required
										minLength={4}
										maxLength={160}
										value={senderWallet}
										onChange={(e) => setSenderWallet(e.target.value)}
										placeholder="WalletVerse / Brave address"
										className="mt-1 min-h-[44px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-gray-100 placeholder:text-gray-500 ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
									/>
								</div>
							</div>

							{formError && <p className="text-xs text-red-400">{formError}</p>}

							<button
								type="submit"
								disabled={submitting || !receivingAddress}
								className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 disabled:opacity-50"
							>
								{submitting ? (
									<>
										<Loader2 className="h-4 w-4 animate-spin" />
										Submitting payment proof...
									</>
								) : (
									"Submit payment for verification"
								)}
							</button>
						</>
					)}
				</form>

				{/* Buyer order history */}
				{user && (
					<div className="mt-6 border-t border-white/8 pt-5">
						<div className="mb-3 flex items-center justify-between">
							<h3 className="text-sm font-semibold text-white">Your orders</h3>
							{loadingOrders && <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />}
						</div>
						{orders.length === 0 ? (
							<p className="text-xs text-gray-500">No orders submitted yet.</p>
						) : (
							<div className="space-y-2">
								{orders.map((ord) => {
									const explorer = getExplorerUrl(ord.network, ord.txHash)
									return (
										<div
											key={ord.orderId}
											className="rounded-xl bg-[#111315] p-3.5 ring-1 ring-white/8"
										>
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div className="text-xs">
													<span className="font-semibold text-white">
														{formatPlanLabel(ord.plan)}
													</span>
													<span className="ml-2 font-mono tabular-nums text-gray-400">
														${ord.amountUsd} · {ord.network}
													</span>
												</div>
												<span
													className={`font-mono text-[11px] font-semibold uppercase ${
														ord.status === "approved"
															? "text-emerald-400"
															: ord.status === "rejected"
																? "text-red-400"
																: "text-amber-400"
													}`}
												>
													{ord.status}
												</span>
											</div>

											<div className="mt-1.5 flex items-center gap-2 font-mono text-[11px] text-gray-400">
												<span className="truncate">{ord.txHash}</span>
												{explorer && (
													<a
														href={explorer}
														target="_blank"
														rel="noopener noreferrer"
														className="shrink-0 text-emerald-400 hover:underline"
													>
														<ExternalLink className="h-3 w-3" />
													</a>
												)}
											</div>

											{ord.status === "approved" && ord.issuedKeyId && (
												<div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-emerald-500/10 px-3 py-2 ring-1 ring-emerald-500/25">
													<span className="font-mono text-xs font-semibold text-emerald-300">
														{ord.issuedKeyId}
													</span>
													<div className="flex items-center gap-2">
														<button
															type="button"
															onClick={() => copyText(ord.issuedKeyId, ord.orderId, "License key")}
															className="rounded-md bg-[#262a30] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#32373f]"
														>
															Copy
														</button>
														<button
															type="button"
															onClick={() => onUseKey(ord.issuedKeyId)}
															className="inline-flex items-center gap-1 rounded-md bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-[#0b0d10] hover:bg-emerald-400"
														>
															<KeyRound className="h-3 w-3" />
															Activate
														</button>
													</div>
												</div>
											)}

											{ord.adminNote && (
												<p className="mt-2 text-[11px] text-gray-400">Note: {ord.adminNote}</p>
											)}
										</div>
									)
								})}
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	)
}
