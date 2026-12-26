import React from "react"
import type { User } from "firebase/auth"
import {
	Check,
	Download,
	KeyRound,
	Layers,
	ShieldCheck,
	Smartphone,
	Wallet,
	Zap,
} from "lucide-react"
import {
	isLicenseCurrentlyValid,
	type LicensePlan,
	type StoreSettings,
	type UserProfile,
} from "../licenseService"

interface StoreLandingProps {
	settings: StoreSettings
	user: User | null
	profile: UserProfile | null
	isAdmin: boolean
	onSignIn: () => void
	onSignOut: () => void
	onOpenCheckout: (plan: LicensePlan) => void
	onOpenRedeem: () => void
	onOpenAdmin: () => void
}

const FEATURES = [
	{
		icon: Layers,
		title: "ChessPoint Canvas Vision",
		body: "Reads live HTML5 canvas boards directly with self-healing position tracking and move-timeline sync.",
	},
	{
		icon: Zap,
		title: "Stockfish WASM + Cloud Eval",
		body: "On-device single-thread and ASM Stockfish fallback paired with instant Lichess cloud evaluation lines.",
	},
	{
		icon: Smartphone,
		title: "WebView + System Overlay",
		body: "Dedicated Android WebView injection for Chess.com, Lichess, and ChessPoint plus floating screen arrows and username blur.",
	},
	{
		icon: ShieldCheck,
		title: "One-Time Single-ID Lock",
		body: "Every license key binds permanently to one verified Google account and one Android device ID to stop sharing.",
	},
]

const STEPS = [
	{
		num: "01",
		title: "Download & Install the APK",
		body: "Grab the Android APK directly from this page and install it on your phone.",
	},
	{
		num: "02",
		title: "Pay via Crypto Wallet",
		body: "Choose Monthly or Yearly, send USDT, USDC, ETH, SOL, or BTC to the WalletVerse / Brave Wallet QR, and submit your tx hash.",
	},
	{
		num: "03",
		title: "Activate Inside the App",
		body: "Once verified, paste your unique CC-XXXX key inside the ChessCompanion app to unlock overlays on your device.",
	},
]

