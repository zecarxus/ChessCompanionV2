import type { EngineType, EvalLine, EvalSnapshot, SideColor } from "./types"

interface CloudPv {
	moves: string
	cp?: number
	mate?: number
}

interface CloudEvalResponse {
	fen: string
	knodes: number
	depth: number
	pvs: CloudPv[]
	error?: string
}

export function formatEvalScore(cp: number | null, mate: number | null): string {
	if (mate !== null) {
		return mate > 0 ? `M${mate}` : `M${mate}`
	}
	if (cp === null || Number.isNaN(cp)) return "0.00"
	const pawns = cp / 100
	return pawns > 0 ? `+${pawns.toFixed(2)}` : pawns.toFixed(2)
}

export function evalToNumeric(line: { cp: number | null; mate: number | null }): number {
	if (line.mate !== null) {
		if (line.mate === 0) return 0
		return line.mate > 0 ? 10000 - Math.min(Math.abs(line.mate), 99) : -10000 + Math.min(Math.abs(line.mate), 99)
	}
	return line.cp ?? 0
}

/**
 * Computes arrow opacity relative to the best line, matching the original ChessCompanion scale.
 */
export function getArrowOpacity(bestLine: EvalLine, candidate: EvalLine, sideToMove: SideColor): number {
	const sign = sideToMove === "White" ? 1 : -1
	const best = (evalToNumeric(bestLine) / 100) * sign
	const current = (evalToNumeric(candidate) / 100) * sign
	if (Math.abs(current - best) < 0.01) return 1
	const diff = Math.abs(current - best)
	if (diff > 5) return 0.1
	if (diff > 3) return 0.18
	if (diff > 1) return 0.34
	if (diff > 0.5) return 0.54
	return 0.72
}

/**
 * Normalized 0..1 white bar share for the evaluation bar.
 */
export function evalToBarShare(cp: number | null, mate: number | null): number {
	if (mate !== null) {
		return mate > 0 ? 0.98 : 0.02
	}
	if (cp === null) return 0.5
	const clamped = Math.max(-1000, Math.min(1000, cp))
	return 0.5 + 0.48 * Math.tanh(clamped / 350)
}

export async function fetchCloudEval(fen: string, multiPv: number, signal?: AbortSignal): Promise<EvalSnapshot | null> {
	const clampedPv = Math.min(Math.max(multiPv, 1), 5)
	const proxyUrl = `/api/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${clampedPv}`
	const directUrl = `https://lichess.org/api/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${clampedPv}`

	for (const url of [proxyUrl, directUrl]) {
		try {
			const res = await fetch(url, { signal, headers: { Accept: "application/json" } })
			if (!res.ok) continue
			const data = (await res.json()) as CloudEvalResponse
			if (!data || data.error || !Array.isArray(data.pvs) || data.pvs.length === 0) continue

			const lines: EvalLine[] = data.pvs.slice(0, clampedPv).map((pv, idx) => {
				const cp = typeof pv.cp === "number" ? pv.cp : null
				const mate = typeof pv.mate === "number" ? pv.mate : null
				return {
					multipv: idx + 1,
					moves: pv.moves ? pv.moves.split(" ").filter(Boolean) : [],
					cp,
					mate,
					evaluation: formatEvalScore(cp, mate),
				}
			})

			return {
				depth: data.depth,
				evaluation: lines[0]?.evaluation ?? "0.00",
				bestMove: lines[0]?.moves[0] ?? "—",
				source: "cloud",
				lines,
			}
		} catch (err) {
			if ((err as Error).name === "AbortError") return null
		}
	}
	return null
}

function parseUciInfoLine(raw: string): {
	multipv: number
	depth: number
	cp: number | null
	mate: number | null
	pv: string[]
	isBound: boolean
} | null {
	if (!raw.startsWith("info ")) return null
	const tokens = raw.trim().split(/\s+/)
	let multipv = 1
	let depth = 0
	let cp: number | null = null
	let mate: number | null = null
	let pv: string[] = []
	let isBound = false

	for (let i = 1; i < tokens.length; i++) {
		const t = tokens[i]
		if (t === "depth" && tokens[i + 1]) {
			depth = parseInt(tokens[++i], 10) || 0
		} else if (t === "multipv" && tokens[i + 1]) {
			multipv = parseInt(tokens[++i], 10) || 1
		} else if (t === "score" && tokens[i + 1] && tokens[i + 2]) {
			const kind = tokens[++i]
			const value = parseInt(tokens[++i], 10)
			if (!Number.isNaN(value)) {
				if (kind === "cp") cp = value
				else if (kind === "mate") mate = value
			}
			if (tokens[i + 1] === "lowerbound" || tokens[i + 1] === "upperbound") {
				isBound = true
			}
		} else if (t === "pv") {
			pv = tokens.slice(i + 1)
			break
		}
	}

	if (depth === 0 || pv.length === 0 || (cp === null && mate === null)) return null
	return { multipv, depth, cp, mate, pv, isBound }
}

