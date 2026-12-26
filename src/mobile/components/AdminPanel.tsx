import React, { useCallback, useEffect, useState } from "react"
import type { User } from "firebase/auth"
import {
	ArrowLeft,
	Check,
	Copy,
	ExternalLink,
	KeyRound,
	Loader2,
	Plus,
	RefreshCw,
	RotateCcw,
	Save,
	ShieldBan,
	Wallet,
} from "lucide-react"
import {
	approveOrderAndIssueKey,
	createManualLicenseKey,
	getExplorerUrl,
	listAllLicenseKeys,
	listAllOrders,
	rejectOrder,
	resetLicenseKeyBinding,
	revokeLicenseKey,
	saveStoreSettings,
	type CryptoOrder,
	type LicenseKeyRecord,
	type LicensePlan,
	type StoreSettings,
} from "../licenseService"

interface AdminPanelProps {
	user: User
	settings: StoreSettings
	onSettingsUpdated: (next: StoreSettings) => void
	onBack: () => void
	onToast: (msg: string) => void
}

type AdminTab = "orders" | "keys" | "wallet"

export const AdminPanel: React.FC<AdminPanelProps> = ({
	user,
	settings,
	onSettingsUpdated,
	onBack,
	onToast,
}) => {
	const [tab, setTab] = useState<AdminTab>("orders")
	const [orders, setOrders] = useState<CryptoOrder[]>([])
	const [keys, setKeys] = useState<LicenseKeyRecord[]>([])
	const [loading, setLoading] = useState(true)
	const [orderFilter, setOrderFilter] = useState<"all" | "pending" | "approved" | "rejected">("all")
	const [busyId, setBusyId] = useState<string | null>(null)
	const [newKeyPlan, setNewKeyPlan] = useState<LicensePlan>("yearly")
	const [form, setForm] = useState<StoreSettings>(settings)
	const [savingSettings, setSavingSettings] = useState(false)
	const [copied, setCopied] = useState<string | null>(null)
	const [errorMsg, setErrorMsg] = useState<string | null>(null)

	useEffect(() => {
		setForm(settings)
	}, [settings])

	const refresh = useCallback(async () => {
		setLoading(true)
		setErrorMsg(null)
		try {
			const [ordList, keyList] = await Promise.all([listAllOrders(), listAllLicenseKeys()])
			setOrders(ordList)
			setKeys(keyList)
		} catch (err) {
			setErrorMsg(err instanceof Error ? err.message : "Failed to load admin data.")
		} finally {
			setLoading(false)
		}
	}, [])

	useEffect(() => {
		refresh()
	}, [refresh])

	const copyText = async (val: string, label: string) => {
		try {
			await navigator.clipboard.writeText(val)
		} catch {
			const ta = document.createElement("textarea")
			ta.value = val
			document.body.appendChild(ta)
			ta.select()
			document.execCommand("copy")
			ta.remove()
		}
		setCopied(val)
		onToast(`${label} copied`)
		window.setTimeout(() => setCopied(null), 1500)
	}

	const handleApprove = async (order: CryptoOrder) => {
		setBusyId(order.orderId)
		try {
			const issuedKeyId = await approveOrderAndIssueKey(user, order, "Verified crypto payment.")
			onToast(`Issued key ${issuedKeyId}`)
			await refresh()
		} catch (err) {
			onToast(err instanceof Error ? err.message : "Failed to approve order")
		} finally {
			setBusyId(null)
		}
	}

	const handleReject = async (order: CryptoOrder) => {
		setBusyId(order.orderId)
		try {
			await rejectOrder(order.orderId, "Payment could not be verified on-chain.")
			onToast("Order rejected")
			await refresh()
		} catch (err) {
			onToast(err instanceof Error ? err.message : "Failed to reject order")
		} finally {
			setBusyId(null)
		}
	}

	const handleGenerateKey = async () => {
		setBusyId("gen")
		try {
			const days = newKeyPlan === "lifetime" ? 0 : newKeyPlan === "yearly" ? 365 : 30
			const code = await createManualLicenseKey(user, newKeyPlan, days)
			onToast(`Created key ${code}`)
			await copyText(code, "New key")
			await refresh()
		} catch (err) {
			onToast(err instanceof Error ? err.message : "Could not generate key")
		} finally {
			setBusyId(null)
		}
	}

	const handleRevoke = async (keyId: string) => {
		setBusyId(keyId)
		try {
			await revokeLicenseKey(keyId)
			onToast(`Revoked ${keyId}`)
			await refresh()
		} catch (err) {
			onToast(err instanceof Error ? err.message : "Revoke failed")
		} finally {
			setBusyId(null)
		}
	}

	const handleReset = async (keyId: string) => {
		setBusyId(keyId)
		try {
			await resetLicenseKeyBinding(keyId)
			onToast(`Reset device lock on ${keyId}`)
			await refresh()
		} catch (err) {
			onToast(err instanceof Error ? err.message : "Reset failed")
		} finally {
			setBusyId(null)
		}
	}

	const handleSaveSettings = async (e: React.FormEvent) => {
		e.preventDefault()
		setSavingSettings(true)
		setErrorMsg(null)
		try {
			await saveStoreSettings(user, form)
			onSettingsUpdated({ ...form })
			onToast("Wallet & store settings saved")
		} catch (err) {
			setErrorMsg(err instanceof Error ? err.message : "Failed to save settings.")
		} finally {
			setSavingSettings(false)
		}
	}

	const filteredOrders = orders.filter((o) => orderFilter === "all" || o.status === orderFilter)
	const pendingCount = orders.filter((o) => o.status === "pending").length
	const activeKeysCount = keys.filter((k) => k.status === "active").length

	return (
		<div className="min-h-[100dvh] bg-[#111315] text-gray-100">
			<header className="sticky top-0 z-30 border-b border-white/8 bg-[#111315]/92 backdrop-blur-md pt-safe">
				<div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-4 px-4">
					<div className="flex items-center gap-3">
						<button
							type="button"
							onClick={onBack}
							className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-gray-300 transition hover:bg-white/8 hover:text-white"
							aria-label="Back"
						>
							<ArrowLeft className="h-4.5 w-4.5" />
						</button>
						<h1 className="text-base font-bold text-white">Owner Admin Panel</h1>
					</div>

					<button
						type="button"
						onClick={refresh}
						disabled={loading}
						className="inline-flex min-h-[36px] shrink-0 whitespace-nowrap items-center gap-1.5 rounded-lg bg-[#1a1d21] px-3 text-xs font-semibold text-gray-200 ring-1 ring-white/10 transition hover:bg-[#23272d]"
					>
						<RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
						Refresh
					</button>
				</div>
			</header>

			<main className="mx-auto max-w-5xl space-y-5 px-4 py-6">
				{/* KPI strip */}
				<div className="grid grid-cols-3 divide-x divide-white/8 rounded-xl bg-[#1a1d21] py-3.5 text-center ring-1 ring-white/8">
					<div>
						<p className="font-mono text-xl font-bold tabular-nums text-amber-400">{pendingCount}</p>
						<p className="text-[11px] text-gray-400">Pending orders</p>
					</div>
					<div>
						<p className="font-mono text-xl font-bold tabular-nums text-emerald-400">
							{activeKeysCount}
						</p>
						<p className="text-[11px] text-gray-400">Active keys</p>
					</div>
					<div>
						<p className="font-mono text-xl font-bold tabular-nums text-white">{keys.length}</p>
						<p className="text-[11px] text-gray-400">Total keys</p>
					</div>
				</div>

				{/* Tab selector */}
				<div className="grid grid-cols-3 gap-1 rounded-xl bg-[#1a1d21] p-1 ring-1 ring-white/8">
					{(
						[
							{ id: "orders", label: "Orders", icon: Wallet },
							{ id: "keys", label: "License Keys", icon: KeyRound },
							{ id: "wallet", label: "Wallet & Store", icon: Save },
						] as const
					).map(({ id, label, icon: Icon }) => (
						<button
							key={id}
							type="button"
							onClick={() => setTab(id)}
							className={`inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition sm:text-sm ${
								tab === id ? "bg-[#262a30] text-white" : "text-gray-400 hover:text-gray-200"
							}`}
						>
							<Icon className="h-4 w-4 shrink-0" />
							<span className="truncate">{label}</span>
						</button>
					))}
				</div>

				{errorMsg && (
					<div className="rounded-xl bg-red-500/10 px-4 py-3 text-xs text-red-300 ring-1 ring-red-500/25">
						{errorMsg}
					</div>
				)}

				{tab === "orders" && (
					<div className="space-y-3">
						<div className="flex flex-wrap gap-2">
							{(["all", "pending", "approved", "rejected"] as const).map((f) => (
								<button
									key={f}
									type="button"
									onClick={() => setOrderFilter(f)}
									className={`min-h-[34px] rounded-lg px-3 text-xs font-semibold capitalize transition ${
										orderFilter === f
											? "bg-emerald-500 text-[#0b0d10]"
											: "bg-[#1a1d21] text-gray-300 ring-1 ring-white/8 hover:bg-[#23272d]"
									}`}
								>
									{f}
								</button>
							))}
						</div>

						{filteredOrders.length === 0 ? (
							<div className="rounded-xl bg-[#1a1d21] p-6 text-center text-sm text-gray-400 ring-1 ring-white/8">
								{loading ? "Loading orders..." : "No orders match this filter."}
							</div>
						) : (
							<div className="space-y-2.5">
								{filteredOrders.map((ord) => {
									const explorer = getExplorerUrl(ord.network, ord.txHash)
									return (
										<div
											key={ord.orderId}
											className="rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8"
										>
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div>
													<p className="text-sm font-semibold text-white">
														{ord.userEmail} ·{" "}
														<span className="font-mono text-emerald-400">${ord.amountUsd}</span>
													</p>
													<p className="mt-0.5 font-mono text-[11px] text-gray-400">
														{ord.plan.toUpperCase()} · {ord.network} · Device:{" "}
														{ord.deviceId.slice(0, 18)}
													</p>
												</div>
												<span
													className={`font-mono text-xs font-semibold uppercase ${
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

											<div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg bg-[#111315] px-3 py-2 font-mono text-[11px] text-gray-300">
												<span className="min-w-0 flex-1 break-all">TX: {ord.txHash}</span>
												{explorer && (
													<a
														href={explorer}
														target="_blank"
														rel="noopener noreferrer"
														className="inline-flex shrink-0 items-center gap-1 text-emerald-400 hover:underline"
													>
														Verify
														<ExternalLink className="h-3 w-3" />
													</a>
												)}
											</div>

											<p className="mt-1.5 break-all font-mono text-[11px] text-gray-500">
												From: {ord.senderWallet}
											</p>

											{ord.issuedKeyId && (
												<div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
													<span className="font-mono font-semibold">{ord.issuedKeyId}</span>
													<button
														type="button"
														onClick={() => copyText(ord.issuedKeyId, "Key")}
														className="rounded-md bg-[#262a30] px-2.5 py-1 text-[11px] font-semibold text-white"
													>
														{copied === ord.issuedKeyId ? "Copied" : "Copy"}
													</button>
												</div>
											)}

											{ord.status === "pending" && (
												<div className="mt-3 flex flex-wrap gap-2">
													<button
														type="button"
														disabled={busyId === ord.orderId}
														onClick={() => handleApprove(ord)}
														className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-emerald-500 px-4 text-xs font-semibold text-[#0b0d10] transition hover:bg-emerald-400 disabled:opacity-50"
													>
														{busyId === ord.orderId ? (
															<Loader2 className="h-3.5 w-3.5 animate-spin" />
														) : (
															<Check className="h-3.5 w-3.5" />
														)}
														Approve &amp; Issue Key
													</button>
													<button
														type="button"
														disabled={busyId === ord.orderId}
														onClick={() => handleReject(ord)}
														className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-[#262a30] px-4 text-xs font-semibold text-red-300 transition hover:bg-[#32373f] disabled:opacity-50"
													>
														Reject
													</button>
												</div>
											)}
										</div>
									)
								})}
							</div>
						)}
					</div>
				)}

				{tab === "keys" && (
					<div className="space-y-4">
						<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
							<div>
								<h2 className="text-sm font-semibold text-white">Generate one-time key</h2>
								<p className="text-xs text-gray-400">
									Each key locks permanently to the first Google account + device ID that redeems it.
								</p>
							</div>
							<div className="flex items-center gap-2">
								<select
									value={newKeyPlan}
									onChange={(e) => setNewKeyPlan(e.target.value as LicensePlan)}
									className="min-h-[40px] rounded-lg bg-[#111315] px-3 text-xs font-semibold text-white ring-1 ring-white/10"
								>
									<option value="yearly">Yearly Access (365d)</option>
									<option value="monthly">Monthly Pass (30d)</option>
									<option value="lifetime">Lifetime Pro</option>
								</select>
								<button
									type="button"
									onClick={handleGenerateKey}
									disabled={busyId === "gen"}
									className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-emerald-500 px-4 text-xs font-semibold text-[#0b0d10] transition hover:bg-emerald-400 disabled:opacity-50"
								>
									<Plus className="h-4 w-4" />
									Create key
								</button>
							</div>
						</div>

						{keys.length === 0 ? (
							<div className="rounded-xl bg-[#1a1d21] p-6 text-center text-sm text-gray-400 ring-1 ring-white/8">
								No license keys generated yet.
							</div>
						) : (
							<div className="divide-y divide-white/8 overflow-hidden rounded-xl bg-[#1a1d21] ring-1 ring-white/8">
								{keys.map((k) => (
									<div
										key={k.keyId}
										className="flex flex-col justify-between gap-3 p-4 sm:flex-row sm:items-center"
									>
										<div className="min-w-0">
											<div className="flex flex-wrap items-center gap-2">
												<span className="font-mono text-sm font-semibold text-white">
													{k.keyId}
												</span>
												<span
													className={`font-mono text-[11px] font-semibold uppercase ${
														k.status === "active"
															? "text-emerald-400"
															: k.status === "revoked"
																? "text-red-400"
																: "text-gray-400"
													}`}
												>
													{k.status}
												</span>
												<span className="font-mono text-[11px] text-gray-500">{k.plan}</span>
											</div>
											{k.boundEmail ? (
												<p className="mt-1 truncate font-mono text-[11px] text-gray-400">
													Bound: {k.boundEmail} · Device: {k.boundDeviceId}
												</p>
											) : (
												<p className="mt-1 text-[11px] text-gray-500">Unused — ready to redeem</p>
											)}
										</div>

										<div className="flex shrink-0 items-center gap-2">
											<button
												type="button"
												onClick={() => copyText(k.keyId, "License key")}
												className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-[#262a30] px-2.5 text-xs font-semibold text-gray-200 hover:bg-[#32373f]"
											>
												<Copy className="h-3.5 w-3.5" />
												Copy
											</button>
											{k.status !== "unused" && (
												<button
													type="button"
													disabled={busyId === k.keyId}
													onClick={() => handleReset(k.keyId)}
													title="Reset device binding so user can move to a new device"
													className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-[#262a30] px-2.5 text-xs font-semibold text-amber-300 hover:bg-[#32373f]"
												>
													<RotateCcw className="h-3.5 w-3.5" />
													Reset
												</button>
											)}
											{k.status !== "revoked" && (
												<button
													type="button"
													disabled={busyId === k.keyId}
													onClick={() => handleRevoke(k.keyId)}
													className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-[#262a30] px-2.5 text-xs font-semibold text-red-300 hover:bg-[#32373f]"
												>
													<ShieldBan className="h-3.5 w-3.5" />
													Revoke
												</button>
											)}
										</div>
									</div>
								))}
							</div>
						)}
					</div>
				)}

				{tab === "wallet" && (
					<form
						onSubmit={handleSaveSettings}
						className="space-y-4 rounded-xl bg-[#1a1d21] p-5 ring-1 ring-white/8"
					>
						<div>
							<h2 className="text-sm font-semibold text-white">WalletVerse / Brave Wallet addresses</h2>
							<p className="mt-1 text-xs text-gray-400">
								Checkout QR codes are generated automatically from the addresses you paste below.
							</p>
						</div>

						<div className="grid gap-3 sm:grid-cols-2">
							<label className="block text-xs text-gray-300">
								EVM address (ETH / USDT ERC-20 / USDC Polygon)
								<input
									type="text"
									maxLength={128}
									value={form.walletEvm}
									onChange={(e) => setForm((f) => ({ ...f, walletEvm: e.target.value }))}
									placeholder="0x..."
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
								/>
							</label>
							<label className="block text-xs text-gray-300">
								TRON address (USDT TRC-20)
								<input
									type="text"
									maxLength={128}
									value={form.walletTron}
									onChange={(e) => setForm((f) => ({ ...f, walletTron: e.target.value }))}
									placeholder="T..."
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
								/>
							</label>
							<label className="block text-xs text-gray-300">
								Solana address (SOL)
								<input
									type="text"
									maxLength={128}
									value={form.walletSol}
									onChange={(e) => setForm((f) => ({ ...f, walletSol: e.target.value }))}
									placeholder="Solana address"
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
								/>
							</label>
							<label className="block text-xs text-gray-300">
								Bitcoin address (BTC)
								<input
									type="text"
									maxLength={128}
									value={form.walletBtc}
									onChange={(e) => setForm((f) => ({ ...f, walletBtc: e.target.value }))}
									placeholder="bc1..."
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
								/>
							</label>
						</div>

						<div className="grid gap-3 border-t border-white/8 pt-4 sm:grid-cols-2">
							<label className="block text-xs text-gray-300">
								Monthly Pass price (USD)
								<input
									type="number"
									step="0.01"
									min={1}
									max={999}
									value={form.monthlyPriceUsd}
									onChange={(e) =>
										setForm((f) => ({ ...f, monthlyPriceUsd: Number(e.target.value) || 4.99 }))
									}
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10"
								/>
							</label>
							<label className="block text-xs text-gray-300">
								Yearly Access price (USD)
								<input
									type="number"
									step="0.01"
									min={1}
									max={2999}
									value={form.lifetimePriceUsd}
									onChange={(e) =>
										setForm((f) => ({ ...f, lifetimePriceUsd: Number(e.target.value) || 9.99 }))
									}
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10"
								/>
							</label>
							<label className="block text-xs text-gray-300">
								Monthly Pass price (INR ₹)
								<input
									type="number"
									min={1}
									max={99999}
									value={form.monthlyPriceInr}
									onChange={(e) =>
										setForm((f) => ({ ...f, monthlyPriceInr: Number(e.target.value) || 499 }))
									}
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10"
								/>
							</label>
							<label className="block text-xs text-gray-300">
								Yearly Access price (INR ₹)
								<input
									type="number"
									min={1}
									max={299999}
									value={form.yearlyPriceInr}
									onChange={(e) =>
										setForm((f) => ({ ...f, yearlyPriceInr: Number(e.target.value) || 999 }))
									}
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10"
								/>
							</label>
						</div>

						<div className="grid gap-3 border-t border-white/8 pt-4 sm:grid-cols-2">
							<label className="block text-xs text-gray-300">
								Android APK download URL (https://)
								<input
									type="url"
									maxLength={512}
									value={form.apkDownloadUrl}
									onChange={(e) => setForm((f) => ({ ...f, apkDownloadUrl: e.target.value }))}
									placeholder="https://github.com/.../ChessCompanion.apk"
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10"
								/>
							</label>
							<label className="block text-xs text-gray-300">
								Optional WalletVerse QR image URL (https://)
								<input
									type="url"
									maxLength={512}
									value={form.qrImageUrl}
									onChange={(e) => setForm((f) => ({ ...f, qrImageUrl: e.target.value }))}
									placeholder="Optional — auto-generated from address above"
									className="mt-1 min-h-[42px] w-full rounded-lg bg-[#111315] px-3 font-mono text-xs text-white ring-1 ring-white/10"
								/>
							</label>
						</div>

						<button
							type="submit"
							disabled={savingSettings}
							className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 disabled:opacity-50"
						>
							{savingSettings ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
							Save store settings
						</button>
					</form>
				)}
			</main>
		</div>
	)
}
