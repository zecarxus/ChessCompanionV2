import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Chess, type Square } from "chess.js"
import {
	ClipboardPaste,
	Copy,
	ExternalLink,
	Eye,
	EyeOff,
	FlipVertical2,
	Layers,
	LayoutGrid,
	ListOrdered,
	Minus,
	Play,
	Plus,
	RotateCcw,
	ShieldCheck,
	SkipBack,
	SkipForward,
	SlidersHorizontal,
	Square as StopIcon,
	Store,
	Upload,
} from "lucide-react"
import { onAuthStateChanged, signInWithPopup, signOut, type User } from "firebase/auth"
import { AdminPanel } from "./components/AdminPanel"
import { CheckoutModal } from "./components/CheckoutModal"
import { ChessBoard } from "./components/ChessBoard"
import { FloatingOverlay } from "./components/FloatingOverlay"
import { LicenseGate } from "./components/LicenseGate"
import { OfflineIndicator } from "./components/OfflineIndicator"
import { PWAInstallButton } from "./components/PWAInstallButton"
import { StoreLanding } from "./components/StoreLanding"
import { fetchCloudEval, StockfishRunner } from "./engineService"
import {
	auth,
	getExternalAndroidDeviceId,
	getOrCreateDeviceId,
	googleProvider,
} from "./firebase"
import {
	checkIsAdmin,
	DEFAULT_STORE_SETTINGS,
	isLicenseCurrentlyValid,
	loadOrCreateUserProfile,
	loadStoreSettings,
	notifyAndroidActivated,
	type LicensePlan,
	type StoreSettings,
	type UserProfile,
} from "./licenseService"
import {
	DEFAULT_SETTINGS,
	EMPTY_EVAL,
	type AppSettings,
	type EvalSnapshot,
	type TabId,
} from "./types"

const SETTINGS_KEY = "cc-mobile-settings"
const GAME_PGN_KEY = "cc-mobile-pgn"
const GAME_FEN_KEY = "cc-mobile-fen"
const GAME_START_FEN_KEY = "cc-mobile-start-fen"

const SAMPLE_OPENINGS = [
	{
		name: "Ruy Lopez",
		subtitle: "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6",
		pgn: "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6",
	},
	{
		name: "Sicilian Najdorf",
		subtitle: "1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6",
		pgn: "1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6",
	},
	{
		name: "Queen's Gambit Declined",
		subtitle: "1. d4 d5 2. c4 e6 3. Nc3 Nf6",
		pgn: "1. d4 d5 2. c4 e6 3. Nc3 Nf6",
	},
	{
		name: "Italian Game",
		subtitle: "1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5",
		pgn: "1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5",
	},
	{
		name: "Endgame Puzzle (FEN)",
		subtitle: "White to move · King & pawn opposition",
		fen: "8/5k2/8/4PK2/8/8/8/8 w - - 0 1",
	},
]

function loadSettings(): AppSettings {
	try {
		const raw = localStorage.getItem(SETTINGS_KEY)
		if (!raw) return DEFAULT_SETTINGS
		const parsed = JSON.parse(raw) as Partial<AppSettings>
		return {
			gameMode: parsed.gameMode === "FEN" ? "FEN" : "Standard",
			engineType: parsed.engineType === "ASM" ? "ASM" : "Single",
			color: parsed.color === "Black" ? "Black" : "White",
			multiLines: Math.min(Math.max(Number(parsed.multiLines) || 3, 1), 5),
			maxDepth: parsed.maxDepth === -1 ? -1 : Math.min(Math.max(Number(parsed.maxDepth) || -1, 1), 30),
			useCloudEval: parsed.useCloudEval !== false,
			overlayHidden: Boolean(parsed.overlayHidden),
		}
	} catch {
		return DEFAULT_SETTINGS
	}
}

function uciToSanLine(fen: string, uciMoves: string[]): string[] {
	const clone = new Chess()
	try {
		clone.load(fen)
	} catch {
		return uciMoves
	}
	const sans: string[] = []
	for (const uci of uciMoves.slice(0, 8)) {
		if (uci.length < 4) break
		try {
			const result = clone.move({
				from: uci.slice(0, 2) as Square,
				to: uci.slice(2, 4) as Square,
				promotion: uci.length > 4 ? uci[4] : undefined,
			})
			if (!result) break
			sans.push(result.san)
		} catch {
			break
		}
	}
	return sans
}

type RouteMode = "store" | "activate" | "admin" | "studio"

function detectInitialRoute(): RouteMode {
	if (typeof window === "undefined") return "store"
	const params = new URLSearchParams(window.location.search)
	if (params.get("activate") === "1") return "activate"
	const view = params.get("view")
	if (view === "admin") return "admin"
	if (view === "studio" || params.get("fen") || params.get("pgn") || params.get("text")) return "studio"
	return "store"
}

