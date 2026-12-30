import { Chess } from "chess.js"
import { clearArrows, isArrowsAttached, loadArrows } from "./arrows.js"
import { getActiveBoardElement, getBoardKey, getChess, getPieceMapSnapshot, hasActivePremove, isBoardDragging, isChessPointActive, markChessPointDirty } from "./content.js"
import { cloudEval } from "./lichess.js"
import type { Config } from "./types.js"
import { colorLog } from "./util.js"
import { retrieveWindowVariable } from "./util_firefox.js"

const winEngine = window as unknown as { __ccLocalEngineReady?: boolean }
const localSingleEngine = winEngine.__ccLocalEngineReady ? `${window.location.origin}/__cc_engine__/stockfish.wasm.js` : null
const localAsmEngine = winEngine.__ccLocalEngineReady ? `${window.location.origin}/__cc_engine__/stockfish.js` : null

const config: Config | null = retrieveWindowVariable("Config")
if (!config && !winEngine.__ccLocalEngineReady) colorLog("red", "Config not found, reverting to cloud eval fallback...")

const singleEngine =
	localSingleEngine ??
	(config?.threadedEnginePaths?.stockfish?.singleThreaded
		? config.threadedEnginePaths.stockfish.singleThreaded.loader + "#" + config.threadedEnginePaths.stockfish.singleThreaded.engine
		: null)
const asmEngine = localAsmEngine ?? config?.threadedEnginePaths?.stockfish?.asm ?? null

const desiredPath = () => {
	const selected = document.getElementById("cc-current-engine") as HTMLSpanElement | null
	if (selected?.textContent === "ASM") return asmEngine
	return singleEngine
}

const getSelectedTurn = (): "w" | "b" => {
	const colorEl = document.getElementById("cc-current-color") as HTMLSpanElement | null
	return colorEl?.innerText === "Black" ? "b" : "w"
}

const getTurnMode = (): "Both" | "Mine" => {
	const modeEl = document.getElementById("cc-current-turnmode") as HTMLSpanElement | null
	return modeEl?.innerText === "Mine" ? "Mine" : "Both"
}

export let engine: Worker | null = null
let enginePathLoaded: string | null = null
let workerReady = false
let workerMultiPv = -1
let currentSearchId = 0
let activeSearchId = 0
let pendingSearch: { searchId: number; fen: string; turn: "w" | "b"; multiPv: number; maxDepth: number } | null = null
let activeCallback: (() => unknown) | null = null
let colorSyncHandler: (() => void) | null = null
export const registerColorSyncHandler = (fn: () => void) => {
	colorSyncHandler = fn
}

let lastEmitMs = 0
let lastEmitDepth = 0
let searchStartMs = 0
let emitTimer: ReturnType<typeof setTimeout> | null = null
let workerStallTimer: ReturnType<typeof setTimeout> | null = null

interface NativeEngineBridge {
	startNativeAnalysis?: (searchId: number, fen: string, turn: string, engineMode: string, multiPv: number, maxDepth: number) => void
	stopNativeAnalysis?: () => void
}
const getNativeBridge = (): NativeEngineBridge | undefined =>
	(window as unknown as { ChessCompanionNative?: NativeEngineBridge }).ChessCompanionNative

let preferNativeEngine = !!getNativeBridge()?.startNativeAnalysis

let maxDepth: number | null = null
export const setMaxDepth = (depth: number) => {
	maxDepth = depth
}

let multilines: number | null = null
export const setMultilines = (lines: number) => {
	multilines = lines
	if (engine && workerReady) {
		workerMultiPv = lines
		engine.postMessage(`setoption name MultiPV value ${multilines}`)
	}
}

export interface Line {
	moves: string[]
	evaluation: string
}

interface Info {
	game: Chess | null
	depth: number
	evaluation: string
	lines: [Line, Line, Line, Line, Line]
	cloud: boolean
	waitingForOpponent: boolean
	isOpponentTurn: boolean
}