export const StoreLanding: React.FC<StoreLandingProps> = ({
	settings,
	user,
	profile,
	isAdmin,
	onSignIn,
	onSignOut,
	onOpenCheckout,
	onOpenRedeem,
	onOpenAdmin,
}) => {
	const unlocked = isAdmin || isLicenseCurrentlyValid(profile)
	const monthlyPrice = settings.monthlyPriceUsd || 4.99
	const yearlyPrice = settings.lifetimePriceUsd || 9.99
	const monthlyInr = settings.monthlyPriceInr || 499
	const yearlyInr = settings.yearlyPriceInr || 999
	const hasApkUrl = Boolean(settings.apkDownloadUrl && settings.apkDownloadUrl.startsWith("https://"))

	return (
		<div className="min-h-[100dvh] bg-[#111315] text-gray-100">
			{/* 3-zone top bar */}
			<header className="sticky top-0 z-30 border-b border-white/8 bg-[#111315]/92 backdrop-blur-md pt-safe">
				<div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
					<span className="shrink-0 whitespace-nowrap text-base font-bold tracking-tight text-white">
						{settings.brandName}
					</span>

					<nav className="hidden items-center gap-6 text-sm text-gray-400 md:flex">
						<a href="#features" className="shrink-0 whitespace-nowrap transition hover:text-white">
							Features
						</a>
						<a href="#pricing" className="shrink-0 whitespace-nowrap transition hover:text-white">
							Pricing
						</a>
						<a href="#download" className="shrink-0 whitespace-nowrap transition hover:text-white">
							Download
						</a>
					</nav>

					<div className="flex shrink-0 items-center gap-2">
						{isAdmin && (
							<button
								type="button"
								onClick={onOpenAdmin}
								className="min-h-[38px] shrink-0 whitespace-nowrap rounded-lg bg-[#1a1d21] px-3 text-xs font-semibold text-emerald-400 ring-1 ring-emerald-500/30 transition hover:bg-[#23272d]"
							>
								Admin
							</button>
						)}
						<button
							type="button"
							onClick={onOpenRedeem}
							className="inline-flex min-h-[38px] shrink-0 whitespace-nowrap items-center gap-1.5 rounded-lg bg-[#1a1d21] px-3 text-xs font-semibold text-gray-100 ring-1 ring-white/10 transition hover:bg-[#23272d]"
						>
							<KeyRound className="h-3.5 w-3.5 text-emerald-400" />
							{unlocked ? "My Key" : "Redeem Key"}
						</button>
						{hasApkUrl && (
							<a
								href={settings.apkDownloadUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex min-h-[38px] shrink-0 whitespace-nowrap items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 text-xs font-semibold text-[#0b0d10] transition hover:bg-emerald-400"
							>
								<Download className="h-3.5 w-3.5" />
								Download
							</a>
						)}
						{user ? (
							<button
								type="button"
								onClick={onSignOut}
								className="hidden min-h-[38px] shrink-0 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium text-gray-400 transition hover:bg-white/6 hover:text-white sm:inline-flex sm:items-center"
							>
								Sign out
							</button>
						) : (
							<button
								type="button"
								onClick={onSignIn}
								className="hidden min-h-[38px] shrink-0 whitespace-nowrap rounded-lg bg-[#262a30] px-3 text-xs font-semibold text-white transition hover:bg-[#32373f] sm:inline-flex sm:items-center"
							>
								Sign in
							</button>
						)}
					</div>
				</div>
			</header>

			<main className="mx-auto max-w-6xl px-4 sm:px-6">
				{/* Hero */}
				<section className="py-16 sm:py-24">
					<div className="max-w-3xl">
						<p className="font-mono text-xs font-semibold uppercase tracking-[0.14em] text-emerald-400">
							Android APK Download
						</p>
						<h1 className="mt-4 text-4xl font-bold tracking-tight text-white sm:text-5xl lg:text-6xl">
							Download ChessCompanion for Android.
						</h1>
						<p className="mt-5 max-w-2xl text-base leading-relaxed text-gray-400 sm:text-lg">
							Multi-PV Stockfish arrows, ChessPoint canvas vision, Chess.com and Lichess WebView
							overlays, and one-tap username blur—unlocked with a single crypto license key tied to
							your device.
						</p>

						<div className="mt-8 flex flex-wrap items-center gap-3">
							{hasApkUrl ? (
								<a
									href={settings.apkDownloadUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex min-h-[48px] shrink-0 whitespace-nowrap items-center justify-center gap-2 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 active:scale-[0.98]"
								>
									<Download className="h-4 w-4" />
									Download Android APK
								</a>
							) : (
								<a
									href="#download"
									className="inline-flex min-h-[48px] shrink-0 whitespace-nowrap items-center justify-center gap-2 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 active:scale-[0.98]"
								>
									<Download className="h-4 w-4" />
									Download Android APK
								</a>
							)}
							<button
								type="button"
								onClick={() => onOpenCheckout("yearly")}
								className="inline-flex min-h-[48px] shrink-0 whitespace-nowrap items-center justify-center gap-2 rounded-xl bg-[#1a1d21] px-5 text-sm font-semibold text-gray-100 ring-1 ring-white/10 transition hover:bg-[#23272d]"
							>
								<Wallet className="h-4 w-4 text-emerald-400" />
								Buy Key · ${yearlyPrice} / ₹{yearlyInr}
							</button>
							<button
								type="button"
								onClick={onOpenRedeem}
								className="inline-flex min-h-[48px] shrink-0 whitespace-nowrap items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold text-gray-300 transition hover:text-white"
							>
								<KeyRound className="h-4 w-4" />
								Activate Key
							</button>
						</div>

						{user && (
							<p className="mt-5 text-xs text-gray-400">
								Signed in as <span className="font-mono text-gray-200">{user.email}</span>
								{unlocked && profile?.activeKeyId
									? ` · Active key: ${profile.activeKeyId}`
									: " · No active key bound yet"}
							</p>
						)}
					</div>

					{/* Compact key stats row */}
					<div className="mt-14 grid grid-cols-2 divide-x divide-white/8 border-y border-white/8 py-6 sm:grid-cols-4">
						<div className="px-4 first:pl-0">
							<p className="font-mono text-2xl font-bold tabular-nums text-white">5 PV</p>
							<p className="mt-1 text-xs text-gray-400">Multi-line move arrows</p>
						</div>
						<div className="px-4">
							<p className="font-mono text-2xl font-bold tabular-nums text-white">85ms</p>
							<p className="mt-1 text-xs text-gray-400">Canvas scan cadence</p>
						</div>
						<div className="px-4 pt-6 sm:pt-0">
							<p className="font-mono text-2xl font-bold tabular-nums text-emerald-400">
								${yearlyPrice}
							</p>
							<p className="mt-1 text-xs text-gray-400">₹{yearlyInr} · Full year access</p>
						</div>
						<div className="px-4 pt-6 sm:pt-0">
							<p className="font-mono text-2xl font-bold tabular-nums text-white">1 ID</p>
							<p className="mt-1 text-xs text-gray-400">Single-device key binding</p>
						</div>
					</div>
				</section>

				{/* Features */}
				<section id="features" className="border-t border-white/8 py-16">
					<div className="mb-10 max-w-xl">
						<h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
							Built for speed and accuracy under pressure
						</h2>
						<p className="mt-2 text-sm text-gray-400">
							Engineered to track fast moves, flipped boards, and canvas renderers without losing sync.
						</p>
					</div>

					<div className="grid gap-4 sm:grid-cols-2">
						{FEATURES.map(({ icon: Icon, title, body }) => (
							<div
								key={title}
								className="rounded-xl bg-[#1a1d21] p-6 ring-1 ring-white/8"
							>
								<Icon className="h-5 w-5 text-emerald-400" />
								<h3 className="mt-4 text-base font-semibold text-white">{title}</h3>
								<p className="mt-2 text-sm leading-relaxed text-gray-400">{body}</p>
							</div>
						))}
					</div>
				</section>

				{/* Pricing */}
				<section id="pricing" className="border-t border-white/8 py-16">
					<div className="mb-10 max-w-xl">
						<h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
							Simple crypto pricing
						</h2>
						<p className="mt-2 text-sm text-gray-400">
							Pay directly with WalletVerse, Brave Wallet, or any crypto wallet. No recurring card charges.
						</p>
					</div>

					<div className="grid gap-5 md:grid-cols-2">
						{/* Monthly */}
						<div className="flex flex-col rounded-2xl bg-[#1a1d21] p-7 ring-1 ring-white/8">
							<div>
								<h3 className="text-lg font-semibold text-white">Monthly Pass</h3>
								<p className="mt-1 text-sm text-gray-400">Flexible 30-day access to everything.</p>
								<div className="mt-6 flex flex-wrap items-baseline gap-2">
									<span className="font-mono text-4xl font-bold tabular-nums text-white">
										${monthlyPrice}
									</span>
									<span className="font-mono text-lg font-semibold tabular-nums text-gray-300">
										/ ₹{monthlyInr}
									</span>
									<span className="text-sm text-gray-400">· 30 days</span>
								</div>
							</div>

							<ul className="mt-7 flex-1 space-y-3 text-sm text-gray-300">
								{[
									"Chess.com, Lichess & ChessPoint overlays",
									"ChessPoint native canvas vision tracker",
									"Floating screen overlay + username blur toggle",
									"1 unique key bound to 1 account + Android device ID",
								].map((item) => (
									<li key={item} className="flex items-start gap-2.5">
										<Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
										<span>{item}</span>
									</li>
								))}
							</ul>

							<button
								type="button"
								onClick={() => onOpenCheckout("monthly")}
								className="mt-8 min-h-[48px] w-full rounded-xl bg-[#262a30] px-4 text-sm font-semibold text-white transition hover:bg-[#32373f]"
							>
								Buy Monthly · ${monthlyPrice} / ₹{monthlyInr}
							</button>
						</div>

						{/* Yearly */}
						<div className="flex flex-col rounded-2xl bg-[#1a1d21] p-7 ring-1 ring-emerald-500/45">
							<div className="flex items-start justify-between gap-4">
								<div>
									<h3 className="text-lg font-semibold text-white">Yearly Access</h3>
									<p className="mt-1 text-sm text-gray-400">Full 12 months at over 80% off monthly.</p>
								</div>
								<span className="shrink-0 font-mono text-xs font-semibold uppercase tracking-wider text-emerald-400">
									Best value
								</span>
							</div>
							<div className="mt-6 flex flex-wrap items-baseline gap-2">
								<span className="font-mono text-4xl font-bold tabular-nums text-white">
									${yearlyPrice}
								</span>
								<span className="font-mono text-lg font-semibold tabular-nums text-emerald-400">
									/ ₹{yearlyInr}
								</span>
								<span className="text-sm text-gray-400">· 365 days</span>
							</div>

							<ul className="mt-7 flex-1 space-y-3 text-sm text-gray-300">
								{[
									"Everything in Monthly Pass for 1 full year",
									"All overlay, canvas vision & privacy blur updates",
									"Priority support for device ID reset if you upgrade phones",
									"1 unique yearly key bound to 1 account + Android device ID",
								].map((item) => (
									<li key={item} className="flex items-start gap-2.5">
										<Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
										<span>{item}</span>
									</li>
								))}
							</ul>

							<button
								type="button"
								onClick={() => onOpenCheckout("yearly")}
								className="mt-8 min-h-[48px] w-full rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 active:scale-[0.98]"
							>
								Buy Yearly · ${yearlyPrice} / ₹{yearlyInr}
							</button>
						</div>
					</div>

					{/* How it works */}
					<div className="mt-12 grid gap-6 border-t border-white/8 pt-10 sm:grid-cols-3">
						{STEPS.map((s) => (
							<div key={s.num}>
								<span className="font-mono text-xs font-semibold tabular-nums text-emerald-400">
									{s.num}
								</span>
								<h4 className="mt-2 text-sm font-semibold text-white">{s.title}</h4>
								<p className="mt-1.5 text-sm leading-relaxed text-gray-400">{s.body}</p>
							</div>
						))}
					</div>
				</section>

				{/* Download */}
				<section id="download" className="border-t border-white/8 py-16">
					<div className="grid gap-6 rounded-2xl bg-[#1a1d21] p-7 ring-1 ring-white/8 md:grid-cols-[1.2fr_1fr] md:items-center">
						<div>
							<h2 className="text-2xl font-bold tracking-tight text-white">
								Download ChessCompanion APK
							</h2>
							<p className="mt-2 text-sm leading-relaxed text-gray-400">
								Install the Android APK to unlock WebView overlays for Chess.com, Lichess, and
								ChessPoint plus system-wide floating screen arrows. Open the app and enter your
								one-time license key to activate.
							</p>
							<div className="mt-6 flex flex-wrap gap-3">
								{hasApkUrl ? (
									<a
										href={settings.apkDownloadUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="inline-flex min-h-[48px] shrink-0 whitespace-nowrap items-center gap-2 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400"
									>
										<Download className="h-4 w-4" />
										Download Android APK
									</a>
								) : (
									<button
										type="button"
										disabled
										className="inline-flex min-h-[48px] shrink-0 whitespace-nowrap items-center gap-2 rounded-xl bg-[#262a30] px-6 text-sm font-semibold text-gray-400"
									>
										<Download className="h-4 w-4" />
										APK link coming soon
									</button>
								)}
								<button
									type="button"
									onClick={onOpenRedeem}
									className="inline-flex min-h-[48px] shrink-0 whitespace-nowrap items-center gap-2 rounded-xl bg-[#262a30] px-5 text-sm font-semibold text-white transition hover:bg-[#32373f]"
								>
									<KeyRound className="h-4 w-4 text-emerald-400" />
									Activate License
								</button>
							</div>
						</div>

						<div className="space-y-3">
							<div className="rounded-xl bg-[#111315] p-4 text-xs text-gray-400 ring-1 ring-white/8">
								<p className="font-semibold text-gray-200">Install notes</p>
								<p className="mt-1 leading-relaxed">
									Android 8.0+ required. Allow &ldquo;Install unknown apps&rdquo; when opening the
									APK, then tap <span className="text-gray-200">Activate License Key</span> inside
									the app.
								</p>
							</div>
							<div className="rounded-xl bg-[#111315] p-4 text-xs text-gray-400 ring-1 ring-white/8">
								<p className="font-semibold text-gray-200">Accepted crypto networks</p>
								<p className="mt-1 font-mono leading-relaxed text-gray-400">
									USDT (TRC-20 / ERC-20) · USDC (Polygon) · ETH · SOL · BTC
								</p>
							</div>
						</div>
					</div>
				</section>
			</main>

			<footer className="border-t border-white/8 py-8 pb-safe">
				<div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-3 px-4 text-xs text-gray-500 sm:flex-row sm:items-center sm:px-6">
					<p>{settings.brandName} · Android APK &amp; crypto licensing</p>
					{settings.supportEmail && (
						<p>
							Support:{" "}
							<a
								href={`mailto:${settings.supportEmail}`}
								className="font-mono text-gray-300 transition hover:text-white"
							>
								{settings.supportEmail}
							</a>
						</p>
					)}
				</div>
			</footer>
		</div>
	)
}
