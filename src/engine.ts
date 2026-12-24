import type { Chess } from "chess.js"
import { clearArrows, isArrowsAttached, loadArrows } from "./arrows.js"
import { getActiveBoardElement, getBoardKey, getChess } from "./content.js"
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

export let engine: Worker | null = null
let enginePathLoaded: string | null = null
let workerReady = false
let workerMultiPv = -1
let currentSearchId = 0
let activeSearchId = 0
let pendingSearch: { searchId: number; fen: string; turn: "w" | "b"; multiPv: number; maxDepth: number } | null = null
let activeCallback: (() => unknown) | null = null
let lastEmitMs = 0
let lastEmitDepth = 0
let emitTimer: ReturnType<typeof setTimeout> | null = null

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
}

let lastBoardKey = ""
let checker: ReturnType<typeof setInterval> | null = null
let moveObserver: MutationObserver | null = null
let checkDebounceTimer: ReturnType<typeof setTimeout> | null = null
let analysisActive = false

const calcEval = (obj: { cp?: number; mate?: number }) => (obj.mate ? `M${obj.mate}` : `${(obj.cp ?? 0) / 100}`)

const scheduleEmit = (force = false) => {
	const cb = activeCallback
	if (!cb) return
	const now = Date.now()
	if (force || now - lastEmitMs >= 80 || info.depth > lastEmitDepth) {
		if (emitTimer) {
			clearTimeout(emitTimer)
			emitTimer = null
		}
		lastEmitMs = now
		lastEmitDepth = info.depth
		cb()
		return
	}
	if (!emitTimer) {
		emitTimer = setTimeout(() => {
			emitTimer = null
			if (activeCallback && activeSearchId === currentSearchId) {
				lastEmitMs = Date.now()
				lastEmitDepth = info.depth
				activeCallback()
			}
		}, 80)
	}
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
			workerReady = true
			if (pendingSearch) launchPendingSearch()
			return
		}
		if (raw.startsWith("bestmove ")) {
			if (activeSearchId === currentSearchId) scheduleEmit(true)
			return
		}
		if (!workerReady || activeSearchId !== currentSearchId || !analysisActive || info.waitingForOpponent) return

		const data = parseUci(raw)
		if (!data || data.command !== "info") return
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

		if (maxDepth !== null && maxDepth > 0 && depth >= maxDepth) {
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

const createWorker = (workerPath: string | null) => {
	clearWorkerInitTimer()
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
		// On strict-CSP sites (e.g. Lichess), WASM workers may silently fail without firing onerror.
		// Auto-fallback to ASM Stockfish if the worker does not respond within 4 seconds.
		if (localAsmEngine && workerPath !== localAsmEngine) {
			workerInitTimer = setTimeout(() => {
				if (!workerReady && engine === w) {
					createWorker(localAsmEngine)
				}
			}, 4000)
		}
	} catch {
		if (localAsmEngine && workerPath !== localAsmEngine) {
			createWorker(localAsmEngine)
		}
	}
}

export const updateEngine = () => {
	createWorker(desiredPath())
}

const ensureWatchers = (callback: () => unknown) => {
	const checkBoardChange = () => {
		if (!analysisActive) return
		const activeBoard = getActiveBoardElement()
		if (activeBoard && !isArrowsAttached(activeBoard)) {
			try {
				loadArrows(activeBoard)
				lastBoardKey = ""
			} catch {
				// Ignore transient board remount
			}
		}
		const curKey = getBoardKey()
		if (curKey && curKey !== lastBoardKey) {
			lastBoardKey = curKey
			try {
				const nextChess = getChess()
				startEval(nextChess, callback)
			} catch {
				// Ignore transient empty board states during animations
			}
		}
	}

	const triggerFastCheck = () => {
		if (checkDebounceTimer) return
		checkDebounceTimer = setTimeout(() => {
			checkDebounceTimer = null
			checkBoardChange()
		}, 35)
	}

	if (checker) clearInterval(checker)
	checker = setInterval(checkBoardChange, 150)

	if (!moveObserver) {
		moveObserver = new MutationObserver(() => triggerFastCheck())
		// Observe document.body so dynamic board re-mounts and move-list updates are never missed.
		moveObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] })
	}
}

const stopWatchers = () => {
	if (checker) {
		clearInterval(checker)
		checker = null
	}
	if (checkDebounceTimer) {
		clearTimeout(checkDebounceTimer)
		checkDebounceTimer = null
	}
	if (moveObserver) {
		moveObserver.disconnect()
		moveObserver = null
	}
}

export const startEval = async (chess: Chess, callback: () => unknown) => {
	analysisActive = true
	activeCallback = callback
	try {
		loadArrows(getActiveBoardElement())
	} catch {
		// Board may briefly re-mount between games
	}

	const searchId = ++currentSearchId
	const targetLines = multilines || 3
	const targetDepth = maxDepth === null ? -1 : maxDepth
	const fen = chess.fen()

	info.game = chess
	info.cloud = false
	info.depth = 0
	info.lines = makeDefaultLines()
	lastBoardKey = getBoardKey()
	ensureWatchers(callback)

	// Immediately clear old boxes/arrows the moment a move happens.
	clearArrows()

	// If it's the opponent's turn, stay hidden until it returns to our turn!
	const myTurn = getSelectedTurn()
	if (chess.turn() !== myTurn) {
		info.waitingForOpponent = true
		activeSearchId = 0
		pendingSearch = null
		try {
			engine?.postMessage("stop")
		} catch {
			// ignore
		}
		scheduleEmit(true)
		return
	}

	info.waitingForOpponent = false

	// Reuse persistent worker when engine mode hasn't changed (near-instant!).
	const wanted = desiredPath()
	pendingSearch = { searchId, fen, turn: chess.turn(), multiPv: targetLines, maxDepth: targetDepth }
	if (!engine || enginePathLoaded !== wanted) {
		createWorker(wanted)
	} else {
		activeSearchId = 0
		engine.postMessage("stop")
		engine.postMessage("isready")
	}

	// Race Lichess cloud eval in parallel — never block local Stockfish!
	const cloud = await cloudEval(fen, targetLines)
	if (!analysisActive || searchId !== currentSearchId || info.waitingForOpponent) return

	if (cloud && cloud.pvs.length > 0 && (targetDepth === -1 || cloud.depth <= targetDepth)) {
		if (cloud.depth >= info.depth || !engine) {
			activeSearchId = 0
			pendingSearch = null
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
	try {
		startEval(getChess(), activeCallback)
	} catch {
		// ignore
	}
}

export const stopEval = (callback: () => unknown) => {
	analysisActive = false
	currentSearchId++
	activeSearchId = 0
	pendingSearch = null
	info.waitingForOpponent = false
	info.lines = makeDefaultLines()
	if (emitTimer) {
		clearTimeout(emitTimer)
		emitTimer = null
	}
	stopWatchers()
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