const makeDefaultLines = (): [Line, Line, Line, Line, Line] => [
	{ moves: [], evaluation: "" },
	{ moves: [], evaluation: "" },
	{ moves: [], evaluation: "" },
	{ moves: [], evaluation: "" },
	{ moves: [], evaluation: "" },
]

export const info: Info = {
	game: null,
	depth: 0,
	evaluation: "",
	lines: makeDefaultLines(),
	cloud: false,
	waitingForOpponent: false,
	isOpponentTurn: false,
}

let lastBoardKey = ""
let lastAnalyzedState = ""
let lastColorSyncMs = 0
let prevPlacementMap: Record<string, string> | null = null
let checker: ReturnType<typeof setInterval> | null = null
let moveObserver: MutationObserver | null = null
let checkDebounceTimer: ReturnType<typeof setTimeout> | null = null
let visibilityBound = false
let visibilityHandler: (() => void) | null = null
let analysisActive = false

const inferTurnByPieceDelta = (prevMap: Record<string, string>, nextMap: Record<string, string>): "w" | "b" | null => {
	let whiteChanged = 0
	let blackChanged = 0
	const allSqs = new Set([...Object.keys(prevMap), ...Object.keys(nextMap)])
	for (const sq of allSqs) {
		const a = prevMap[sq]
		const b = nextMap[sq]
		if (a === b) continue
		if (a && !b) {
			if (a[0] === "w") whiteChanged++
			else blackChanged++
		} else if (!a && b) {
			if (b[0] === "w") whiteChanged++
			else blackChanged++
		} else if (a && b && a[0] !== b[0]) {
			// Capture: the capturing side's piece ends on this square (moved onto enemy square)
			if (b[0] === "w") whiteChanged++
			else blackChanged++
		}
	}
	if (whiteChanged > 0 && blackChanged === 0) return "b"
	if (blackChanged > 0 && whiteChanged === 0) return "w"
	return null
}

const calcEval = (obj: { cp?: number; mate?: number }) => (obj.mate ? `M${obj.mate}` : `${(obj.cp ?? 0) / 100}`)

const fenCore = (fen: string): string => {
	const parts = fen.split(" ")
	return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : fen
}

const scheduleEmit = (force = false) => {
	const cb = activeCallback
	if (!cb) return
	const now = Date.now()
	if (!force) {
		// Emit depth 1 IMMEDIATELY so arrows snap onto the board with zero artificial lag!
		if (lastEmitMs !== 0 && now - lastEmitMs < 70) {
			if (!emitTimer) {
				emitTimer = setTimeout(() => {
					emitTimer = null
					if (activeCallback && analysisActive && !info.waitingForOpponent) {
						lastEmitMs = Date.now()
						lastEmitDepth = info.depth
						activeCallback()
					}
				}, 70)
			}
			return
		}
	}
	if (emitTimer) {
		clearTimeout(emitTimer)
		emitTimer = null
	}
	lastEmitMs = now
	lastEmitDepth = info.depth
	cb()
}

const launchPendingSearch = () => {
	if (!engine || !pendingSearch) return
	const s = pendingSearch
	pendingSearch = null
	activeSearchId = s.searchId
	info.depth = 0
	info.cloud = false
	info.lines = makeDefaultLines()
	lastEmitMs = 0
	lastEmitDepth = 0
	searchStartMs = Date.now()

	if (workerMultiPv !== s.multiPv) {
		workerMultiPv = s.multiPv
		engine.postMessage(`setoption name MultiPV value ${s.multiPv}`)
	}
	engine.postMessage(`position fen ${s.fen}`)
	if (s.maxDepth > 0) {
		engine.postMessage(`go depth ${s.maxDepth}`)
	} else {
		engine.postMessage("go infinite")
	}
}

