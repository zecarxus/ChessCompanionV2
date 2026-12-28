import { Chess, type Color } from "chess.js"
import { setCanvasNormRect } from "./arrows.js"
import { CanvasBoardTracker, isCanvasCheckerboard, type CanvasTrackerResult } from "./canvasVision.js"
import {
	ChessPointReader,
	getChessPointMode,
	isChessPointPage,
	setChessPointMode,
	type ChessPointReadMode,
} from "./chesspointReader.js"
import { engine } from "./engine.js"
import { loadPopup } from "./popup.js"
import { checkVersion } from "./version.js"

const getAllRoots = (): (Document | ShadowRoot)[] => {
	const roots: (Document | ShadowRoot)[] = [document]
	const seen = new Set<Document | ShadowRoot>([document])

	for (let i = 0; i < roots.length && roots.length < 32; i++) {
		const root = roots[i]
		let elements: NodeListOf<Element>
		try {
			elements = root.querySelectorAll("*")
		} catch {
			continue
		}
		for (const el of Array.from(elements)) {
			if (el.id === "cc-parent") continue
			if (el.shadowRoot && !seen.has(el.shadowRoot)) {
				seen.add(el.shadowRoot)
				roots.push(el.shadowRoot)
			}
			if (el.tagName === "IFRAME") {
				try {
					const doc = (el as HTMLIFrameElement).contentDocument
					if (doc && !seen.has(doc)) {
						seen.add(doc)
						roots.push(doc)
					}
				} catch {
					// Cross-origin iframe — inaccessible
				}
			}
		}
	}
	return roots
}

const isVisibleBoard = (el: Element): boolean => {
	const r = el.getBoundingClientRect()
	return r.width >= 100 && r.height >= 100
}

const pickLargestVisible = (candidates: Element[]): HTMLElement | null => {
	let best: HTMLElement | null = null
	let bestArea = 0
	for (const el of candidates) {
		if (!isVisibleBoard(el)) continue
		const r = el.getBoundingClientRect()
		const area = r.width * r.height
		if (area > bestArea) {
			bestArea = area
			best = el as HTMLElement
		}
	}
	return best
}

const dedupeByPly = (nodes: Element[]): Element[] => {
	const seen = new Set<string>()
	const out: Element[] = []
	for (const n of nodes) {
		const ply = n.getAttribute("data-ply")
		if (ply) {
			if (seen.has(ply)) continue
			seen.add(ply)
		}
		out.push(n)
	}
	return out
}

const queryMoveNodes = (): Element[] => {
	const roots = getAllRoots()
	for (const root of roots) {
		const desktop = root.querySelectorAll("div[data-ply]:not(.time-white):not(.time-black)")
		if (desktop.length > 0) return dedupeByPly(Array.from(desktop))
	}
	const fallbackSelectors = [
		".move-list [data-ply]:not(.time-white):not(.time-black)",
		"wc-simple-move-list [data-ply]:not(.time-white):not(.time-black)",
		"[data-ply].node:not(.time-white):not(.time-black)",
		"span.node-highlight-content",
		".move-text-component",
	].join(", ")
	for (const root of roots) {
		const nodes = root.querySelectorAll(fallbackSelectors)
		if (nodes.length > 0) return dedupeByPly(Array.from(nodes))
	}
	return []
}

const countGenericMoves = (): number => {
	const roots = getAllRoots()
	const selectors = [
		"l4x kwdb",
		"rm6 kwdb",
		".tview2 move",
		".moves kwdb",
		".moves .move:not(.move-number)",
		"[data-move]:not([data-move=''])",
	]
	for (const root of roots) {
		for (const sel of selectors) {
			const nodes = root.querySelectorAll(sel)
			if (nodes.length > 0) {
				let count = 0
				for (const n of Array.from(nodes)) {
					const t = (n.textContent ?? "").replace(/\s+/g, "").trim()
					if (t && !/^\d+\.+$/.test(t) && t !== "...") count++
				}
				if (count > 0) return count
			}
		}
	}
	return 0
}

export const getMoveCount = () => {
	if (isChessPointPage()) {
		const info = findActiveBoardInfo()
		if (info?.kind === "canvas_notation") {
			const cvRes = syncCanvasState(info.board, info.root)
			if (cvRes) return cvRes.moveCount
			return getCanvasNotationState(info.root, info.board)?.moveCount ?? 0
		}
		return getCpReader().read(document, null, false)?.moveCount ?? 0
	}
	const chessComMoves = queryMoveNodes().length
	if (chessComMoves > 0) return chessComMoves
	const generic = countGenericMoves()
	if (generic > 0) return generic
	const info = findActiveBoardInfo()
	if (info?.kind === "canvas_notation") {
		const cvRes = syncCanvasState(info.board, info.root)
		if (cvRes) return cvRes.moveCount
		return getCanvasNotationState(info.root, info.board)?.moveCount ?? 0
	}
	return 0
}

const ROLE_TO_CHAR: Record<string, string> = {
	pawn: "p",
	knight: "n",
	bishop: "b",
	rook: "r",
	queen: "q",
	king: "k",
}

const UNICODE_PIECE_MAP: Record<string, string> = {
	"♔": "wk",
	"♕": "wq",
	"♖": "wr",
	"♗": "wb",
	"♘": "wn",
	"♙": "wp",
	"♚": "bk",
	"♛": "bq",
	"♜": "br",
	"♝": "bb",
	"♞": "bn",
	"♟": "bp",
}

const sqNameToNumeric = (sq: string): string | null => {
	const clean = sq.trim().toLowerCase()
	if (!/^[a-h][1-8]$/.test(clean)) return null
	const file = clean.charCodeAt(0) - 96
	return `${file}${clean[1]}`
}

const parsePieceToken = (raw: string): string | null => {
	const s = raw.trim()
	if (!s) return null
	if (UNICODE_PIECE_MAP[s]) return UNICODE_PIECE_MAP[s]

	// Exact compact codes: wP, bK, wp, bn
	const exact = s.match(/^(?:piece[-_])?([wb])([pnbrqk])$/i)
	if (exact) return `${exact[1].toLowerCase()}${exact[2].toLowerCase()}`

	// Filenames / class names: /pieces/wQ.svg, white_knight, black-bishop, cb-wp
	const codeMatch = s.match(/(?:^|[^a-z])([wb])([PNBRQK])(?:[^a-z]|$)/)
	if (codeMatch) return `${codeMatch[1].toLowerCase()}${codeMatch[2].toLowerCase()}`

	const lower = s.toLowerCase()
	const color = lower.includes("white") ? "w" : lower.includes("black") ? "b" : null
	if (color) {
		for (const [role, ch] of Object.entries(ROLE_TO_CHAR)) {
			if (lower.includes(role)) return `${color}${ch}`
		}
	}
	return null
}

