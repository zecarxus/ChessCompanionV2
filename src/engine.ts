import type { Chess } from "chess.js"
import { loadArrows } from "./arrows.js"
import { getChess, getMoveCount } from "./content.js"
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

const path = () => {
	const selected = document.getElementById("cc-current-engine") as HTMLSpanElement
	if (selected?.textContent === "ASM") return asmEngine
	return singleEngine
}

export let engine: Worker = null
let maxDepth: number = null
export const setMaxDepth = (depth: number) => (maxDepth = depth)
let multilines: number = null
export const setMultilines = (lines: number) => {
	multilines = lines
	engine?.postMessage(`setoption name MultiPV value ${multilines}`)
}

export const updateEngine = () => {
	engine?.terminate()
	engine = null
	const workerPath = path()
	if (!workerPath) return
	try {
		engine = new Worker(workerPath)
	} catch {
		if (localAsmEngine && workerPath !== localAsmEngine) {
			try {
				engine = new Worker(localAsmEngine)
			} catch {
				engine = null
			}
		} else {
			engine = null
		}
	}
}

export interface Line {
	moves: string[]
	evaluation: string
}

interface Info {
	game: Chess
	depth: number
	evaluation: string
	lines: [Line, Line, Line, Line, Line]
	cloud: boolean
}

const defaultLines = '[{"moves":[],"evaluation":""},{"moves":[],"evaluation":""},{"moves":[],"evaluation":""},{"moves":[],"evaluation":""},{"moves":[],"evaluation":""}]'

export const info = {
	game: null,
	depth: 0,
	evaluation: "",
	lines: JSON.parse(defaultLines),
	cloud: false,
} as Info

let lastMoves = -1
let checker = null

const calcEval = (obj: { cp?: number; mate?: number }) => (!obj.mate ? `${obj.cp / 100}` : `M${obj.mate}`)

export const startEval = async (chess: Chess, callback: () => unknown) => {
	updateEngine()
	loadArrows()

	info.lines = JSON.parse(defaultLines)
	info.game = chess
	info.cloud = false

	lastMoves = getMoveCount()
	const fen = chess.fen()

	if (checker) clearInterval(checker)
	checker = setInterval(() => {
		const curMoves = getMoveCount()
		if (curMoves !== lastMoves) {
			lastMoves = curMoves
			try {
				startEval(getChess(), callback)
			} catch {
				// Ignore transient empty board states
			}
		}
	}, 250)

	engine?.postMessage("uci")
	engine?.postMessage(`setoption name MultiPV value ${multilines || 3}`)
	engine?.postMessage("isready")
	engine?.postMessage(`position fen ${fen}`)
	if (maxDepth && maxDepth > 0) {
		engine?.postMessage(`go depth ${maxDepth}`)
	} else {
		engine?.postMessage("go infinite")
	}

	const cloud = await cloudEval(fen, multilines || 3)
	if (cloud && (!engine || cloud.depth <= (maxDepth === -1 || maxDepth === null ? 100 : maxDepth))) {
		engine?.postMessage("stop")
		engine?.terminate()
		engine = null
		info.cloud = true
		info.depth = cloud.depth
		info.evaluation = calcEval(cloud.pvs[0])
		info.lines = cloud.pvs.map((pv) => ({
			moves: pv.moves.split(" "),
			evaluation: calcEval(pv),
		})) as [Line, Line, Line, Line, Line]

		callback()
		return
	}

	if (!engine) return

	engine.onmessage = (msg) => {
		const raw = typeof msg.data === "string" ? msg.data : ""
		if (!raw) return
		const data = parseUci(raw)
		if (!data || data.command !== "info") return
		if ("lowerbound" in data.args || "upperbound" in data.args) return

		const ml = parseInt(data.args["multipv"]) || 1
		const depth = parseInt(data.args["depth"])
		const mvs = data.args["pv"]?.split(" ").filter(Boolean)
		const hasCp = data.args["cp"] !== undefined
		const mateRaw = data.args["mate"]
		if (!depth || !mvs || mvs.length === 0 || (!hasCp && mateRaw === undefined)) return

		const cp = hasCp ? parseInt(data.args["cp"]) / 100 : 0
		const mate = mateRaw !== undefined ? parseInt(mateRaw) : null
		const evaluation = mate === null ? (chess.turn() === "w" ? `${cp}` : `${-cp}`) : chess.turn() === "w" ? `M${mate}` : `M${-mate}`

		info.depth = depth
		if (ml === 1) info.evaluation = evaluation
		if (ml <= (multilines || 3) && info.lines[ml - 1]) {
			info.lines[ml - 1].evaluation = evaluation
			info.lines[ml - 1].moves = mvs
		}

		if (maxDepth !== -1 && maxDepth !== null && depth >= maxDepth) {
			engine?.postMessage("stop")
			callback()
			return
		}

		callback()
	}
}

export const stopEval = (callback: () => unknown) => {
	clearInterval(checker)
	updateEngine()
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

	const info = uciInfo[command]
	if (!info) return null
	if (info.length === 0) return { command, args: {} }
	const formattedArgs: Record<string, string> = {}

	if (info.includes("main")) {
		formattedArgs["main"] = args[0]
		args.shift()
	}

	let data = ""
	let lastArg = ""
	for (const arg of args) {
		if (arg !== "main" && info.includes(arg)) {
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