const attachWorkerHandlers = (w: Worker) => {
	w.onerror = () => {
		if (localAsmEngine && enginePathLoaded !== localAsmEngine) {
			createWorker(localAsmEngine)
		}
	}

	w.onmessage = (msg) => {
		const raw = typeof msg.data === "string" ? msg.data : ""
		if (!raw) return
		if (raw === "uciok") {
			w.postMessage("isready")
			return
		}
		if (raw === "readyok") {
			clearWorkerInitTimer()
			clearWorkerStallTimer()
			workerReady = true
			if (pendingSearch) launchPendingSearch()
			return
		}
		if (raw.startsWith("bestmove ")) {
			clearWorkerStallTimer()
			if (activeSearchId === currentSearchId) scheduleEmit(true)
			return
		}
		if (!workerReady || activeSearchId !== currentSearchId || !analysisActive || info.waitingForOpponent) return

		const data = parseUci(raw)
		if (!data || data.command !== "info") return
		clearWorkerStallTimer()
		if ("lowerbound" in data.args || "upperbound" in data.args) return

		const ml = parseInt(data.args["multipv"]) || 1
		const depth = parseInt(data.args["depth"])
		const mvs = data.args["pv"]?.split(" ").filter(Boolean)
		const hasCp = data.args["cp"] !== undefined
		const mateRaw = data.args["mate"]
		if (!depth || !mvs || mvs.length === 0 || (!hasCp && mateRaw === undefined)) return

		const turn = info.game?.turn() ?? "w"
		const cp = hasCp ? parseInt(data.args["cp"]) / 100 : 0
		const mate = mateRaw !== undefined ? parseInt(mateRaw) : null
		const evaluation =
			mate === null ? (turn === "w" ? `${cp}` : `${-cp}`) : turn === "w" ? `M${mate}` : `M${-mate}`

		if (depth > info.depth) info.depth = depth
		if (ml === 1) info.evaluation = evaluation
		const targetLines = multilines || 3
		if (ml <= targetLines && info.lines[ml - 1]) {
			info.lines[ml - 1].evaluation = evaluation
			info.lines[ml - 1].moves = mvs
		}

		if (maxDepth !== null && maxDepth > 0 && depth > maxDepth) {
			w.postMessage("stop")
			scheduleEmit(true)
			return
		}

		scheduleEmit(false)
	}
}

let workerInitTimer: ReturnType<typeof setTimeout> | null = null

const clearWorkerInitTimer = () => {
	if (workerInitTimer) {
		clearTimeout(workerInitTimer)
		workerInitTimer = null
	}
}

const clearWorkerStallTimer = () => {
	if (workerStallTimer) {
		clearTimeout(workerStallTimer)
		workerStallTimer = null
	}
}

const runNativeEval = (searchId: number, fen: string, turn: "w" | "b", multiPv: number, maxD: number): boolean => {
	const native = getNativeBridge()
	if (!native?.startNativeAnalysis) return false
	const mode = (document.getElementById("cc-current-engine") as HTMLSpanElement | null)?.textContent === "ASM" ? "ASM" : "Single"
	activeSearchId = searchId
	pendingSearch = null
	lastEmitMs = 0
	lastEmitDepth = 0
	searchStartMs = Date.now()
	native.startNativeAnalysis(searchId, fen, turn, mode, multiPv, maxD)
	return true
}

const winNativeCb = window as unknown as {
	__ccOnNativeEval?: (payload: {
		searchId: number
		fen?: string
		depth: number
		evaluation: string
		lines: { moves: string[]; evaluation: string }[]
	}) => void
}
winNativeCb.__ccOnNativeEval = (payload) => {
	if (!analysisActive || info.waitingForOpponent) return
	if (!payload || payload.searchId !== currentSearchId) return
	// Compare piece placement + side-to-move so fullmove/halfmove differences never drop arrows!
	if (payload.fen && info.game && fenCore(payload.fen) !== fenCore(info.game.fen())) return
	clearWorkerStallTimer()
	if (payload.depth > info.depth) info.depth = payload.depth
	info.cloud = false
	info.evaluation = payload.evaluation || info.evaluation
	const targetLines = multilines || 3
	const nextLines = makeDefaultLines()
	for (let i = 0; i < Math.min(targetLines, payload.lines.length); i++) {
		const line = payload.lines[i]
		nextLines[i] = {
			moves: Array.isArray(line.moves) ? line.moves : [],
			evaluation: line.evaluation || "",
		}
	}
	info.lines = nextLines
	scheduleEmit(false)
}