const extractPieceFromSquareEl = (sqEl: Element): string | null => {
	const directAttr = sqEl.getAttribute("data-piece")
	if (directAttr) {
		const parsed = parsePieceToken(directAttr)
		if (parsed) return parsed
	}

	const pieceChild = sqEl.querySelector("[data-piece]")
	if (pieceChild) {
		const parsed = parsePieceToken(pieceChild.getAttribute("data-piece") ?? "")
		if (parsed) return parsed
	}

	const imgs = sqEl.querySelectorAll("img")
	for (const img of Array.from(imgs)) {
		const alt = parsePieceToken(img.getAttribute("alt") ?? "")
		if (alt) return alt
		const src = parsePieceToken(img.getAttribute("src") ?? "")
		if (src) return src
		const cls = parsePieceToken(img.className?.toString?.() ?? "")
		if (cls) return cls
	}

	const candidates = sqEl.querySelectorAll("[class], svg, piece, div, span")
	for (const el of Array.from(candidates)) {
		const cls = el.getAttribute("class") ?? ""
		const parsed = parsePieceToken(cls)
		if (parsed) return parsed
		const aria = parsePieceToken(el.getAttribute("aria-label") ?? "")
		if (aria) return aria
		const title = parsePieceToken(el.getAttribute("data-testid") ?? "")
		if (title) return title
		const inlineStyle = el.getAttribute("style") ?? ""
		if (inlineStyle.includes("url(")) {
			const bgParsed = parsePieceToken(inlineStyle)
			if (bgParsed) return bgParsed
		}
		try {
			const bgImg = getComputedStyle(el).backgroundImage
			if (bgImg && bgImg !== "none" && bgImg.includes("url(")) {
				const parsedBg = parsePieceToken(bgImg)
				if (parsedBg) return parsedBg
			}
		} catch {
			// Ignore detached/shadow computed style read errors
		}
	}

	const sqStyle = sqEl.getAttribute("style") ?? ""
	if (sqStyle.includes("url(")) {
		const parsedSq = parsePieceToken(sqStyle)
		if (parsedSq) return parsedSq
	}

	const text = (sqEl.textContent ?? "").trim()
	if (text.length === 1 && UNICODE_PIECE_MAP[text]) {
		return UNICODE_PIECE_MAP[text]
	}

	return null
}

