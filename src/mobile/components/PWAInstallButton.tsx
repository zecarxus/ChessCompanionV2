import React, { useState } from "react"
import { Download, Share, X } from "lucide-react"
import { usePWAInstall } from "../usePWAInstall"

interface PWAInstallButtonProps {
	variant?: "compact" | "card"
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ variant = "compact" }) => {
	const { isInstallable, isInstalled, isIOS, install } = usePWAInstall()
	const [showIOSGuide, setShowIOSGuide] = useState(false)

	if (isInstalled) {
		if (variant === "card") {
			return (
				<div className="rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
					<p className="text-sm font-semibold text-white">App installed</p>
					<p className="mt-1 text-xs text-gray-400">Running in standalone mobile app mode.</p>
				</div>
			)
		}
		return null
	}

	if (isInstallable) {
		if (variant === "card") {
			return (
				<div className="flex items-center justify-between gap-4 rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
					<div>
						<p className="text-sm font-semibold text-white">Install on your phone</p>
						<p className="mt-0.5 text-xs text-gray-400">Launch fullscreen and run Stockfish offline.</p>
					</div>
					<button
						type="button"
						onClick={install}
						className="inline-flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 active:scale-[0.98] whitespace-nowrap"
					>
						<Download className="h-4 w-4" />
						Install
					</button>
				</div>
			)
		}
		return (
			<button
				type="button"
				onClick={install}
				className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-[#0b0d10] transition hover:bg-emerald-400 active:scale-[0.98] whitespace-nowrap"
			>
				<Download className="h-3.5 w-3.5" />
				Install
			</button>
		)
	}

	if (isIOS) {
		return (
			<>
				{variant === "card" ? (
					<div className="flex items-center justify-between gap-4 rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
						<div>
							<p className="text-sm font-semibold text-white">Install on iPhone or iPad</p>
							<p className="mt-0.5 text-xs text-gray-400">Add to Home Screen for fullscreen mobile mode.</p>
						</div>
						<button
							type="button"
							onClick={() => setShowIOSGuide(true)}
							className="inline-flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl bg-[#262a30] px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#32373f] whitespace-nowrap"
						>
							<Share className="h-4 w-4" />
							How to
						</button>
					</div>
				) : (
					<button
						type="button"
						onClick={() => setShowIOSGuide(true)}
						className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-lg bg-[#23272d] px-3 py-1.5 text-xs font-semibold text-gray-100 transition hover:bg-[#2d323a] whitespace-nowrap"
					>
						<Share className="h-3.5 w-3.5" />
						Install
					</button>
				)}

				{showIOSGuide && (
					<div
						className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 backdrop-blur-xs sm:items-center"
						role="dialog"
						aria-modal="true"
						aria-label="Install on iOS"
					>
						<div className="w-full max-w-sm rounded-3xl bg-[#1a1d21] p-6 shadow-2xl ring-1 ring-white/10">
							<div className="mx-auto mb-4 h-1.5 w-10 rounded-full bg-white/15 sm:hidden" />
							<div className="flex items-start justify-between gap-4">
								<h3 className="text-lg font-semibold text-white">Install on iPhone or iPad</h3>
								<button
									type="button"
									onClick={() => setShowIOSGuide(false)}
									aria-label="Close"
									className="flex h-10 w-10 items-center justify-center rounded-full text-gray-400 hover:bg-white/10 hover:text-white"
								>
									<X className="h-5 w-5" />
								</button>
							</div>
							<ol className="mt-4 space-y-3 text-sm text-gray-300">
								<li>1. Tap the Share button in Safari.</li>
								<li>2. Scroll down and select Add to Home Screen.</li>
								<li>3. Tap Add to launch ChessCompanion as a fullscreen app.</li>
							</ol>
							<button
								type="button"
								onClick={() => setShowIOSGuide(false)}
								className="mt-6 min-h-[44px] w-full rounded-xl bg-emerald-500 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400"
							>
								Got it
							</button>
						</div>
					</div>
				)}
			</>
		)
	}

	if (variant === "card") {
		return (
			<div className="rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
				<p className="text-sm font-semibold text-white">Add to Home Screen</p>
				<p className="mt-1 text-xs leading-relaxed text-gray-400">
					Open your mobile browser menu and tap Install app (Android Chrome) or Add to Home Screen (iOS Safari) to run it fullscreen like a native app.
				</p>
			</div>
		)
	}

	return null
}