const recoverStalledWorker = (searchId: number, fen: string, turn: "w" | "b", multiPv: number, maxD: number) => {
	if (!analysisActive || searchId !== currentSearchId || info.waitingForOpponent) return
	// If local worker stalled (often CSP on non-Chess.com sites), prefer Android native isolated Stockfish!
	if (runNativeEval(searchId, fen, turn, multiPv, maxD)) {
		preferNativeEngine = true
		engine?.terminate()
		engine = null
		workerReady = false
		return
	}
	// Otherwise try recreating ASM worker on desktop/extension.
	const fallback = localAsmEngine && enginePathLoaded !== localAsmEngine ? localAsmEngine : desiredPath()
	pendingSearch = { searchId, fen, turn, multiPv, maxDepth: maxD }
	createWorker(fallback)
}

const createWorker = (workerPath: string | null) => {
	clearWorkerInitTimer()
	clearWorkerStallTimer()
	engine?.terminate()
	engine = null
	enginePathLoaded = null
	workerReady = false
	workerMultiPv = -1
	if (!workerPath) return
	try {
		const w = new Worker(workerPath)
		engine = w
		enginePathLoaded = workerPath
		attachWorkerHandlers(w)
		w.postMessage("uci")
		// Auto-fallback to ASM or Android native Stockfish only if the worker genuinely fails to boot within 4.5s.
		workerInitTimer = setTimeout(() => {
			if (!workerReady && engine === w) {
				if (localAsmEngine && workerPath !== localAsmEngine) {
					createWorker(localAsmEngine)
				} else if (pendingSearch) {
					const s = pendingSearch
					recoverStalledWorker(s.searchId, s.fen, s.turn, s.multiPv, s.maxDepth)
				}
			}
		}, 4500)
	} catch {
		if (localAsmEngine && workerPath !== localAsmEngine) {
			createWorker(localAsmEngine)
		} else if (pendingSearch) {
			const s = pendingSearch
			recoverStalledWorker(s.searchId, s.fen, s.turn, s.multiPv, s.maxDepth)
		}
	}
}

export const updateEngine = () => {
	preferNativeEngine = !!getNativeBridge()?.startNativeAnalysis
	lastAnalyzedState = ""
	if (!preferNativeEngine) {
		createWorker(desiredPath())
	}
	if (analysisActive) recheckTurnNow()
}

let pointerCheckBound = false
let pointerCheckHandler: (() => void) | null = null