export const App: React.FC = () => {
	const [routeMode, setRouteMode] = useState<RouteMode>(detectInitialRoute)
	const [storeSettings, setStoreSettings] = useState<StoreSettings>(DEFAULT_STORE_SETTINGS)
	const [authReady, setAuthReady] = useState(false)
	const [fbUser, setFbUser] = useState<User | null>(null)
	const [userProfile, setUserProfile] = useState<UserProfile | null>(null)
	const [isAdmin, setIsAdmin] = useState(false)
	const [checkoutOpen, setCheckoutOpen] = useState(false)
	const [checkoutPlan, setCheckoutPlan] = useState<LicensePlan>("yearly")
	const [prefillKey, setPrefillKey] = useState("")
	const deviceId = useMemo(() => getOrCreateDeviceId(), [])
	const isAndroidBridge = useMemo(() => Boolean(getExternalAndroidDeviceId()), [])

	const [settings, setSettings] = useState<AppSettings>(loadSettings)
	const [activeTab, setActiveTab] = useState<TabId>("board")
	const [desktopTab, setDesktopTab] = useState<Exclude<TabId, "board">>("lines")

	// Game state: list of SAN moves from startFen + active ply cursor
	const [startFen, setStartFen] = useState<string>(() => {
		try {
			return localStorage.getItem(GAME_START_FEN_KEY) || new Chess().fen()
		} catch {
			return new Chess().fen()
		}
	})
	const [historyMoves, setHistoryMoves] = useState<string[]>(() => {
		try {
			const savedFen = localStorage.getItem(GAME_FEN_KEY)
			if (savedFen && localStorage.getItem(GAME_START_FEN_KEY)) {
				const rawPgn = localStorage.getItem(GAME_PGN_KEY)
				if (rawPgn) {
					const c = new Chess()
					c.loadPgn(rawPgn)
					return c.history()
				}
				return []
			}
			const c = new Chess()
			c.loadPgn("1. e4 e5 2. Nf3 Nc6 3. Bb5 a6")
			return c.history()
		} catch {
			return ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6"]
		}
	})
	const [ply, setPly] = useState<number>(() => historyMoves.length)

	const [isAnalyzing, setIsAnalyzing] = useState(false)
	const [isStopping, setIsStopping] = useState(false)
	const [overlayOpen, setOverlayOpen] = useState(false)
	const [evalData, setEvalData] = useState<EvalSnapshot>(EMPTY_EVAL)
	const [importInput, setImportInput] = useState("")
	const [importError, setImportError] = useState<string | null>(null)
	const [toastMsg, setToastMsg] = useState<string | null>(null)

	const runnerRef = useRef<StockfishRunner | null>(null)
	const abortRef = useRef<AbortController | null>(null)
	const toastTimerRef = useRef<number | null>(null)

	const showToast = useCallback((msg: string) => {
		setToastMsg(msg)
		if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
		toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2600)
	}, [])

	// Load public storefront settings once on boot
	useEffect(() => {
		loadStoreSettings()
			.then((data) => setStoreSettings(data))
			.catch(() => {
				// Keep sensible defaults if offline/uninitialized
			})
	}, [])

	// Subscribe to Firebase Auth & hydrate user profile/admin status
	useEffect(() => {
		const unsub = onAuthStateChanged(auth, async (nextUser) => {
			setFbUser(nextUser)
			if (!nextUser) {
				setUserProfile(null)
				setIsAdmin(false)
				setAuthReady(true)
				return
			}
			try {
				const [prof, adminFlag] = await Promise.all([
					loadOrCreateUserProfile(nextUser),
					checkIsAdmin(nextUser),
				])
				setUserProfile(prof)
				setIsAdmin(adminFlag)
				if (isAndroidBridge && isLicenseCurrentlyValid(prof) && prof.boundDeviceId === deviceId) {
					notifyAndroidActivated({
						keyId: prof.activeKeyId,
						uid: prof.uid,
						plan:
							prof.licensePlan === "monthly" || prof.licensePlan === "yearly"
								? prof.licensePlan
								: "lifetime",
						deviceId,
						expiresAtMs: prof.expiresAtMs,
					})
				}
			} catch {
				// Errors logged by handleFirestoreError
			} finally {
				setAuthReady(true)
			}
		})
		return () => unsub()
	}, [deviceId, isAndroidBridge])

	const hasStudioAccess = isAdmin || isLicenseCurrentlyValid(userProfile)

	const handleSignIn = useCallback(async () => {
		try {
			await signInWithPopup(auth, googleProvider)
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Sign-in cancelled."
			if (!msg.includes("popup-closed-by-user")) {
				showToast("Google sign-in failed. Please allow popups and try again.")
			}
		}
	}, [showToast])

	const handleSignOut = useCallback(async () => {
		try {
			await signOut(auth)
			setRouteMode("store")
			showToast("Signed out")
		} catch {
			showToast("Sign-out failed")
		}
	}, [showToast])

	const handleOpenCheckout = useCallback((plan: LicensePlan) => {
		setCheckoutPlan(plan)
		setCheckoutOpen(true)
	}, [])

	// Persist settings
	useEffect(() => {
		try {
			localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
		} catch {
			// Ignore storage quota errors
		}
	}, [settings])

	// Build current chess position from startFen + historyMoves[0..ply]
	const chess = useMemo(() => {
		const c = new Chess()
		try {
			c.load(startFen)
		} catch {
			c.reset()
		}
		for (let i = 0; i < Math.min(ply, historyMoves.length); i++) {
			try {
				c.move(historyMoves[i])
			} catch {
				break
			}
		}
		return c
	}, [startFen, historyMoves, ply])

	const currentFen = chess.fen()
	const currentPgn = useMemo(() => {
		const full = new Chess()
		try {
			full.load(startFen)
		} catch {
			full.reset()
		}
		for (let i = 0; i < Math.min(ply, historyMoves.length); i++) {
			try {
				full.move(historyMoves[i])
			} catch {
				break
			}
		}
		return full.pgn()
	}, [startFen, historyMoves, ply])

	const lastMove = useMemo(() => {
		const hist = chess.history({ verbose: true })
		const last = hist[hist.length - 1]
		return last ? { from: last.from, to: last.to } : null
	}, [chess])

	// Persist game state
	useEffect(() => {
		try {
			localStorage.setItem(GAME_START_FEN_KEY, startFen)
			localStorage.setItem(GAME_FEN_KEY, currentFen)
			localStorage.setItem(GAME_PGN_KEY, currentPgn)
		} catch {
			// Ignore storage quota errors
		}
	}, [startFen, currentFen, currentPgn])

	// Handle incoming shared PGN/FEN query params (mobile shortcut)
	useEffect(() => {
		const params = new URLSearchParams(window.location.search)
		const sharedFen = params.get("fen")
		const sharedPgn = params.get("pgn") || params.get("text")
		if (sharedFen) {
			try {
				const c = new Chess()
				c.load(sharedFen.trim())
				setStartFen(c.fen())
				setHistoryMoves([])
				setPly(0)
				setSettings((s) => ({ ...s, gameMode: "FEN" }))
				showToast("Loaded shared FEN position.")
			} catch {
				// Ignore invalid shared param
			}
		} else if (sharedPgn) {
			try {
				const c = new Chess()
				c.loadPgn(sharedPgn.trim())
				const moves = c.history()
				setStartFen(new Chess().fen())
				setHistoryMoves(moves)
				setPly(moves.length)
				setSettings((s) => ({ ...s, gameMode: "Standard" }))
				showToast("Loaded shared PGN game.")
			} catch {
				// Ignore invalid shared param
			}
		}
	}, [showToast])

	const stopAnalysis = useCallback(() => {
		setIsStopping(true)
		abortRef.current?.abort()
		abortRef.current = null
		runnerRef.current?.stop()
		window.setTimeout(() => {
			setIsAnalyzing(false)
			setIsStopping(false)
		}, 120)
	}, [])

	const runAnalysis = useCallback(
		async (targetFen: string, targetTurn: "w" | "b", activeSettings: AppSettings) => {
			abortRef.current?.abort()
			runnerRef.current?.stop()
			if (!runnerRef.current) runnerRef.current = new StockfishRunner()

			setIsAnalyzing(true)
			setIsStopping(false)

			const boardForEval = new Chess()
			try {
				boardForEval.load(targetFen)
			} catch {
				setIsAnalyzing(false)
				showToast("Invalid board position.")
				return
			}

			if (boardForEval.isCheckmate()) {
				setEvalData({
					depth: 0,
					evaluation: targetTurn === "w" ? "M-0" : "M0",
					bestMove: "Mate",
					source: null,
					lines: [],
				})
				setIsAnalyzing(false)
				return
			}
			if (boardForEval.isDraw()) {
				setEvalData({
					depth: 0,
					evaluation: "0.00",
					bestMove: "Draw",
					source: null,
					lines: [],
				})
				setIsAnalyzing(false)
				return
			}

			if (activeSettings.useCloudEval) {
				const controller = new AbortController()
				abortRef.current = controller
				const cloud = await fetchCloudEval(targetFen, activeSettings.multiLines, controller.signal)
				if (controller.signal.aborted) return
				if (cloud && (activeSettings.maxDepth === -1 || cloud.depth <= activeSettings.maxDepth)) {
					setEvalData(cloud)
					return
				}
			}

			runnerRef.current.analyze({
				fen: targetFen,
				turn: targetTurn,
				engineType: activeSettings.engineType,
				multiLines: activeSettings.multiLines,
				maxDepth: activeSettings.maxDepth,
				onUpdate: (snapshot) => {
					setEvalData(snapshot)
				},
				onError: (msg) => {
					showToast(msg)
					setIsAnalyzing(false)
				},
			})
		},
		[showToast],
	)

	// Single source of truth for starting/re-running analysis when state or engine settings change
	const lastFenRef = useRef<string>("")
	const settingsRef = useRef(settings)
	settingsRef.current = settings

	useEffect(() => {
		if (!isAnalyzing || isStopping) return
		const activeSettings = settingsRef.current
		const positionChanged = lastFenRef.current !== currentFen
		lastFenRef.current = currentFen
		if (positionChanged) {
			runAnalysis(currentFen, chess.turn(), activeSettings)
			return
		}
		const timer = window.setTimeout(() => {
			runAnalysis(currentFen, chess.turn(), settingsRef.current)
		}, 180)
		return () => window.clearTimeout(timer)
	}, [currentFen, settings.engineType, settings.multiLines, settings.maxDepth, settings.useCloudEval, isAnalyzing, isStopping, chess, runAnalysis])

	// Cleanup worker on unmount
	useEffect(() => {
		return () => {
			abortRef.current?.abort()
			runnerRef.current?.stop()
		}
	}, [])

	// Preserve Shift+A shortcut to hide/show arrows overlay
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			const tag = (e.target as HTMLElement | null)?.tagName
			if (tag === "INPUT" || tag === "TEXTAREA") return
			if (e.shiftKey && e.key.toLowerCase() === "a") {
				e.preventDefault()
				setSettings((s) => {
					const nextHidden = !s.overlayHidden
					showToast(nextHidden ? "Arrows hidden (Shift+A to show)" : "Arrows visible")
					return { ...s, overlayHidden: nextHidden }
				})
			}
		}
		window.addEventListener("keydown", onKeyDown)
		return () => window.removeEventListener("keydown", onKeyDown)
	}, [showToast])

	const handleMove = useCallback(
		(from: Square, to: Square, promotion?: string) => {
			const next = new Chess()
			try {
				next.load(currentFen)
			} catch {
				return false
			}
			try {
				const moved = next.move({ from, to, promotion })
				if (!moved) return false
				const updated = historyMoves.slice(0, ply)
				updated.push(moved.san)
				setHistoryMoves(updated)
				setPly(updated.length)
				return true
			} catch {
				return false
			}
		},
		[currentFen, historyMoves, ply],
	)

	const handlePlayUciMove = useCallback(
		(uci: string) => {
			if (uci.length < 4) return
			const ok = handleMove(uci.slice(0, 2) as Square, uci.slice(2, 4) as Square, uci.length > 4 ? uci[4] : undefined)
			if (ok) showToast(`Played ${uci}`)
		},
		[handleMove, showToast],
	)

	const handleCopy = useCallback(
		async (text: string, label: string) => {
			try {
				await navigator.clipboard.writeText(text)
				showToast(`${label} copied to clipboard`)
			} catch {
				const ta = document.createElement("textarea")
				ta.value = text
				document.body.appendChild(ta)
				ta.select()
				document.execCommand("copy")
				ta.remove()
				showToast(`${label} copied to clipboard`)
			}
		},
		[showToast],
	)

	const handleOpenLichess = useCallback(() => {
		const url = `https://lichess.org/analysis/standard/${currentFen.replaceAll(" ", "_")}`
		window.open(url, "_blank", "noopener,noreferrer")
	}, [currentFen])

	const handleImportSubmit = useCallback(
		(raw: string) => {
			const text = raw.trim()
			setImportError(null)
			if (!text) {
				setImportError("Paste a FEN string or PGN move list first.")
				return
			}

			// Detect FEN first
			const looksLikeFen = text.split("/").length === 8 && !text.includes("1.")
			if (looksLikeFen || settings.gameMode === "FEN") {
				try {
					const c = new Chess()
					c.load(text)
					setStartFen(c.fen())
					setHistoryMoves([])
					setPly(0)
					setSettings((s) => ({ ...s, gameMode: "FEN" }))
					setActiveTab("board")
					setDesktopTab("lines")
					setEvalData(EMPTY_EVAL)
					showToast("Loaded FEN position")
					return
				} catch {
					if (settings.gameMode === "FEN" && looksLikeFen) {
						setImportError("Invalid FEN string. Check piece placement and side to move.")
						return
					}
				}
			}

			// Otherwise parse as PGN
			try {
				const c = new Chess()
				c.loadPgn(text)
				const moves = c.history()
				setStartFen(new Chess().fen())
				setHistoryMoves(moves)
				setPly(moves.length)
				setSettings((s) => ({ ...s, gameMode: "Standard" }))
				setActiveTab("board")
				setDesktopTab("lines")
				setEvalData(EMPTY_EVAL)
				showToast(`Loaded ${moves.length} half-moves`)
			} catch {
				setImportError("Could not parse as PGN or FEN. Make sure moves use standard notation.")
			}
		},
		[settings.gameMode, showToast],
	)

	const handlePasteClipboard = useCallback(async () => {
		try {
			const text = await navigator.clipboard.readText()
			setImportInput(text)
			setImportError(null)
		} catch {
			showToast("Clipboard access denied — paste manually")
		}
	}, [showToast])

	const handleToggleAnalysis = useCallback(() => {
		if (isStopping) return
		if (isAnalyzing) {
			stopAnalysis()
		} else {
			lastFenRef.current = ""
			setIsAnalyzing(true)
		}
	}, [isStopping, isAnalyzing, stopAnalysis])

	const topEvalMeta = evalData.lines[0] ?? { cp: null, mate: null }
	const bestMoveSan = useMemo(() => {
		if (!evalData.bestMove || evalData.bestMove === "—" || evalData.bestMove === "Mate" || evalData.bestMove === "Draw") {
			return evalData.bestMove
		}
		const san = uciToSanLine(currentFen, [evalData.bestMove])
		return san[0] ?? evalData.bestMove
	}, [currentFen, evalData.bestMove])

	const depthDisplay = useMemo(() => {
		if (evalData.depth === 0) return "0"
		if (evalData.source === "cloud") return `${evalData.depth} · Cloud`
		if (evalData.source === "wasm") return `${evalData.depth} · WASM`
		if (evalData.source === "asm") return `${evalData.depth} · ASM`
		return `${evalData.depth}`
	}, [evalData.depth, evalData.source])

	const movePairs = useMemo(() => {
		const pairs: Array<{ num: number; white?: { san: string; ply: number }; black?: { san: string; ply: number } }> = []
		for (let i = 0; i < historyMoves.length; i += 2) {
			pairs.push({
				num: Math.floor(i / 2) + 1,
				white: { san: historyMoves[i], ply: i + 1 },
				black: historyMoves[i + 1] ? { san: historyMoves[i + 1], ply: i + 2 } : undefined,
			})
		}
		return pairs
	}, [historyMoves])

	const renderLinesPanel = () => (
		<div className="space-y-5">
			<section>
				<div className="mb-2.5 flex items-center justify-between">
					<h2 className="text-sm font-semibold text-white">Candidate lines</h2>
					<span className="font-mono text-xs tabular-nums text-gray-400">
						{evalData.lines.length > 0 ? `Depth ${depthDisplay}` : "Idle"}
					</span>
				</div>

				{evalData.lines.length === 0 ? (
					<div className="rounded-xl bg-[#1a1d21] p-4 text-sm text-gray-400 ring-1 ring-white/8">
						{isAnalyzing
							? "Searching position..."
							: "Tap Start analysis to compute ranked lines and move arrows."}
					</div>
				) : (
					<div className="divide-y divide-white/8 overflow-hidden rounded-xl bg-[#1a1d21] ring-1 ring-white/8">
						{evalData.lines.slice(0, settings.multiLines).map((line) => {
							const sanLine = uciToSanLine(currentFen, line.moves)
							const firstUci = line.moves[0]
							return (
								<button
									key={line.multipv}
									type="button"
									onClick={() => firstUci && handlePlayUciMove(firstUci)}
									className="flex w-full items-start gap-3 px-4 py-3 text-left transition hover:bg-white/5 active:bg-white/8"
								>
									<span className="w-12 shrink-0 font-mono text-sm font-semibold tabular-nums text-emerald-400">
										{line.evaluation}
									</span>
									<div className="min-w-0 flex-1">
										<p className="truncate font-mono text-xs text-gray-200">
											{sanLine.length > 0 ? sanLine.join(" ") : line.moves.slice(0, 6).join(" ")}
										</p>
										<p className="mt-1 text-[11px] text-gray-500">
											Line {line.multipv} · Tap to play {sanLine[0] ?? firstUci}
										</p>
									</div>
								</button>
							)
						})}
					</div>
				)}
			</section>

			<section>
				<div className="mb-2.5 flex items-center justify-between">
					<h2 className="text-sm font-semibold text-white">Move list</h2>
					<span className="text-xs tabular-nums text-gray-400">
						{historyMoves.length} half-moves
					</span>
				</div>

				{movePairs.length === 0 ? (
					<div className="rounded-xl bg-[#1a1d21] p-4 text-sm text-gray-400 ring-1 ring-white/8">
						No moves played yet. Tap pieces on the board or import a PGN.
					</div>
				) : (
					<div className="max-h-60 overflow-y-auto rounded-xl bg-[#1a1d21] p-2 ring-1 ring-white/8">
						<div className="grid grid-cols-[2.25rem_1fr_1fr] items-center gap-1 font-mono text-xs tabular-nums">
							{movePairs.map((pair) => (
								<React.Fragment key={pair.num}>
									<span className="px-1 text-right text-gray-500">{pair.num}.</span>
									<button
										type="button"
										onClick={() => pair.white && setPly(pair.white.ply)}
										className={`min-h-[36px] rounded-lg px-2.5 text-left transition ${
											ply === pair.white?.ply
												? "bg-emerald-500/20 font-semibold text-emerald-300"
												: "text-gray-200 hover:bg-white/5"
										}`}
									>
										{pair.white?.san}
									</button>
									{pair.black ? (
										<button
											type="button"
											onClick={() => setPly(pair.black!.ply)}
											className={`min-h-[36px] rounded-lg px-2.5 text-left transition ${
												ply === pair.black.ply
													? "bg-emerald-500/20 font-semibold text-emerald-300"
													: "text-gray-200 hover:bg-white/5"
											}`}
										>
											{pair.black.san}
										</button>
									) : (
										<span />
									)}
								</React.Fragment>
							))}
						</div>
					</div>
				)}
			</section>
		</div>
	)

	const renderEnginePanel = () => (
		<div className="space-y-4">
			{/* Game Mode */}
			<div className="rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
				<div className="mb-2.5 flex items-center justify-between">
					<span className="text-sm font-semibold text-white">Game mode</span>
					<span className="text-xs text-gray-400">{settings.gameMode}</span>
				</div>
				<div className="grid grid-cols-2 gap-1.5 rounded-lg bg-[#111315] p-1">
					{(["Standard", "FEN"] as const).map((mode) => (
						<button
							key={mode}
							type="button"
							onClick={() => setSettings((s) => ({ ...s, gameMode: mode }))}
							className={`min-h-[44px] rounded-md text-sm font-semibold transition whitespace-nowrap ${
								settings.gameMode === mode
									? "bg-[#262a30] text-white"
									: "text-gray-400 hover:text-gray-200"
							}`}
						>
							{mode}
						</button>
					))}
				</div>
			</div>

			{/* Engine Type */}
			<div className="rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
				<div className="mb-2.5 flex items-center justify-between">
					<span className="text-sm font-semibold text-white">Engine</span>
					<span className="text-xs text-gray-400">
						{settings.engineType === "Single" ? "Single WASM" : "ASM JS"}
					</span>
				</div>
				<div className="grid grid-cols-2 gap-1.5 rounded-lg bg-[#111315] p-1">
					<button
						type="button"
						onClick={() => setSettings((s) => ({ ...s, engineType: "Single" }))}
						className={`min-h-[44px] rounded-md text-sm font-semibold transition whitespace-nowrap ${
							settings.engineType === "Single"
								? "bg-[#262a30] text-white"
								: "text-gray-400 hover:text-gray-200"
						}`}
					>
						Single thread
					</button>
					<button
						type="button"
						onClick={() => setSettings((s) => ({ ...s, engineType: "ASM" }))}
						className={`min-h-[44px] rounded-md text-sm font-semibold transition whitespace-nowrap ${
							settings.engineType === "ASM"
								? "bg-[#262a30] text-white"
								: "text-gray-400 hover:text-gray-200"
						}`}
					>
						ASM
					</button>
				</div>
			</div>

			{/* Perspective Color */}
			<div className="rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
				<div className="mb-2.5 flex items-center justify-between">
					<span className="text-sm font-semibold text-white">Perspective</span>
					<span className="text-xs text-gray-400">{settings.color}</span>
				</div>
				<div className="grid grid-cols-2 gap-1.5 rounded-lg bg-[#111315] p-1">
					{(["White", "Black"] as const).map((color) => (
						<button
							key={color}
							type="button"
							onClick={() => setSettings((s) => ({ ...s, color }))}
							className={`min-h-[44px] rounded-md text-sm font-semibold transition whitespace-nowrap ${
								settings.color === color
									? "bg-[#262a30] text-white"
									: "text-gray-400 hover:text-gray-200"
							}`}
						>
							{color}
						</button>
					))}
				</div>
			</div>

			{/* Multi Lines & Max Depth */}
			<div className="space-y-4 rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
				<div className="flex items-center justify-between">
					<div>
						<span className="text-sm font-semibold text-white">Multi lines</span>
						<p className="text-xs text-gray-400">Up to 5 arrows ranked by strength</p>
					</div>
					<div className="flex items-center gap-2">
						<button
							type="button"
							aria-label="Decrease multi lines"
							onClick={() =>
								setSettings((s) => ({ ...s, multiLines: Math.max(1, s.multiLines - 1) }))
							}
							className="flex h-11 w-11 items-center justify-center rounded-lg bg-[#262a30] text-white transition hover:bg-[#32373f] active:scale-95"
						>
							<Minus className="h-4 w-4" />
						</button>
						<span className="w-6 text-center font-mono text-base font-semibold tabular-nums text-white">
							{settings.multiLines}
						</span>
						<button
							type="button"
							aria-label="Increase multi lines"
							onClick={() =>
								setSettings((s) => ({ ...s, multiLines: Math.min(5, s.multiLines + 1) }))
							}
							className="flex h-11 w-11 items-center justify-center rounded-lg bg-[#262a30] text-white transition hover:bg-[#32373f] active:scale-95"
						>
							<Plus className="h-4 w-4" />
						</button>
					</div>
				</div>

				<div className="border-t border-white/8 pt-4">
					<div className="mb-3 flex items-center justify-between">
						<span className="text-sm font-semibold text-white">Max depth</span>
						<span className="font-mono text-sm font-semibold tabular-nums text-emerald-400">
							{settings.maxDepth === -1 ? "∞" : settings.maxDepth}
						</span>
					</div>
					<input
						type="range"
						min={1}
						max={31}
						value={settings.maxDepth === -1 ? 31 : settings.maxDepth}
						onChange={(e) => {
							const val = Number(e.target.value)
							setSettings((s) => ({ ...s, maxDepth: val === 31 ? -1 : val }))
						}}
						aria-label="Max depth"
						className="depth-slider"
					/>
					<div className="mt-1.5 flex justify-between font-mono text-[11px] tabular-nums text-gray-500">
						<span>1</span>
						<span>15</span>
						<span>∞</span>
					</div>
				</div>

				<div className="flex items-center justify-between border-t border-white/8 pt-4">
					<div>
						<span className="text-sm font-semibold text-white">Lichess cloud eval</span>
						<p className="text-xs text-gray-400">Instant depth 40+ opening lines</p>
					</div>
					<button
						type="button"
						role="switch"
						aria-checked={settings.useCloudEval}
						onClick={() => setSettings((s) => ({ ...s, useCloudEval: !s.useCloudEval }))}
						className={`relative h-8 w-14 shrink-0 rounded-full transition-colors ${
							settings.useCloudEval ? "bg-emerald-500" : "bg-[#2c3138]"
						}`}
					>
						<span
							className={`absolute top-1 left-1 h-6 w-6 rounded-full bg-white shadow-sm transition-transform ${
								settings.useCloudEval ? "translate-x-6" : "translate-x-0"
							}`}
						/>
					</button>
				</div>

				<div className="flex items-center justify-between border-t border-white/8 pt-4">
					<div>
						<span className="text-sm font-semibold text-white">Arrow overlay</span>
						<p className="text-xs text-gray-400">Toggle anytime (Shift+A)</p>
					</div>
					<button
						type="button"
						role="switch"
						aria-checked={!settings.overlayHidden}
						onClick={() => setSettings((s) => ({ ...s, overlayHidden: !s.overlayHidden }))}
						className={`relative h-8 w-14 shrink-0 rounded-full transition-colors ${
							!settings.overlayHidden ? "bg-emerald-500" : "bg-[#2c3138]"
						}`}
					>
						<span
							className={`absolute top-1 left-1 h-6 w-6 rounded-full bg-white shadow-sm transition-transform ${
								!settings.overlayHidden ? "translate-x-6" : "translate-x-0"
							}`}
						/>
					</button>
				</div>
			</div>

			{/* Export / Share actions matching original popup */}
			<div className="grid grid-cols-2 gap-2">
				<button
					type="button"
					onClick={() => handleCopy(currentFen, "FEN")}
					className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#1a1d21] px-4 text-sm font-semibold text-gray-100 ring-1 ring-white/8 transition hover:bg-[#23272d]"
				>
					<Copy className="h-4 w-4 text-gray-400" />
					Copy FEN
				</button>
				<button
					type="button"
					onClick={() => handleCopy(currentPgn || currentFen, "PGN")}
					className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#1a1d21] px-4 text-sm font-semibold text-gray-100 ring-1 ring-white/8 transition hover:bg-[#23272d]"
				>
					<Copy className="h-4 w-4 text-gray-400" />
					Copy PGN
				</button>
			</div>

			<button
				type="button"
				onClick={handleOpenLichess}
				className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#1a1d21] px-4 text-sm font-semibold text-gray-100 ring-1 ring-white/8 transition hover:bg-[#23272d]"
			>
				<ExternalLink className="h-4 w-4 text-emerald-400" />
				Open in Lichess
			</button>
		</div>
	)

	const renderImportPanel = () => (
		<div className="space-y-4">
			<div className="rounded-xl bg-[#1a1d21] p-4 ring-1 ring-white/8">
				<div className="mb-2 flex items-center justify-between gap-2">
					<h2 className="text-sm font-semibold text-white">Paste PGN or FEN</h2>
					<button
						type="button"
						onClick={handlePasteClipboard}
						className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#262a30] px-3 text-xs font-semibold text-gray-200 transition hover:bg-[#32373f]"
					>
						<ClipboardPaste className="h-3.5 w-3.5" />
						Paste
					</button>
				</div>
				<textarea
					rows={4}
					value={importInput}
					onChange={(e) => {
						setImportInput(e.target.value)
						setImportError(null)
					}}
					placeholder="Paste a FEN string or PGN moves (e.g. 1. e4 e5 2. Nf3 Nc6)"
					className="w-full rounded-lg bg-[#111315] p-3 font-mono text-xs text-gray-100 placeholder:text-gray-500 ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-emerald-500"
				/>
				{importError && <p className="mt-2 text-xs text-red-400">{importError}</p>}
				<div className="mt-3 grid grid-cols-2 gap-2">
					<button
						type="button"
						onClick={() => handleImportSubmit(importInput)}
						className="min-h-[44px] rounded-xl bg-emerald-500 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400 active:scale-[0.98]"
					>
						Load position
					</button>
					<button
						type="button"
						onClick={() => {
							setStartFen(new Chess().fen())
							setHistoryMoves([])
							setPly(0)
							setEvalData(EMPTY_EVAL)
							setImportInput("")
							setImportError(null)
							setActiveTab("board")
							setDesktopTab("lines")
							showToast("Board reset to start")
						}}
						className="min-h-[44px] rounded-xl bg-[#262a30] text-sm font-semibold text-white transition hover:bg-[#32373f]"
					>
						Start position
					</button>
				</div>
			</div>

			<section>
				<h2 className="mb-2.5 text-sm font-semibold text-white">Quick positions</h2>
				<div className="divide-y divide-white/8 overflow-hidden rounded-xl bg-[#1a1d21] ring-1 ring-white/8">
					{SAMPLE_OPENINGS.map((sample) => (
						<button
							key={sample.name}
							type="button"
							onClick={() => {
								const value = sample.fen ?? sample.pgn ?? ""
								setImportInput(value)
								handleImportSubmit(value)
							}}
							className="flex min-h-[56px] w-full flex-col justify-center px-4 py-2.5 text-left transition hover:bg-white/5"
						>
							<span className="text-sm font-semibold text-gray-100">{sample.name}</span>
							<span className="mt-0.5 truncate font-mono text-[11px] text-gray-400">
								{sample.subtitle}
							</span>
						</button>
					))}
				</div>
			</section>

			<PWAInstallButton variant="card" />
		</div>
	)

	const renderBoardWorkspace = () => (
		<div className="flex flex-col gap-3">
			<ChessBoard
				chess={chess}
				orientation={settings.color}
				lastMove={lastMove}
				lines={evalData.lines}
				multiLines={settings.multiLines}
				overlayHidden={settings.overlayHidden}
				evaluation={{ cp: topEvalMeta.cp, mate: topEvalMeta.mate, text: evalData.evaluation }}
				onMove={handleMove}
			/>

			{/* Clean unboxed evaluation strip */}
			<div className="grid grid-cols-3 divide-x divide-white/8 rounded-xl bg-[#1a1d21] py-2.5 text-center ring-1 ring-white/8">
				<div className="px-2">
					<p className="text-[11px] text-gray-400">Best move</p>
					<p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-white truncate">
						{bestMoveSan}
					</p>
				</div>
				<div className="px-2">
					<p className="text-[11px] text-gray-400">Eval (White)</p>
					<p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-emerald-400">
						{evalData.evaluation}
					</p>
				</div>
				<div className="px-2">
					<p className="text-[11px] text-gray-400">Depth</p>
					<p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-white truncate">
						{depthDisplay}
					</p>
				</div>
			</div>

			{/* Tactile move navigation controls */}
			<div className="grid grid-cols-4 gap-2">
				<button
					type="button"
					onClick={() => setPly(0)}
					disabled={ply === 0}
					aria-label="Go to start"
					className="flex min-h-[44px] items-center justify-center rounded-xl bg-[#1a1d21] text-gray-200 ring-1 ring-white/8 transition hover:bg-[#23272d] disabled:opacity-40"
				>
					<RotateCcw className="h-4 w-4" />
				</button>
				<button
					type="button"
					onClick={() => setPly((p) => Math.max(0, p - 1))}
					disabled={ply === 0}
					aria-label="Previous move"
					className="flex min-h-[44px] items-center justify-center rounded-xl bg-[#1a1d21] text-gray-200 ring-1 ring-white/8 transition hover:bg-[#23272d] disabled:opacity-40"
				>
					<SkipBack className="h-4 w-4" />
				</button>
				<button
					type="button"
					onClick={() => setPly((p) => Math.min(historyMoves.length, p + 1))}
					disabled={ply >= historyMoves.length}
					aria-label="Next move"
					className="flex min-h-[44px] items-center justify-center rounded-xl bg-[#1a1d21] text-gray-200 ring-1 ring-white/8 transition hover:bg-[#23272d] disabled:opacity-40"
				>
					<SkipForward className="h-4 w-4" />
				</button>
				<button
					type="button"
					onClick={() =>
						setSettings((s) => ({ ...s, color: s.color === "White" ? "Black" : "White" }))
					}
					aria-label="Flip board"
					className="flex min-h-[44px] items-center justify-center rounded-xl bg-[#1a1d21] text-gray-200 ring-1 ring-white/8 transition hover:bg-[#23272d]"
				>
					<FlipVertical2 className="h-4 w-4" />
				</button>
			</div>

			{/* Primary Start / Stop & Start Overlay controls */}
			<div className="grid grid-cols-[1fr_auto] gap-2">
				<button
					type="button"
					onClick={handleToggleAnalysis}
					disabled={isStopping}
					className={`inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition active:scale-[0.98] whitespace-nowrap ${
						isAnalyzing
							? "bg-red-500 text-white hover:bg-red-400"
							: "bg-emerald-500 text-[#0b0d10] hover:bg-emerald-400"
					}`}
				>
					{isStopping ? (
						"Stopping..."
					) : isAnalyzing ? (
						<>
							<StopIcon className="h-4 w-4 fill-current" />
							Stop analysis
						</>
					) : (
						<>
							<Play className="h-4 w-4 fill-current" />
							Start analysis
						</>
					)}
				</button>

				<button
					type="button"
					onClick={() => {
						const next = !overlayOpen
						setOverlayOpen(next)
						if (next && !isAnalyzing) {
							lastFenRef.current = ""
							setIsAnalyzing(true)
							showToast("Overlay started — engine active")
						}
					}}
					className={`inline-flex min-h-[48px] shrink-0 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold ring-1 transition active:scale-[0.98] whitespace-nowrap ${
						overlayOpen
							? "bg-[#262a30] text-emerald-400 ring-emerald-500/40"
							: "bg-[#1a1d21] text-gray-100 ring-white/10 hover:bg-[#23272d]"
					}`}
				>
					<Layers className="h-4 w-4" />
					{overlayOpen ? "Overlay on" : "Start overlay"}
				</button>
			</div>

			{/* Turn metadata & desktop quick copy row */}
			<div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-gray-400">
				<span>
					{chess.turn() === "w" ? "White" : "Black"} to move · Move {chess.moveNumber()}
					{chess.isCheck() && !chess.isCheckmate() ? " · Check" : ""}
					{chess.isCheckmate() ? " · Checkmate" : ""}
				</span>
				<div className="hidden items-center gap-3 lg:flex">
					<button
						type="button"
						onClick={() => handleCopy(currentFen, "FEN")}
						className="font-medium text-gray-300 hover:text-white"
					>
						Copy FEN
					</button>
					<button
						type="button"
						onClick={() => handleCopy(currentPgn || currentFen, "PGN")}
						className="font-medium text-gray-300 hover:text-white"
					>
						Copy PGN
					</button>
					<button
						type="button"
						onClick={handleOpenLichess}
						className="font-medium text-emerald-400 hover:text-emerald-300"
					>
						Lichess
					</button>
				</div>
			</div>
		</div>
	)

	const renderToast = () =>
		toastMsg ? (
			<div
				role="status"
				className="pointer-events-none fixed top-16 left-1/2 z-[60] -translate-x-1/2 rounded-xl bg-[#262a30] px-4 py-2 text-xs font-semibold text-white shadow-xl ring-1 ring-white/12 whitespace-nowrap"
			>
				{toastMsg}
			</div>
		) : null

	const renderCheckout = () => (
		<CheckoutModal
			open={checkoutOpen}
			initialPlan={checkoutPlan}
			settings={storeSettings}
			user={fbUser}
			deviceId={deviceId}
			onClose={() => setCheckoutOpen(false)}
			onSignIn={handleSignIn}
			onUseKey={(keyId) => {
				setCheckoutOpen(false)
				setPrefillKey(keyId)
				setRouteMode("activate")
			}}
			onToast={showToast}
		/>
	)

	if (!authReady && (routeMode === "admin" || routeMode === "studio")) {
		return (
			<div className="flex min-h-[100dvh] items-center justify-center bg-[#111315] text-sm text-gray-400">
				Loading account...
			</div>
		)
	}

	if (routeMode === "admin" && isAdmin && fbUser) {
		return (
			<>
				<AdminPanel
					user={fbUser}
					settings={storeSettings}
					onSettingsUpdated={setStoreSettings}
					onBack={() => setRouteMode("store")}
					onToast={showToast}
				/>
				{renderCheckout()}
				{renderToast()}
			</>
		)
	}

	if (routeMode === "activate" || (routeMode === "studio" && !hasStudioAccess)) {
		return (
			<>
				<LicenseGate
					user={fbUser}
					deviceId={deviceId}
					isAndroidBridge={isAndroidBridge}
					prefillKey={prefillKey}
					onSignIn={handleSignIn}
					onActivated={(prof) => {
						setUserProfile(prof)
						showToast(
							isAndroidBridge
								? "Activated! Returning to Android app..."
								: "License activated! Welcome to ChessCompanion.",
						)
						if (!isAndroidBridge) setRouteMode("studio")
					}}
					onOpenCheckout={handleOpenCheckout}
					onBack={() => setRouteMode("store")}
				/>
				{renderCheckout()}
				{renderToast()}
			</>
		)
	}

	if (routeMode === "store" || routeMode === "admin") {
		return (
			<>
				<StoreLanding
					settings={storeSettings}
					user={fbUser}
					profile={userProfile}
					isAdmin={isAdmin}
					onSignIn={handleSignIn}
					onSignOut={handleSignOut}
					onOpenCheckout={handleOpenCheckout}
					onOpenRedeem={() => setRouteMode("activate")}
					onOpenStudio={() => setRouteMode(hasStudioAccess ? "studio" : "activate")}
					onOpenAdmin={() => setRouteMode("admin")}
				/>
				{renderCheckout()}
				{renderToast()}
			</>
		)
	}

	return (
		<div className="flex min-h-[100dvh] flex-col bg-[#111315] text-gray-100">
			{/* Compact sticky top header (48px, well within 15% mobile cap) */}
			<header className="sticky top-0 z-30 border-b border-white/8 bg-[#111315]/90 backdrop-blur-md pt-safe">
				<div className="mx-auto flex h-12 max-w-7xl items-center justify-between gap-4 px-4">
					<span className="truncate text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0">
						ChessCompanion
					</span>

					<div className="flex items-center gap-1.5 shrink-0">
						<button
							type="button"
							onClick={() => setRouteMode("store")}
							aria-label="Storefront"
							title="Storefront & license"
							className="flex h-10 w-10 items-center justify-center rounded-lg text-gray-300 transition hover:bg-white/8 hover:text-white"
						>
							<Store className="h-4.5 w-4.5" />
						</button>
						{isAdmin && (
							<button
								type="button"
								onClick={() => setRouteMode("admin")}
								aria-label="Owner Admin"
								title="Owner Admin Panel"
								className="flex h-10 w-10 items-center justify-center rounded-lg text-emerald-400 transition hover:bg-white/8"
							>
								<ShieldCheck className="h-4.5 w-4.5" />
							</button>
						)}
						<button
							type="button"
							onClick={() =>
								setSettings((s) => ({ ...s, overlayHidden: !s.overlayHidden }))
							}
							aria-label={settings.overlayHidden ? "Show arrows" : "Hide arrows"}
							title={settings.overlayHidden ? "Show arrows (Shift+A)" : "Hide arrows (Shift+A)"}
							className="flex h-10 w-10 items-center justify-center rounded-lg text-gray-300 transition hover:bg-white/8 hover:text-white"
						>
							{settings.overlayHidden ? <EyeOff className="h-4.5 w-4.5" /> : <Eye className="h-4.5 w-4.5" />}
						</button>
						<PWAInstallButton variant="compact" />
					</div>
				</div>
			</header>

			{/* Main content */}
			<main className="mx-auto w-full max-w-7xl flex-1 px-4 pt-3 pb-20 lg:px-6 lg:py-6">
				{/* Mobile tabbed view */}
				<div className="mx-auto max-w-[520px] lg:hidden">
					{activeTab === "board" && renderBoardWorkspace()}
					{activeTab === "lines" && renderLinesPanel()}
					{activeTab === "engine" && renderEnginePanel()}
					{activeTab === "import" && renderImportPanel()}
				</div>

				{/* Desktop full-width 2-column studio */}
				<div className="hidden lg:grid lg:grid-cols-[minmax(0,580px)_minmax(340px,1fr)] lg:items-start lg:justify-center lg:gap-8">
					{renderBoardWorkspace()}

					<div className="space-y-4">
						<div className="grid grid-cols-3 gap-1 rounded-xl bg-[#1a1d21] p-1 ring-1 ring-white/8">
							{(
								[
									{ id: "lines", label: "Lines" },
									{ id: "engine", label: "Engine" },
									{ id: "import", label: "Import" },
								] as const
							).map((tab) => (
								<button
									key={tab.id}
									type="button"
									onClick={() => setDesktopTab(tab.id)}
									className={`min-h-[42px] rounded-lg text-sm font-semibold transition whitespace-nowrap ${
										desktopTab === tab.id
											? "bg-[#262a30] text-white"
											: "text-gray-400 hover:text-gray-200"
									}`}
								>
									{tab.label}
								</button>
							))}
						</div>

						{desktopTab === "lines" && renderLinesPanel()}
						{desktopTab === "engine" && renderEnginePanel()}
						{desktopTab === "import" && renderImportPanel()}
					</div>
				</div>
			</main>

			{/* Fixed mobile bottom tab bar (56px + safe inset) */}
			<nav
				aria-label="Primary navigation"
				className="fixed right-0 bottom-0 left-0 z-30 border-t border-white/8 bg-[#111315]/92 backdrop-blur-md pb-safe lg:hidden"
			>
				<div className="grid h-14 grid-cols-4 items-center">
					{(
						[
							{ id: "board", label: "Board", icon: LayoutGrid },
							{ id: "lines", label: "Lines", icon: ListOrdered },
							{ id: "engine", label: "Engine", icon: SlidersHorizontal },
							{ id: "import", label: "Import", icon: Upload },
						] as const
					).map(({ id, label, icon: Icon }) => {
						const active = activeTab === id
						return (
							<button
								key={id}
								type="button"
								onClick={() => setActiveTab(id)}
								className={`flex min-h-[44px] flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition whitespace-nowrap ${
									active ? "text-emerald-400" : "text-gray-400 hover:text-gray-200"
								}`}
							>
								<Icon className="h-5 w-5" />
								<span>{label}</span>
							</button>
						)
					})}
				</div>
			</nav>

			<OfflineIndicator />

			{overlayOpen && (
				<FloatingOverlay
					bestMove={bestMoveSan}
					evaluation={evalData.evaluation}
					depthLabel={depthDisplay}
					isAnalyzing={isAnalyzing}
					isStopping={isStopping}
					settings={settings}
					onToggleAnalysis={handleToggleAnalysis}
					onToggleArrows={() => setSettings((s) => ({ ...s, overlayHidden: !s.overlayHidden }))}
					onFlipColor={() =>
						setSettings((s) => ({ ...s, color: s.color === "White" ? "Black" : "White" }))
					}
					onChangeMultiLines={(delta) =>
						setSettings((s) => ({
							...s,
							multiLines: Math.min(5, Math.max(1, s.multiLines + delta)),
						}))
					}
					onCopyFen={() => handleCopy(currentFen, "FEN")}
					onOpenLichess={handleOpenLichess}
					onClose={() => setOverlayOpen(false)}
				/>
			)}

			{renderCheckout()}
			{renderToast()}
		</div>
	)
}