export class StockfishRunner {
	private worker: Worker | null = null
	private activeType: EngineType | null = null
	private fallbackTried = false

	private createWorker(type: EngineType): Worker | null {
		try {
			const useWasm = type === "Single" && typeof WebAssembly === "object"
			const path = useWasm ? "/engine/stockfish.wasm.js" : "/engine/stockfish.js"
			return new Worker(path)
		} catch {
			return null
		}
	}

	public analyze(params: {
		fen: string
		turn: "w" | "b"
		engineType: EngineType
		multiLines: number
		maxDepth: number
		onUpdate: (snapshot: EvalSnapshot) => void
		onError: (msg: string) => void
	}) {
		this.stop()
		this.fallbackTried = false
		this.runWithEngine(params, params.engineType)
	}

	private runWithEngine(
		params: {
			fen: string
			turn: "w" | "b"
			engineType: EngineType
			multiLines: number
			maxDepth: number
			onUpdate: (snapshot: EvalSnapshot) => void
			onError: (msg: string) => void
		},
		chosenType: EngineType,
	) {
		const worker = this.createWorker(chosenType)
		if (!worker) {
			if (chosenType === "Single" && !this.fallbackTried) {
				this.fallbackTried = true
				this.runWithEngine(params, "ASM")
				return
			}
			params.onError("Local engine could not start on this device.")
			return
		}

		this.worker = worker
		this.activeType = chosenType
		const sourceLabel: "wasm" | "asm" = chosenType === "Single" && typeof WebAssembly === "object" ? "wasm" : "asm"
		const linesMap = new Map<number, EvalLine>()
		let maxSeenDepth = 0

		worker.onerror = () => {
			if (chosenType === "Single" && !this.fallbackTried) {
				this.fallbackTried = true
				this.stop()
				this.runWithEngine(params, "ASM")
				return
			}
			params.onError("Engine worker encountered an error.")
		}

		worker.onmessage = (event: MessageEvent<string>) => {
			const msg = typeof event.data === "string" ? event.data : ""
			if (!msg) return
			const parsed = parseUciInfoLine(msg)
			if (!parsed || parsed.isBound) return
			if (parsed.multipv > params.multiLines) return

			const sign = params.turn === "w" ? 1 : -1
			const whiteCp = parsed.cp !== null ? parsed.cp * sign : null
			const whiteMate = parsed.mate !== null ? parsed.mate * sign : null

			maxSeenDepth = Math.max(maxSeenDepth, parsed.depth)
			linesMap.set(parsed.multipv, {
				multipv: parsed.multipv,
				moves: parsed.pv,
				cp: whiteCp,
				mate: whiteMate,
				evaluation: formatEvalScore(whiteCp, whiteMate),
			})

			const sorted = Array.from(linesMap.values()).sort((a, b) => a.multipv - b.multipv)
			params.onUpdate({
				depth: maxSeenDepth,
				evaluation: sorted[0]?.evaluation ?? "0.00",
				bestMove: sorted[0]?.moves[0] ?? "—",
				source: sourceLabel,
				lines: sorted,
			})
		}

		worker.postMessage("uci")
		worker.postMessage(`setoption name MultiPV value ${params.multiLines}`)
		worker.postMessage("isready")
		worker.postMessage(`position fen ${params.fen}`)
		if (params.maxDepth > 0) {
			worker.postMessage(`go depth ${params.maxDepth}`)
		} else {
			worker.postMessage("go infinite")
		}
	}

	public setMultiPv(multiLines: number) {
		this.worker?.postMessage(`setoption name MultiPV value ${multiLines}`)
	}

	public getActiveType(): EngineType | null {
		return this.activeType
	}

	public stop() {
		if (this.worker) {
			try {
				this.worker.postMessage("stop")
				this.worker.terminate()
			} catch {
				// Ignore termination errors
			}
			this.worker = null
			this.activeType = null
		}
	}
}