const getCgSquareFromEl = (el: Element, board: Element): string | null => {
	const rect = board.getBoundingClientRect()
	if (rect.width <= 0 || rect.height <= 0) return null
	const cellW = rect.width / 8
	const cellH = rect.height / 8

	// Prefer CSS inline transform (Chessground sets destination transform immediately at 0ms
	// before CSS transition finishes animating getBoundingClientRect).
	let visCol = -1
	let visRow = -1
	const styleTransform = (el as HTMLElement).style?.transform ?? ""
	const pxMatch = styleTransform.match(/translate(?:3d)?\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px/i)
	if (pxMatch) {
		const tx = parseFloat(pxMatch[1])
		const ty = parseFloat(pxMatch[2])
		if (!Number.isNaN(tx) && !Number.isNaN(ty)) {
			visCol = Math.max(0, Math.min(7, Math.floor((tx + cellW * 0.5) / cellW)))
			visRow = Math.max(0, Math.min(7, Math.floor((ty + cellH * 0.5) / cellH)))
		}
	} else {
		const pctMatch = styleTransform.match(/translate(?:3d)?\(\s*(-?[\d.]+)%\s*,\s*(-?[\d.]+)%/i)
		if (pctMatch) {
			const px = parseFloat(pctMatch[1])
			const py = parseFloat(pctMatch[2])
			if (!Number.isNaN(px) && !Number.isNaN(py)) {
				visCol = Math.max(0, Math.min(7, Math.round(px / 100)))
				visRow = Math.max(0, Math.min(7, Math.round(py / 100)))
			}
		}
	}

	if (visCol < 0 || visRow < 0) {
		const er = el.getBoundingClientRect()
		if (er.width <= 0 || er.height <= 0) return null
		const cx = er.left + er.width / 2 - rect.left
		const cy = er.top + er.height / 2 - rect.top
		visCol = Math.max(0, Math.min(7, Math.floor(cx / cellW)))
		visRow = Math.max(0, Math.min(7, Math.floor(cy / cellH)))
	}

	const flipped = isCgFlipped(board)
	const file = flipped ? 8 - visCol : visCol + 1
	const rank = flipped ? visRow + 1 : 8 - visRow
	return `${file}${rank}`
}

const isCgFlipped = (board: Element): boolean => {
	if (
		board.closest(".orientation-black") ||
		board.classList.contains("orientation-black") ||
		board.getAttribute("data-orientation") === "black" ||
		board.classList.contains("flipped") ||
		board.closest(".flipped")
	) {
		return true
	}
	if (
		board.closest(".orientation-white") ||
		board.classList.contains("orientation-white") ||
		board.getAttribute("data-orientation") === "white"
	) {
		return false
	}
	// Physical screen Y fallback: compare white vs black piece Y coordinates
	const pieces = board.querySelectorAll("piece")
	let wSum = 0
	let wCount = 0
	let bSum = 0
	let bCount = 0
	for (const p of Array.from(pieces)) {
		if (p.classList.contains("ghost") || p.classList.contains("fading")) continue
		const top = p.getBoundingClientRect().top
		if (top <= 0) continue
		if (p.classList.contains("white")) {
			wSum += top
			wCount++
		} else if (p.classList.contains("black")) {
			bSum += top
			bCount++
		}
	}
	if (wCount >= 4 && bCount >= 4) {
		const bAvg = bSum / bCount
		const wAvg = wSum / wCount
		const boardH = board.getBoundingClientRect().height || 300
		if (Math.abs(bAvg - wAvg) > boardH * 0.12) {
			return bAvg > wAvg
		}
	}
	return false
}

const findSquareNodesBoard = (): { board: HTMLElement; squares: { el: Element; sq: string }[] } | null => {
	const roots = getAllRoots()
	const sqSelector = "[data-square], [data-squareid], [data-sq], [data-coord], [data-cell]"
	let bestBoard: HTMLElement | null = null
	let bestSquares: { el: Element; sq: string }[] = []
	let bestArea = 0

	for (const root of roots) {
		const nodes = root.querySelectorAll(sqSelector)
		if (nodes.length < 32) continue

		// Group square elements by their closest common 64-square container
		const buckets = new Map<HTMLElement, { el: Element; sq: string }[]>()
		for (const node of Array.from(nodes)) {
			const raw =
				node.getAttribute("data-square") ??
				node.getAttribute("data-squareid") ??
				node.getAttribute("data-sq") ??
				node.getAttribute("data-coord") ??
				node.getAttribute("data-cell") ??
				""
			const numSq = sqNameToNumeric(raw)
			if (!numSq) continue

			// Climb up to find an ancestor representing the 8x8 board (width ~= height and contains many squares)
			let p = node.parentElement
			let boardCandidate: HTMLElement | null = null
			for (let depth = 0; depth < 4 && p; depth++) {
				const r = p.getBoundingClientRect()
				if (r.width >= 100 && r.height >= 100 && Math.abs(r.width - r.height) < r.width * 0.35) {
					boardCandidate = p
					break
				}
				p = p.parentElement
			}
			const target = boardCandidate ?? node.parentElement
			if (!target) continue
			let list = buckets.get(target)
			if (!list) {
				list = []
				buckets.set(target, list)
			}
			list.push({ el: node, sq: numSq })
		}

		for (const [container, sqList] of buckets.entries()) {
			if (sqList.length < 56 || !isVisibleBoard(container)) continue
			const r = container.getBoundingClientRect()
			const area = r.width * r.height
			if (area > bestArea) {
				bestArea = area
				bestBoard = container
				bestSquares = sqList
			}
		}
	}

	return bestBoard ? { board: bestBoard, squares: bestSquares } : null
}

interface CanvasNotationCache {
	rawSig: string
	moves: string[]
	checkpoints: { num: number; isBlack: boolean; fen: string; san: string }[]
	fen: string
	moveCount: number
}
let canvasTracker: CanvasBoardTracker | null = null
let cpReader: ChessPointReader | null = null
let lastCanvasSyncMs = 0
let lastCanvasGpuMs = 0
let lastCanvasSyncTlSig = ""
let lastCanvasSyncCanvas: HTMLCanvasElement | null = null
let lastCanvasSyncResult: CanvasTrackerResult | null = null
let lastCanvasSourceLabel = "Idle"

// Fast board-info cache: eliminates 5-8 full-DOM walks per 85ms tick!
type ActiveBoardInfo =
	| { kind: "chesscom"; board: HTMLElement; root: Document | ShadowRoot }
	| { kind: "chessground"; board: HTMLElement; root: Document | ShadowRoot }
	| { kind: "datasquare"; board: HTMLElement; squares: { el: Element; sq: string }[] }
	| { kind: "canvas_notation"; board: HTMLCanvasElement; root: Document | ShadowRoot }
	| null
let cachedBoardInfo: ActiveBoardInfo = null
let cachedBoardInfoMs = 0

const getCanvasTracker = (): CanvasBoardTracker => {
	if (!canvasTracker) {
		const host = typeof window !== "undefined" ? window.location.hostname || "default" : "default"
		canvasTracker = new CanvasBoardTracker(host)
	}
	return canvasTracker
}

const getCpReader = (): ChessPointReader => {
	if (!cpReader) cpReader = new ChessPointReader()
	return cpReader
}

export const markChessPointDirty = () => {
	cpReader?.markDirty()
}

export const getChessPointReadMode = (): ChessPointReadMode => getChessPointMode()

export const setChessPointReadMode = (mode: ChessPointReadMode) => {
	setChessPointMode(mode)
	cpReader?.markDirty()
	lastCanvasSyncMs = 0
	lastCanvasGpuMs = 0
	lastCanvasSyncTlSig = ""
	cachedBoardInfoMs = 0
}

export const isChessPointActive = (): boolean => isChessPointPage() || findActiveBoardInfo()?.kind === "canvas_notation"

export const getChessPointStatus = (): string => lastCanvasSourceLabel

export const setCanvasPerspectiveHint = (color: "White" | "Black") => {
	getCanvasTracker().setPerspectiveHint(color)
	lastCanvasSyncMs = 0
	lastCanvasGpuMs = 0
}

const pickBestSquareCanvas = (root: Document | ShadowRoot): { canvas: HTMLCanvasElement; root: Document | ShadowRoot; area: number } | null => {
	let best: { canvas: HTMLCanvasElement; root: Document | ShadowRoot; area: number } | null = null
	for (const el of Array.from(root.querySelectorAll("canvas"))) {
		const r = el.getBoundingClientRect()
		if (r.width < 180 || r.height < 180) continue
		const maxDim = Math.max(r.width, r.height)
		if (Math.abs(r.width - r.height) > maxDim * 0.25) continue
		const area = r.width * r.height
		if (!best || area > best.area) {
			best = { canvas: el as HTMLCanvasElement, root, area }
		}
	}
	return best
}

const findVisibleSquareCanvas = (): { canvas: HTMLCanvasElement; root: Document | ShadowRoot } | null => {
	// Fast path: check main document first without running getAllRoots() (querySelectorAll("*"))!
	const docBest = pickBestSquareCanvas(document)
	if (docBest) return { canvas: docBest.canvas, root: docBest.root }
	if (isChessPointPage()) return null
	const roots = getAllRoots()
	let best: { canvas: HTMLCanvasElement; root: Document | ShadowRoot; area: number } | null = null
	for (const root of roots) {
		if (root === document) continue
		const cand = pickBestSquareCanvas(root)
		if (cand && (!best || cand.area > best.area)) best = cand
	}
	return best ? { canvas: best.canvas, root: best.root } : null
}

const FIGURINE_ASCII: Record<string, string> = {
	"♔": "K",
	"♕": "Q",
	"♖": "R",
	"♗": "B",
	"♘": "N",
	"♙": "",
	"♚": "K",
	"♛": "Q",
	"♜": "R",
	"♝": "B",
	"♞": "N",
	"♟": "",
}

const normalizeSanToken = (raw: string): string => {
	let s = raw.trim().replace(/[!?‼⁇]+$/g, "")
	for (const [uni, ch] of Object.entries(FIGURINE_ASCII)) {
		if (s.includes(uni)) s = s.replaceAll(uni, ch)
	}
	if (/^0-0-0([+#])?$/i.test(s) || /^o-o-o([+#])?$/i.test(s)) {
		return s.replace(/^[0o]-[0o]-[0o]/i, "O-O-O")
	}
	if (/^0-0([+#])?$/i.test(s) || /^o-o([+#])?$/i.test(s)) {
		return s.replace(/^[0o]-[0o]/i, "O-O")
	}
	return s
}

const SAN_TOKEN_RE = /^([KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|O-O(?:-O)?)[+#]?$/

const collectSpacedMoveText = (container: Element): string => {
	const chunks: string[] = []
	const walk = (node: Node) => {
		if (node instanceof Element) {
			if (node.id === "cc-parent") return
			// Keep tiny multi-span tokens intact unless children contain separate move numbers
			const children = Array.from(node.children)
			if (children.length === 0) {
				const t = (node.textContent ?? "").replace(/\s+/g, " ").trim()
				if (t) chunks.push(t)
				return
			}
			for (const child of Array.from(node.childNodes)) {
				walk(child)
			}
			return
		}
		if (node.nodeType === Node.TEXT_NODE) {
			const t = (node.textContent ?? "").replace(/\s+/g, " ").trim()
			if (t) chunks.push(t)
		}
	}
	walk(container)
	const joined = chunks.join(" ")
	// Separate accidentally glued pills like "bxc67.", "e8=Q+9.", or "O-O9." -> "bxc6 7."
	return joined.replace(/([a-h][1-8][+#]?|(?:O-O(?:-O)?|0-0(?:-0)?|[QRBN])[+#]?)(\d+\.)/gi, "$1 $2")
}

interface ParsedMovePair {
	num: number
	sans: string[]
}

const extractSequentialPairs = (rawText: string): ParsedMovePair[] => {
	const cleaned = rawText
		.replace(/\b(1-0|0-1|1\/2-1\/2|\*)\b/g, " ")
		.replace(/(\d+)\.(?=[KQRBNO0a-h♔♕♖♗♘♙♚♛♜♝♞♟])/gi, "$1. ")
	const rawTokens = cleaned.split(/\s+/).filter(Boolean)
	const tokens: string[] = []
	for (const tok of rawTokens) {
		const norm = normalizeSanToken(tok)
		if (/^\d+\./.test(tok) || SAN_TOKEN_RE.test(norm)) {
			tokens.push(tok)
			continue
		}
		const expanded = tok
			.replace(/((?:O-O(?:-O)?|0-0(?:-0)?|=[QRBN])[+#]?|[+#])(?=[KQRBNO0a-h♔♕♖♗♘♙♚♛♜♝♞♟])/gi, "$1 ")
			.replace(/([a-h][1-8])(?=(?:O-O|0-0|[KQRBN♔♕♖♗♘♙♚♛♜♝♞♟]|[a-h](?:x|[1-8])))/g, "$1 ")
			.split(/\s+/)
			.filter(Boolean)
		tokens.push(...expanded)
	}

	let bestRun: ParsedMovePair[] = []
	let curRun: ParsedMovePair[] = []
	let curPair: ParsedMovePair | null = null

	const flushRun = () => {
		if (curPair && curPair.sans.length > 0) curRun.push(curPair)
		curPair = null
		if (curRun.length > bestRun.length) bestRun = curRun
		curRun = []
	}

	for (const rawTok of tokens) {
		const numMatch = rawTok.match(/^(\d+)\.\.?\.?$/)
		if (numMatch) {
			const n = parseInt(numMatch[1], 10)
			if (n >= 1 && n <= 400) {
				// Keep the same move pair on notations like "1. e4 1... e5"
				if (rawTok.endsWith("...") && curPair && curPair.num === n && curPair.sans.length === 1) {
					continue
				}
				if (curPair && curPair.sans.length > 0) curRun.push(curPair)
				if (curRun.length > 0 && n !== curRun[curRun.length - 1].num + 1) {
					if (curRun.length > bestRun.length) bestRun = curRun
					curRun = []
				}
				curPair = { num: n, sans: [] }
				continue
			}
		}
		if (!curPair) continue
		const san = normalizeSanToken(rawTok)
		if (SAN_TOKEN_RE.test(san) && curPair.sans.length < 2) {
			curPair.sans.push(san)
		} else if (curPair.sans.length > 0 && !/^(Move|Timeline|\.\.\.)$/i.test(rawTok)) {
			if (curPair.sans.length >= 2) {
				flushRun()
			}
		}
	}
	if (curPair && curPair.sans.length > 0) curRun.push(curPair)
	if (curRun.length > bestRun.length) bestRun = curRun
	return bestRun
}

const findCanvasNotationPairs = (scopeRoot: Document | ShadowRoot): { pairs: ParsedMovePair[]; hasGameUi: boolean } => {
	const roots = [scopeRoot, ...getAllRoots().filter((r) => r !== scopeRoot)]
	let bestPairs: ParsedMovePair[] = []
	let hasGameUi = false

	for (const root of roots) {
		// 1. Direct selector match for common move timelines / notation cards
		const directSelectors = [
			"[class*='timeline' i]",
			"[class*='move-list' i]",
			"[class*='movelist' i]",
			"[class*='notation' i]",
			"[class*='pgn' i]",
			".moves",
		].join(", ")
		for (const el of Array.from(root.querySelectorAll(directSelectors))) {
			if (el.closest("#cc-parent")) continue
			const txt = collectSpacedMoveText(el)
			const pairs = extractSequentialPairs(txt)
			if (pairs.length > bestPairs.length) bestPairs = pairs
		}

		// 2. Scan for headings/buttons like "Move Timeline" or "Resign" (handles obfuscated Tailwind class names like ChessPoint)
		for (const el of Array.from(root.querySelectorAll("h1, h2, h3, h4, p, span, div, button"))) {
			if (el.closest("#cc-parent") || el.children.length > 2) continue
			const t = (el.textContent ?? "").trim()
			if (/^move\s*(?:timeline|history)\b/i.test(t)) {
				hasGameUi = true
				let box: Element | null = el.parentElement
				for (let up = 0; up < 4 && box && box.tagName !== "BODY" && !box.querySelector("canvas"); up++) {
					const cardText = collectSpacedMoveText(box)
					const pairs = extractSequentialPairs(cardText)
					if (pairs.length > bestPairs.length) bestPairs = pairs
					box = box.parentElement
				}
			} else if (/^resign$/i.test(t) || /^offer\s*draw$/i.test(t)) {
				hasGameUi = true
			}
		}

		// 3. Fallback: scan individual move pill elements ("6. Nxc6 bxc6", "18. g4") anywhere outside CC UI
		if (bestPairs.length === 0) {
			const matchedEls: Element[] = []
			const pillTexts: string[] = []
			for (const el of Array.from(root.querySelectorAll("button, span, div, li, p"))) {
				if (el.closest("#cc-parent") || el.children.length > 3) continue
				if (matchedEls.some((parent) => parent.contains(el))) continue
				const t = (el.textContent ?? "").replace(/\s+/g, " ").trim()
				if (t.length >= 4 && t.length <= 28 && /^\d+\.\s*[A-Za-z0-9+=#-]+(?:\s+[A-Za-z0-9+=#-]+)?$/.test(t)) {
					matchedEls.push(el)
					pillTexts.push(t)
				}
			}
			if (pillTexts.length > 0) {
				const pairs = extractSequentialPairs(pillTexts.join(" "))
				if (pairs.length > bestPairs.length) bestPairs = pairs
			}
		}
	}

	return { pairs: bestPairs, hasGameUi }
}

const getCanvasNotationState = (scopeRoot: Document | ShadowRoot, boardEl?: HTMLElement | null) => {
	const snap = getCpReader().read(scopeRoot, boardEl, false)
	if (!snap) return null
	return {
		rawSig: snap.sig,
		moves: snap.rawMoves,
		checkpoints: [] as { num: number; isBlack: boolean; fen: string; san: string }[],
		fen: snap.fen,
		moveCount: snap.moveCount,
		chess: snap.chess,
		perspective: snap.perspective,
		turn: snap.turn,
		source: snap.source,
	}
}

const syncCanvasState = (canvas: HTMLCanvasElement, root: Document | ShadowRoot): CanvasTrackerResult | null => {
	const now = Date.now()
	const mode = getChessPointMode()
	const tracker = getCanvasTracker()

	// Dedicated TIMELINE mode: zero GPU pixel readback per move, instant 0ms full-page Move Timeline reading!
	if (mode === "timeline") {
		const tl = getCpReader().read(root, canvas, false)
		if (tl) {
			const res: CanvasTrackerResult = {
				chess: tl.chess,
				fen: tl.fen,
				moveCount: tl.moveCount,
				perspective: tl.perspective ?? lastCanvasSyncResult?.perspective ?? "White",
				normRect: tracker.getLastNormRect(),
				source: "canvas_timeline",
				sig: `tl|${tl.moveCount}|${tl.fen}`,
			}
			// Refresh inner grid rect lazily once per canvas mount, without polling GPU every frame
			if (lastCanvasSyncCanvas !== canvas) {
				const snap = tracker.snapshotCanvas(canvas)
				if (snap) {
					const cvRes = tracker.syncFromPixels(snap.data, snap.w, snap.h, { fen: tl.fen, moveCount: tl.moveCount, turn: tl.turn }, false)
					if (cvRes) {
						res.normRect = cvRes.normRect
						res.perspective = tl.perspective ?? cvRes.perspective
						setCanvasNormRect(cvRes.normRect)
					}
				}
				lastCanvasGpuMs = now
			}
			lastCanvasSourceLabel = `Timeline (${tl.moveCount})`
			lastCanvasSyncCanvas = canvas
			lastCanvasSyncMs = now
			lastCanvasSyncTlSig = tl.sig
			lastCanvasSyncResult = res
			return res
		}
		lastCanvasSourceLabel = "Timeline (waiting)"
		return lastCanvasSyncResult
	}

	// Read cached Move Timeline first (O(1) textContent check on unchanged frames — zero GPU work!).
	const tl = mode === "canvas" ? null : getCpReader().read(root, canvas, false)
	const hint = tl ? { fen: tl.fen, moveCount: tl.moveCount, turn: tl.turn } : null

	// Fast path in AUTO mode: when a verified Move Timeline is active, emit at 0ms when tl.sig changes
	// and throttle expensive GPU getImageData() verification to once every 900ms (~90%+ less mobile jank!).
	if (mode === "auto" && tl) {
		const tlChanged = tl.sig !== lastCanvasSyncTlSig
		const canvasChanged = lastCanvasSyncCanvas !== canvas
		const needGpuVerify = canvasChanged || (!tlChanged && now - lastCanvasGpuMs >= 900)

		if (!needGpuVerify) {
			if (tlChanged || !lastCanvasSyncResult) {
				const fastRes: CanvasTrackerResult = {
					chess: tl.chess,
					fen: tl.fen,
					moveCount: tl.moveCount,
					perspective: tl.perspective ?? lastCanvasSyncResult?.perspective ?? "White",
					normRect: tracker.getLastNormRect(),
					source: "canvas_timeline",
					sig: `tl|${tl.moveCount}|${tl.fen}`,
				}
				lastCanvasSourceLabel = `Timeline (${tl.moveCount})`
				lastCanvasSyncCanvas = canvas
				lastCanvasSyncMs = now
				lastCanvasSyncTlSig = tl.sig
				lastCanvasSyncResult = fastRes
				return fastRes
			}
			return lastCanvasSyncResult
		}

		// Calm background GPU verification (at most ~1.1x/sec while Move Timeline drives moves instantly)
		lastCanvasGpuMs = now
		const cvRes = tracker.syncFromCanvas(canvas, hint)
		if (cvRes) {
			if (cvRes.moveCount === 0 && cvRes.source === "canvas_track" && tl.moveCount > 2) {
				getCpReader().reset()
			}
			setCanvasNormRect(cvRes.normRect)
			lastCanvasSourceLabel =
				cvRes.source === "canvas_timeline"
					? `Timeline (${cvRes.moveCount})`
					: cvRes.source === "canvas_reconstruct"
						? `Canvas scan (${cvRes.moveCount})`
						: `Canvas track (${cvRes.moveCount})`
			lastCanvasSyncCanvas = canvas
			lastCanvasSyncMs = now
			lastCanvasSyncTlSig = tl.sig
			lastCanvasSyncResult = cvRes
			return cvRes
		}

		const fallback: CanvasTrackerResult = {
			chess: tl.chess,
			fen: tl.fen,
			moveCount: tl.moveCount,
			perspective: tl.perspective ?? "White",
			normRect: tracker.getLastNormRect(),
			source: "canvas_timeline",
			sig: `tl|${tl.moveCount}|${tl.fen}`,
		}
		lastCanvasSourceLabel = `Timeline (${tl.moveCount})`
		lastCanvasSyncCanvas = canvas
		lastCanvasSyncMs = now
		lastCanvasSyncTlSig = tl.sig
		lastCanvasSyncResult = fallback
		return fallback
	}

	// Pure canvas tracking (no Move Timeline found or user explicitly selected "Canvas")
	if (lastCanvasSyncCanvas === canvas && lastCanvasSyncResult && now - lastCanvasSyncMs < 180) {
		return lastCanvasSyncResult
	}

	lastCanvasGpuMs = now
	const res = tracker.syncFromCanvas(canvas, null)
	if (res) {
		setCanvasNormRect(res.normRect)
		lastCanvasSourceLabel =
			res.source === "canvas_reconstruct" ? `Canvas scan (${res.moveCount})` : `Canvas track (${res.moveCount})`
		lastCanvasSyncCanvas = canvas
		lastCanvasSyncMs = now
		lastCanvasSyncResult = res
		return res
	}
	return lastCanvasSyncResult
}

const isChessCanvasBoard = (canvas: HTMLCanvasElement, root: Document | ShadowRoot): boolean => {
	if (isChessPointPage()) return true
	if (getCpReader().read(root, canvas, false) !== null) return true
	const snap = getCanvasTracker().snapshotCanvas(canvas)
	if (!snap) return false
	return isCanvasCheckerboard(snap.data, snap.w, snap.h)
}

const detectCanvasPerspective = (canvas: HTMLCanvasElement, chess: Chess): "White" | "Black" | null => {
	try {
		// Use shared 128x128 offscreen snapshot instead of full-resolution Retina getImageData() (multi-MB stall on phones!)
		const snap = getCanvasTracker().snapshotCanvas(canvas)
		if (!snap || snap.w < 32 || snap.h < 32) return null
		const { data, w, h } = snap
		const cellW = w / 8
		const cellH = h / 8

		const sqOcc = new Array<boolean>(64).fill(false)
		const sqWhite = new Array<boolean>(64).fill(false)

		const sampleLuma = (px: number, py: number): { lu: number; sat: number; maxC: number; r: number; g: number; b: number } => {
			const x = Math.max(0, Math.min(w - 1, px | 0))
			const y = Math.max(0, Math.min(h - 1, py | 0))
			const off = (y * w + x) * 4
			const r = data[off]
			const g = data[off + 1]
			const b = data[off + 2]
			const maxC = Math.max(r, g, b)
			const minC = Math.min(r, g, b)
			return { lu: 0.299 * r + 0.587 * g + 0.114 * b, sat: maxC - minC, maxC, r, g, b }
		}

		for (let row = 0; row < 8; row++) {
			const top = row * cellH
			for (let col = 0; col < 8; col++) {
				const left = col * cellW
				const edgePts = [
					sampleLuma(left + cellW * 0.16, top + cellH * 0.16),
					sampleLuma(left + cellW * 0.84, top + cellH * 0.16),
					sampleLuma(left + cellW * 0.16, top + cellH * 0.84),
					sampleLuma(left + cellW * 0.84, top + cellH * 0.84),
				]
				const bgR = (edgePts[0].r + edgePts[1].r + edgePts[2].r + edgePts[3].r) / 4
				const bgG = (edgePts[0].g + edgePts[1].g + edgePts[2].g + edgePts[3].g) / 4
				const bgB = (edgePts[0].b + edgePts[1].b + edgePts[2].b + edgePts[3].b) / 4
				const bgLuma = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB

				const coreLumas: number[] = []
				const grid7: number[] = []
				let diffCount = 0
				let brightWhite = 0
				let brightAboveBg = 0
				let solidDark = 0
				for (let gy = 0; gy < 7; gy++) {
					const py = top + (0.22 + gy * (0.56 / 6)) * cellH
					const inCenterY = gy >= 1 && gy <= 5
					for (let gx = 0; gx < 7; gx++) {
						const px = left + (0.22 + gx * (0.56 / 6)) * cellW
						const s = sampleLuma(px, py)
						grid7.push(s.lu)
						const manhattan = Math.abs(s.r - bgR) + Math.abs(s.g - bgG) + Math.abs(s.b - bgB)
						if (manhattan > 38) diffCount++
						if (inCenterY && gx >= 1 && gx <= 5) {
							coreLumas.push(s.lu)
							if (s.lu < 108) solidDark++
							if (s.lu >= 166 && (s.sat <= 92 || s.maxC >= 200)) {
								brightWhite++
								if (s.lu > bgLuma + 16) brightAboveBg++
							}
						}
					}
				}
				let edgeHits = 0
				for (let gy = 0; gy < 7; gy++) {
					for (let gx = 0; gx < 7; gx++) {
						const idx7 = gy * 7 + gx
						if (gx + 1 < 7 && Math.abs(grid7[idx7] - grid7[idx7 + 1]) >= 26) edgeHits++
						if (gy + 1 < 7 && Math.abs(grid7[idx7] - grid7[idx7 + 7]) >= 26) edgeHits++
					}
				}
				const occupied = diffCount >= 9 || edgeHits >= 10
				sqOcc[row * 8 + col] = occupied
				if (occupied) {
					coreLumas.sort((a, b) => a - b)
					const coreMedian = coreLumas[Math.floor(coreLumas.length / 2)]
					sqWhite[row * 8 + col] =
						bgLuma >= 175
							? coreMedian >= 155 || (brightWhite >= 8 && solidDark <= 8 && brightWhite > solidDark)
							: brightAboveBg >= 3 || coreMedian >= 132
				}
			}
		}

		const board = chess.board()
		let whiteBottomScore = 0
		let blackBottomScore = 0
		for (let row = 0; row < 8; row++) {
			for (let col = 0; col < 8; col++) {
				const idx = row * 8 + col
				const wPiece = board[row][col]
				const bPiece = board[7 - row][7 - col]
				if (wPiece) {
					if (sqOcc[idx]) whiteBottomScore += sqWhite[idx] === (wPiece.color === "w") ? 3 : 0
				} else if (!sqOcc[idx]) {
					whiteBottomScore += 1
				}
				if (bPiece) {
					if (sqOcc[idx]) blackBottomScore += sqWhite[idx] === (bPiece.color === "w") ? 3 : 0
				} else if (!sqOcc[idx]) {
					blackBottomScore += 1
				}
			}
		}
		if (whiteBottomScore >= blackBottomScore + 5) return "White"
		if (blackBottomScore >= whiteBottomScore + 5) return "Black"
		return null
	} catch {
		return null
	}
}

const findActiveBoardInfo = (): ActiveBoardInfo => {
	const now = Date.now()
	const cacheTtl = cachedBoardInfo?.kind === "canvas_notation" || isChessPointPage() ? 1200 : 280
	if (cachedBoardInfo && cachedBoardInfo.board.isConnected && now - cachedBoardInfoMs < cacheTtl) {
		return cachedBoardInfo
	}

	// Fast path for ChessPoint: query <canvas> directly without ever calling querySelectorAll("*")!
	if (isChessPointPage()) {
		const cv = pickBestSquareCanvas(document)
		if (cv) {
			cachedBoardInfo = { kind: "canvas_notation", board: cv.canvas, root: cv.root }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
		cachedBoardInfo = null
		cachedBoardInfoMs = now
		return null
	}

	const roots = getAllRoots()

	// 1. Chess.com (highest priority — exact 1:1 behavior preserved!)
	for (const root of roots) {
		const boards = Array.from(root.querySelectorAll("wc-chess-board, chess-board"))
		const best = pickLargestVisible(boards)
		if (best) {
			cachedBoardInfo = { kind: "chesscom", board: best, root }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
	}
	// Fallback if board is briefly zero-sized while mounting
	for (const root of roots) {
		const fallback = root.querySelector("wc-chess-board, chess-board") as HTMLElement | null
		if (fallback) {
			cachedBoardInfo = { kind: "chesscom", board: fallback, root }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
	}

	// 2. Lichess / Chessground (cg-board — pick largest visible board so mini previews never hijack)
	const cgCandidates: { board: HTMLElement; root: Document | ShadowRoot; area: number }[] = []
	for (const root of roots) {
		for (const el of Array.from(root.querySelectorAll("cg-board"))) {
			if (!isVisibleBoard(el)) continue
			const r = el.getBoundingClientRect()
			cgCandidates.push({ board: el as HTMLElement, root, area: r.width * r.height })
		}
	}
	if (cgCandidates.length > 0) {
		cgCandidates.sort((a, b) => b.area - a.area)
		cachedBoardInfo = { kind: "chessground", board: cgCandidates[0].board, root: cgCandidates[0].root }
		cachedBoardInfoMs = now
		return cachedBoardInfo
	}

	// 3. Dedicated ChessPoint canvas+timeline reader (prioritized cleanly on chesspoint.org!)
	if (isChessPointPage()) {
		const cv = findVisibleSquareCanvas()
		if (cv) {
			cachedBoardInfo = { kind: "canvas_notation", board: cv.canvas, root: cv.root }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
	}

	// 4. react-chessboard / chessboard.js / chessboard-element / generic [data-square] boards
	const ds = findSquareNodesBoard()
	if (ds) {
		cachedBoardInfo = { kind: "datasquare", board: ds.board, squares: ds.squares }
		cachedBoardInfoMs = now
		return cachedBoardInfo
	}

	// 5. Generic Canvas chessboard (with or without visible Move Timeline)
	const cv = findVisibleSquareCanvas()
	if (cv && isChessCanvasBoard(cv.canvas, cv.root)) {
		cachedBoardInfo = { kind: "canvas_notation", board: cv.canvas, root: cv.root }
		cachedBoardInfoMs = now
		return cachedBoardInfo
	}

	cachedBoardInfo = null
	cachedBoardInfoMs = now
	return null
}

export const getActiveBoardElement = (): HTMLElement | null => findActiveBoardInfo()?.board ?? null

export const hasCanvasBoard = (): boolean => !!findVisibleSquareCanvas()

export const isBoardDragging = (): boolean => {
	const info = findActiveBoardInfo()
	if (!info) return false
	if (info.kind === "chesscom") {
		return !!info.board.querySelector(".piece.dragging, .dragging")
	}
	if (info.kind === "chessground") {
		return !!info.board.querySelector("piece.dragging")
	}
	return !!info.board.querySelector(".dragging, [data-dragging='true']")
}

/**
 * Automatically detects whether White or Black pieces sit at the bottom of the visible board
 * using explicit orientation classes first, then square/piece Y-coordinates as a universal fallback.
 */
export const detectBottomPerspective = (): "White" | "Black" | null => {
	const info = findActiveBoardInfo()
	if (!info) return null

	if (info.kind === "chesscom") {
		if (info.board.classList.contains("flipped") || !!info.board.closest(".flipped")) {
			return "Black"
		}
		// Physical piece-Y check for Chess.com layouts where .flipped sits on another node
		let r1Sum = 0
		let r1Count = 0
		let r8Sum = 0
		let r8Count = 0
		let wSum = 0
		let wCount = 0
		let bSum = 0
		let bCount = 0
		const pieces = info.board.querySelectorAll(".piece")
		for (const p of Array.from(pieces)) {
			const top = p.getBoundingClientRect().top
			if (top <= 0) continue
			for (const cls of Array.from(p.classList)) {
				if (cls.startsWith("square-") && cls.length === 9) {
					const rk = cls[8]
					if (rk === "1") {
						r1Sum += top
						r1Count++
					} else if (rk === "8") {
						r8Sum += top
						r8Count++
					}
				} else if (cls.length === 2 && (cls[0] === "w" || cls[0] === "b")) {
					if (cls[0] === "w") {
						wSum += top
						wCount++
					} else {
						bSum += top
						bCount++
					}
				}
			}
		}
		if (r1Count > 0 && r8Count > 0) {
			const avg1 = r1Sum / r1Count
			const avg8 = r8Sum / r8Count
			if (Math.abs(avg1 - avg8) > 15) return avg1 < avg8 ? "Black" : "White"
		}
		if (wCount >= 4 && bCount >= 4) {
			const bAvg = bSum / bCount
			const wAvg = wSum / wCount
			if (Math.abs(bAvg - wAvg) > 20) return bAvg > wAvg ? "Black" : "White"
		}
		return "White"
	}

	if (info.kind === "chessground") {
		return isCgFlipped(info.board) ? "Black" : "White"
	}

	if (info.kind === "canvas_notation") {
		const cvRes = syncCanvasState(info.board, info.root)
		if (cvRes) return cvRes.perspective
		const st = getCanvasNotationState(info.root)
		if (st) {
			const ch = new Chess()
			try {
				ch.load(st.fen)
				return detectCanvasPerspective(info.board, ch)
			} catch {
				return null
			}
		}
		return null
	}

	// Universal [data-square] fallback: compare screen Y of rank-1 squares vs rank-8 squares
	let rank1Sum = 0
	let rank1Count = 0
	let rank8Sum = 0
	let rank8Count = 0
	for (const { el, sq } of info.squares) {
		const rank = sq[1]
		if (rank === "1" || rank === "8") {
			const top = el.getBoundingClientRect().top
			if (rank === "1") {
				rank1Sum += top
				rank1Count++
			} else {
				rank8Sum += top
				rank8Count++
			}
		}
	}
	if (rank1Count > 0 && rank8Count > 0) {
		const r1 = rank1Sum / rank1Count
		const r8 = rank8Sum / rank8Count
		if (Math.abs(r1 - r8) > 10) {
			return r1 < r8 ? "Black" : "White"
		}
	}

	return null
}

const getChessComPieceMap = (scope: Document | ShadowRoot | Element): Record<string, string> => {
	const map: Record<string, string> = {}
	const nodes = scope.querySelectorAll(".piece")
	for (const el of Array.from(nodes)) {
		let sq: string | null = null
		let pc: string | null = null
		for (const cls of Array.from(el.classList)) {
			if (cls.startsWith("square-") && cls.length === 9) {
				sq = cls.slice(7)
			} else if (cls.length === 2 && (cls[0] === "w" || cls[0] === "b")) {
				pc = cls
			}
		}
		if (sq && pc) map[sq] = pc
	}
	return map
}

const getLichessPieceMap = (board: Element): Record<string, string> => {
	const map: Record<string, string> = {}
	const pieces = board.querySelectorAll("piece")
	for (const el of Array.from(pieces)) {
		if (
			el.classList.contains("ghost") ||
			el.classList.contains("dragging") ||
			el.classList.contains("fading")
		) {
			continue
		}
		const color = el.classList.contains("white") ? "w" : el.classList.contains("black") ? "b" : null
		if (!color) continue
		let roleChar: string | null = null
		for (const [role, ch] of Object.entries(ROLE_TO_CHAR)) {
			if (el.classList.contains(role)) {
				roleChar = ch
				break
			}
		}
		if (!roleChar) continue
		const sq = getCgSquareFromEl(el, board)
		if (sq) map[sq] = `${color}${roleChar}`
	}
	return map
}

const getDataSquarePieceMap = (squares: { el: Element; sq: string }[]): Record<string, string> => {
	const map: Record<string, string> = {}
	for (const { el, sq } of squares) {
		const pc = extractPieceFromSquareEl(el)
		if (pc) map[sq] = pc
	}
	return map
}

const getPieceMap = (): Record<string, string> => {
	const info = findActiveBoardInfo()
	if (info?.kind === "canvas_notation") return {}
	if (info?.kind === "chesscom") {
		const map = getChessComPieceMap(info.board)
		if (Object.keys(map).length > 0) return map
		return getChessComPieceMap(info.root)
	}
	if (info?.kind === "chessground") {
		return getLichessPieceMap(info.board)
	}
	if (info?.kind === "datasquare") {
		return getDataSquarePieceMap(info.squares)
	}
	if (isChessPointPage()) return {}
	// Ultimate fallback: scan document for Chess.com .piece classes
	return getChessComPieceMap(document)
}

export const getPieceMapSnapshot = (): Record<string, string> => getPieceMap()

const inferTurnFromHighlights = (pieceMap: Record<string, string>): "w" | "b" | null => {
	const info = findActiveBoardInfo()
	const seenColors = new Set<"w" | "b">()

	if (!info || info.kind === "chesscom") {
		const scope = info?.board ?? document
		const highlights = scope.querySelectorAll(".highlight")
		for (const el of Array.from(highlights)) {
			for (const cls of Array.from(el.classList)) {
				if (cls.startsWith("square-") && cls.length === 9) {
					const sq = cls.slice(7)
					const pc = pieceMap[sq]
					if (pc && (pc[0] === "w" || pc[0] === "b")) seenColors.add(pc[0])
				}
			}
		}
		if (seenColors.size === 1) {
			return seenColors.has("w") ? "b" : "w"
		}
		return null
	}

	if (info.kind === "chessground") {
		const lastMoves = info.board.querySelectorAll("square.last-move")
		for (const el of Array.from(lastMoves)) {
			const sq = getCgSquareFromEl(el, info.board)
			const pc = sq ? pieceMap[sq] : null
			if (pc && (pc[0] === "w" || pc[0] === "b")) seenColors.add(pc[0])
		}
		if (seenColors.size === 1) {
			return seenColors.has("w") ? "b" : "w"
		}
		return null
	}

	if (info.kind === "datasquare") {
		const hlPattern = /(last[-_]?move|lastmove|previous[-_]?move|moved|highlight|square[-_]last)/i
		for (const { el, sq } of info.squares) {
			const cls = el.getAttribute("class") ?? ""
			const isHl =
				hlPattern.test(cls) ||
				el.getAttribute("data-last-move") === "true" ||
				el.getAttribute("data-highlight") === "true" ||
				!!el.querySelector(".last-move, .highlight")
			if (isHl) {
				const pc = pieceMap[sq]
				if (pc && (pc[0] === "w" || pc[0] === "b")) seenColors.add(pc[0])
			}
		}
		if (seenColors.size === 1) {
			return seenColors.has("w") ? "b" : "w"
		}
	}

	return null
}

const inferCastlingFlags = (pieceMap: Record<string, string>): string => {
	let flags = ""
	if (pieceMap["51"] === "wk") {
		if (pieceMap["81"] === "wr") flags += "K"
		if (pieceMap["11"] === "wr") flags += "Q"
	}
	if (pieceMap["58"] === "bk") {
		if (pieceMap["88"] === "br") flags += "k"
		if (pieceMap["18"] === "br") flags += "q"
	}
	return flags || "-"
}

/**
 * Returns a fast, rock-solid fingerprint of the current board position so move detection
 * works even when sites hide or restructure the move list on mobile WebView.
 */
export const getBoardKey = (): string => {
	const info = findActiveBoardInfo()
	if (info?.kind === "canvas_notation") {
		const cvRes = syncCanvasState(info.board, info.root)
		if (cvRes) return cvRes.sig
		const st = getCanvasNotationState(info.root)
		return st ? `canvas|${st.moveCount}|${st.fen}` : ""
	}
	const pieceMap = getPieceMap()
	const keys = Object.keys(pieceMap).sort()
	if (keys.length === 0) return ""
	const placement = keys.map((k) => `${k}:${pieceMap[k]}`).join(",")
	const turn = inferTurnFromHighlights(pieceMap) ?? (getMoveCount() % 2 === 0 ? "w" : "b")
	return `${turn}|${getMoveCount()}|${placement}`
}

export const getFen = () => {
	const pieceMap = getPieceMap()
	let fen_string = ""
	for (let y = 8; y >= 1; y--) {
		let empty = 0
		for (let x = 1; x <= 8; x++) {
			if (x === 1 && y !== 8) fen_string += "/"
			const piece = pieceMap[`${x}${y}`] ?? null
			if (piece === null) {
				empty++
			} else {
				if (empty > 0) {
					fen_string += `${empty}`
					empty = 0
				}
				fen_string += piece[0] === "b" ? piece[1] : piece[1].toUpperCase()
			}
		}
		if (empty > 0) fen_string += `${empty}`
	}

	const count = getMoveCount()
	const turn = inferTurnFromHighlights(pieceMap) ?? (count % 2 === 0 ? "w" : "b")
	const castling = inferCastlingFlags(pieceMap)
	const fullMove = Math.max(1, Math.floor(count / 2) + 1)
	return `${fen_string} ${turn} ${castling} - 0 ${fullMove}`
}

const getMoves = () => {
	const moves: string[] = []
	const moveDivs = queryMoveNodes()
	for (const moveDiv of moveDivs) {
		const figEl = moveDiv.querySelector("[data-figurine]")
		const piece = figEl?.getAttribute("data-figurine") ?? moveDiv.children[0]?.getAttribute("data-figurine") ?? ""
		const mv = (moveDiv.textContent ?? "")
			.replace(/\s+/g, "")
			.replace(/[!?]+/g, "")
			.trim()
		if (!mv || /^\d+\.+$/.test(mv) || /^\d+:\d+/.test(mv)) continue
		moves.push(mv.endsWith("=") ? mv + piece : piece + mv)
	}
	return moves.join(" ")
}

export const getChess = (forcedGamemode: string | null = null) => {
	const modeEl = document.getElementById("cc-current-gamemode") as HTMLSpanElement | null
	const gamemode = (forcedGamemode ?? modeEl?.innerText ?? "Standard") === "Standard"

	const activeInfo = findActiveBoardInfo()
	if (activeInfo?.kind === "canvas_notation") {
		const cvRes = syncCanvasState(activeInfo.board, activeInfo.root)
		if (cvRes) return cvRes.chess
		const st = getCanvasNotationState(activeInfo.root, activeInfo.board)
		if (st?.chess) return st.chess
	}
	// Dedicated ChessPoint full-page fallback: even if the <canvas> is briefly unmounted/resizing,
	// keep reading Move Timeline smoothly with zero stalling!
	if (isChessPointPage()) {
		const tl = getCpReader().read(document, null, false)
		if (tl?.chess) {
			lastCanvasSourceLabel = `Timeline (${tl.moveCount})`
			return tl.chess
		}
	}

	const pieceMap = getPieceMap()
	const hasBoard = Object.keys(pieceMap).length > 0

	if (gamemode) {
		const moves = getMoves()
		if (moves.length > 0) {
			const chess = new Chess()
			try {
				chess.loadPgn(moves)
				// Sanity-check move-list turn against live board highlight turn so stale/partial move lists never desync.
				const liveTurn = inferTurnFromHighlights(pieceMap)
				if (!liveTurn || chess.turn() === liveTurn) {
					return chess
				}
			} catch {
				// Fall through to live DOM FEN extraction below.
			}
		}
	}

	if (!hasBoard) throw new Error("No game found")
	const fen = getFen()
	const chess = new Chess()
	try {
		chess.load(fen)
		return chess
	} catch {
		// If turn inference briefly disagreed during a check position, try the opposite turn before failing.
		const parts = fen.split(" ")
		if (parts.length >= 2) {
			parts[1] = parts[1] === "w" ? "b" : "w"
			try {
				chess.load(parts.join(" "))
				return chess
			} catch {
				// Fall through
			}
		}
		throw new Error("No game found")
	}
}

const win = window as unknown as { __ccInitialized?: boolean }
if (!win.__ccInitialized) {
	win.__ccInitialized = true
	console.log(
		"         %chttps://github.com/jameslinimk/chess-com-cheater%c - by Linimik\n" + "%c♔ Chess.com cheats initialized ♕",
		"text-decoration: underline; color: gray; background: #222",
		"color: white; background: #222",
		"color: green; background: #222; font-size: 250%",
	)
	checkVersion()
	engine

	// Toastify css
	const css = document.head.appendChild(document.createElement("link"))
	css.rel = "stylesheet"
	css.type = "text/css"
	css.href = "https://cdn.jsdelivr.net/npm/toastify-js/src/toastify.min.css"

	loadPopup()
}