const ensureWatchers = (callback: () => unknown) => {
	const checkBoardChange = () => {
		if (!analysisActive || document.hidden) return
		if (isBoardDragging()) return
		const activeBoard = getActiveBoardElement()
		if (activeBoard && !isArrowsAttached(activeBoard)) {
			try {
				loadArrows(activeBoard)
				lastBoardKey = ""
			} catch {
				// Ignore transient board remount
			}
		}
		const now = Date.now()
		const cpActive = isChessPointActive()
		if (now - lastColorSyncMs >= 1200) {
			lastColorSyncMs = now
			colorSyncHandler?.()
		}
		const curKey = getBoardKey()
		if (curKey && curKey !== lastBoardKey) {
			try {
				let nextChess = getChess()
				if (!cpActive) {
					const nextMap = getPieceMapSnapshot()
					if (prevPlacementMap && Object.keys(nextMap).length > 0 && !hasActivePremove()) {
						const deltaTurn = inferTurnByPieceDelta(prevPlacementMap, nextMap)
						if (deltaTurn && nextChess.turn() !== deltaTurn) {
							const parts = nextChess.fen().split(" ")
							if (parts.length >= 2) {
								parts[1] = deltaTurn
								try {
									const fixed = new Chess()
									fixed.load(parts.join(" "))
									nextChess = fixed
								} catch {
									// Keep original if opposite turn is illegal (e.g. opponent in check)
								}
							}
						}
					}
					if (Object.keys(nextMap).length > 0) prevPlacementMap = nextMap
				}
				// Commit lastBoardKey ONLY after getChess() succeeds so transient animations never freeze the loop!
				lastBoardKey = curKey
				lastColorSyncMs = now
				colorSyncHandler?.()
				startEval(nextChess, callback)
			} catch {
				// Transient empty/animating board frame — retry automatically on next tick
			}
		}
	}

	const triggerFastCheck = () => {
		if (checkDebounceTimer || document.hidden) return
		const delay = isChessPointActive() ? 110 : 45
		checkDebounceTimer = setTimeout(() => {
			checkDebounceTimer = null
			checkBoardChange()
		}, delay)
	}

	if (checker) clearInterval(checker)
	checker = setInterval(checkBoardChange, isChessPointActive() ? 150 : 110)

	if (!pointerCheckBound) {
		pointerCheckBound = true
		pointerCheckHandler = () => {
			if (analysisActive && !document.hidden) {
				markChessPointDirty()
				triggerFastCheck()
			}
		}
		document.addEventListener("pointerup", pointerCheckHandler, { passive: true, capture: true })
		document.addEventListener("touchend", pointerCheckHandler, { passive: true, capture: true })
	}

	if (!visibilityBound) {
		visibilityBound = true
		visibilityHandler = () => {
			if (document.hidden) {
				clearWorkerStallTimer()
				getNativeBridge()?.stopNativeAnalysis?.()
				try {
					engine?.postMessage("stop")
				} catch {
					// ignore
				}
			} else if (analysisActive) {
				markChessPointDirty()
				lastBoardKey = ""
				lastAnalyzedState = ""
				triggerFastCheck()
			}
		}
		document.addEventListener("visibilitychange", visibilityHandler)
	}

	if (!moveObserver) {
		moveObserver = new MutationObserver((mutations) => {
			if (document.hidden || isBoardDragging()) return
			const cpActive = isChessPointActive()
			const activeBoard = getActiveBoardElement()
			let relevant = false
			for (const m of mutations) {
				const t = m.target
				const el = t instanceof Element ? t : t.parentElement
				if (el) {
					if (
						el.closest("#cc-parent") ||
						el.classList.contains("toastify") ||
						el.tagName === "svg" ||
						el.tagName === "line" ||
						el.tagName === "rect"
					) {
						continue
					}
					// Ignore ticking clocks, timers, eval bars, and chat mutations so they never thrash board rescans
					if (el.closest("[class*='clock' i], [class*='timer' i], [class*='countdown' i], [class*='eval' i], [class*='chat' i], .rclock, .tclock, .time-white, .time-black")) {
						continue
					}
				}
				// On ChessPoint, react only to DOM text/semantics moves, never CSS style/class animation updates
				if (cpActive && m.type === "attributes" && m.attributeName !== "aria-label" && m.attributeName !== "aria-current") {
					continue
				}
				// Ignore pure style animations outside the active chessboard element
				if (m.type === "attributes" && m.attributeName === "style" && activeBoard && el && !activeBoard.contains(el)) {
					continue
				}
				relevant = true
				break
			}
			if (relevant) {
				markChessPointDirty()
				triggerFastCheck()
			}
		})
		// Observe DOM children, text updates (Move Timeline pills), class, style, data-piece, and Flutter aria-label/aria-current.
		moveObserver.observe(document.body, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ["class", "style", "data-piece", "aria-label", "aria-current"],
		})
	}
}

const stopWatchers = () => {
	clearWorkerInitTimer()
	clearWorkerStallTimer()
	if (checker) {
		clearInterval(checker)
		checker = null
	}
	if (checkDebounceTimer) {
		clearTimeout(checkDebounceTimer)
		checkDebounceTimer = null
	}
	if (pointerCheckBound && pointerCheckHandler) {
		document.removeEventListener("pointerup", pointerCheckHandler, true)
		document.removeEventListener("touchend", pointerCheckHandler, true)
		pointerCheckBound = false
		pointerCheckHandler = null
	}
	if (visibilityBound && visibilityHandler) {
		document.removeEventListener("visibilitychange", visibilityHandler)
		visibilityBound = false
		visibilityHandler = null
	}
	if (moveObserver) {
		moveObserver.disconnect()
		moveObserver = null
	}
}

export const startEval = async (chess: Chess, callback: () => unknown, forceRestart = false) => {
	const wasActive = analysisActive
	analysisActive = true
	activeCallback = callback
	try {
		loadArrows(getActiveBoardElement())
	} catch {
		// Board may briefly re-mount between games
	}

	const fen = chess.fen()
	const fenParts = fen.split(" ")
	const hasLegalEp = fenParts[3] && fenParts[3] !== "-" && chess.moves({ verbose: true }).some((m) => m.flags.includes("e"))
	const coreStateFen = `${fenParts[0]} ${fenParts[1]} ${fenParts[2] || "-"} ${hasLegalEp ? fenParts[3] : "-"}`
	const myTurn = getSelectedTurn()
	const turnMode = getTurnMode()
	const isOppTurn = chess.turn() !== myTurn
	const stateKey = `${coreStateFen}|${myTurn}|${turnMode}`
	if (!forceRestart && wasActive && stateKey === lastAnalyzedState && (info.waitingForOpponent || info.depth > 0 || activeSearchId !== 0 || pendingSearch !== null)) {
		info.game = chess
		info.isOpponentTurn = isOppTurn
		lastBoardKey = getBoardKey()
		ensureWatchers(callback)
		scheduleEmit(true)
		return
	}
	lastAnalyzedState = stateKey
	if (emitTimer) {
		clearTimeout(emitTimer)
		emitTimer = null
	}

	const searchId = ++currentSearchId
	const targetLines = multilines || 3
	const targetDepth = maxDepth === null ? -1 : maxDepth

	info.game = chess
	info.cloud = false
	info.depth = 0
	info.lines = makeDefaultLines()
	info.isOpponentTurn = isOppTurn
	lastBoardKey = getBoardKey()
	if (!prevPlacementMap && !isChessPointActive()) prevPlacementMap = getPieceMapSnapshot()
	ensureWatchers(callback)

	// Immediately clear old boxes/arrows the moment a move happens.
	clearArrows()

	// Only pause during opponent's turn if user explicitly switched from Both -> Mine.
	if (turnMode === "Mine" && isOppTurn) {
		info.waitingForOpponent = true
		activeSearchId = 0
		pendingSearch = null
		clearWorkerStallTimer()
		getNativeBridge()?.stopNativeAnalysis?.()
		try {
			engine?.postMessage("stop")
		} catch {
			// ignore
		}
		scheduleEmit(true)
		return
	}

	info.waitingForOpponent = false

	// Never launch Stockfish on a checkmate/stalemate/draw position (prevents infinite stall retries!)
	if (chess.isGameOver()) {
		activeSearchId = 0
		pendingSearch = null
		clearWorkerStallTimer()
		getNativeBridge()?.stopNativeAnalysis?.()
		try {
			engine?.postMessage("stop")
		} catch {
			// ignore
		}
		info.evaluation = chess.isCheckmate() ? (chess.turn() === "w" ? "M-0" : "M0") : "0.00"
		info.depth = 0
		info.waitingForOpponent = false
		scheduleEmit(true)
		return
	}

	// Prefer Android's isolated 1x1 Stockfish WebView when present (immune to site CSP & never throttled),
	// falling back to local Web Worker on desktop/extension, with a calm bounded recovery watchdog.
	const wanted = desiredPath()
	clearWorkerStallTimer()
	if (preferNativeEngine || !wanted) {
		runNativeEval(searchId, fen, chess.turn(), targetLines, targetDepth)
	} else {
		pendingSearch = { searchId, fen, turn: chess.turn(), multiPv: targetLines, maxDepth: targetDepth }
		if (!engine || enginePathLoaded !== wanted) {
			createWorker(wanted)
		} else {
			activeSearchId = 0
			engine.postMessage("stop")
			engine.postMessage("isready")
		}
		workerStallTimer = setTimeout(() => {
			if (info.depth === 0 && analysisActive && searchId === currentSearchId && !info.waitingForOpponent) {
				recoverStalledWorker(searchId, fen, chess.turn(), targetLines, targetDepth)
			}
		}, 4500)
	}

	// Race Lichess cloud eval in parallel — never block local Stockfish!
	const cloud = await cloudEval(fen, targetLines)
	if (!analysisActive || searchId !== currentSearchId || info.waitingForOpponent) return

	if (cloud && cloud.pvs.length > 0 && (targetDepth === -1 || cloud.depth <= targetDepth)) {
		const hasNoLocalLines = info.lines[0].moves.length === 0
		if (hasNoLocalLines || cloud.depth >= info.depth || (!engine && !preferNativeEngine)) {
			activeSearchId = 0
			pendingSearch = null
			clearWorkerStallTimer()
			getNativeBridge()?.stopNativeAnalysis?.()
			engine?.postMessage("stop")
			info.cloud = true
			info.depth = cloud.depth
			info.evaluation = calcEval(cloud.pvs[0])
			const nextLines = makeDefaultLines()
			for (let i = 0; i < Math.min(5, cloud.pvs.length); i++) {
				nextLines[i] = {
					moves: cloud.pvs[i].moves.split(" ").filter(Boolean),
					evaluation: calcEval(cloud.pvs[i]),
				}
			}
			info.lines = nextLines
			scheduleEmit(true)
		}
	}
}

export const recheckTurnNow = () => {
	if (!analysisActive || !activeCallback) return
	lastAnalyzedState = ""
	try {
		startEval(getChess(), activeCallback, true)
	} catch {
		// ignore
	}
}

export const stopEval = (callback: () => unknown) => {
	analysisActive = false
	lastAnalyzedState = ""
	prevPlacementMap = null
	currentSearchId++
	activeSearchId = 0
	pendingSearch = null
	info.waitingForOpponent = false
	info.isOpponentTurn = false
	info.lines = makeDefaultLines()
	if (emitTimer) {
		clearTimeout(emitTimer)
		emitTimer = null
	}
	stopWatchers()
	getNativeBridge()?.stopNativeAnalysis?.()
	try {
		engine?.postMessage("stop")
	} catch {
		// Ignore stopped worker
	}
	callback()
}

type UciCommands = "id" | "uciok" | "readyok" | "copyprotection" | "registration" | "option" | "info" | "bestmove" | "Stockfish.js" | "Stockfish"
const uciInfo: Record<UciCommands, string[]> = {
	id: ["name", "author"],
	uciok: [],
	readyok: [],
	copyprotection: ["main"],
	registration: ["main"],
	option: ["name", "type", "default", "min", "max", "var"],
	info: [
		"depth",
		"seldepth",
		"time",
		"nodes",
		"pv",
		"multipv",
		"score",
		"cp",
		"mate",
		"lowerbound",
		"upperbound",
		"currmove",
		"currmovenumber",
		"hashfull",
		"nps",
		"tbhits",
		"sbhits",
		"cpuload",
		"string",
		"refutation",
		"currline",
		"bmc",
	],
	bestmove: ["main", "ponder"],
	"Stockfish.js": [],
	Stockfish: [],
}

const parseUci = (uci: string) => {
	const command = uci.split(" ")[0] as UciCommands
	const args = uci.split(" ").slice(1)

	const meta = uciInfo[command]
	if (!meta) return null
	if (meta.length === 0) return { command, args: {} }
	const formattedArgs: Record<string, string> = {}

	if (meta.includes("main")) {
		formattedArgs["main"] = args[0]
		args.shift()
	}

	let data = ""
	let lastArg = ""
	for (const arg of args) {
		if (arg !== "main" && meta.includes(arg)) {
			if (lastArg) formattedArgs[lastArg] = data.trimEnd()
			lastArg = arg
			data = ""
			continue
		}
		data += arg + " "
	}

	if (lastArg) formattedArgs[lastArg] = data.trimEnd()
	return { command, args: formattedArgs }
}
