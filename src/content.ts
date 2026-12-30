import { Chess, type Color } from "chess.js"
import { resetArrowsState, setCanvasNormRect } from "./arrows.js"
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

let cachedRoots: (Document | ShadowRoot)[] = []
let cachedRootsMs = 0

const getAllRoots = (): (Document | ShadowRoot)[] => {
	const now = Date.now()
	if (cachedRoots.length > 0 && now - cachedRootsMs < 1500) {
		return cachedRoots.filter((r) => (r === document ? true : (r as ShadowRoot).host?.isConnected ?? true))
	}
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
	cachedRoots = roots
	cachedRootsMs = now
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
	const fallbackSelectors = [
		".move-list [data-ply]:not(.time-white):not(.time-black)",
		"wc-simple-move-list [data-ply]:not(.time-white):not(.time-black)",
		"[data-ply].node:not(.time-white):not(.time-black)",
		"span.node-highlight-content",
		".move-text-component",
	].join(", ")

	// Fast path on document directly (avoids scanning 3,000+ DOM elements via getAllRoots on every tick!)
	const docDesktop = document.querySelectorAll("div[data-ply]:not(.time-white):not(.time-black)")
	if (docDesktop.length > 0) return dedupeByPly(Array.from(docDesktop))
	const docFallback = document.querySelectorAll(fallbackSelectors)
	if (docFallback.length > 0) return dedupeByPly(Array.from(docFallback))

	const roots = getAllRoots()
	for (const root of roots) {
		if (root === document) continue
		const desktop = root.querySelectorAll("div[data-ply]:not(.time-white):not(.time-black)")
		if (desktop.length > 0) return dedupeByPly(Array.from(desktop))
	}
	for (const root of roots) {
		if (root === document) continue
		const nodes = root.querySelectorAll(fallbackSelectors)
		if (nodes.length > 0) return dedupeByPly(Array.from(nodes))
	}
	return []
}

const countGenericMoves = (): number => {
	const selectors = [
		"l4x kwdb",
		"rm6 kwdb",
		".tview2 move",
		".moves kwdb",
		".moves .move:not(.move-number)",
		"[data-move]:not([data-move=''])",
	]
	const countInRoot = (root: Document | ShadowRoot): number => {
		for (const sel of selectors) {
			const nodes = root.querySelectorAll(sel)
			if (nodes.length > 0) {
				let count = 0
				for (const n of Array.from(nodes)) {
					if (n.closest("lines, line")) continue
					const t = (n.textContent ?? "").replace(/\s+/g, "").trim()
					if (t && !/^\d+\.+$/.test(t) && t !== "...") count++
				}
				if (count > 0) return count
			}
		}
		return 0
	}
	const docCount = countInRoot(document)
	if (docCount > 0) return docCount

	const roots = getAllRoots()
	for (const root of roots) {
		if (root === document) continue
		const c = countInRoot(root)
		if (c > 0) return c
	}
	return 0
}

export const getMoveCount = () => {
	if (isChessPointPage()) {
		const info = findActiveBoardInfo()
		if (info?.kind === "canvas_notation") {
			const cvRes = syncCanvasState(info.board, info.root, info.layers)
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
		const cvRes = syncCanvasState(info.board, info.root, info.layers)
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

	const uses = sqEl.querySelectorAll("use")
	for (const u of Array.from(uses)) {
		const href = u.getAttribute("href") ?? u.getAttribute("xlink:href") ?? ""
		const parsedUse = parsePieceToken(href)
		if (parsedUse) return parsedUse
	}

	const candidates = sqEl.querySelectorAll("[class], svg, piece, div, span, button")
	for (const el of Array.from(candidates)) {
		const cls = el.getAttribute("class") ?? ""
		const parsed = parsePieceToken(cls)
		if (parsed) return parsed
		const aria = parsePieceToken(el.getAttribute("aria-label") ?? "")
		if (aria) return aria
		const title = parsePieceToken(el.getAttribute("data-testid") ?? el.getAttribute("title") ?? "")
		if (title) return title
		const dp = parsePieceToken(el.getAttribute("data-piece") ?? el.getAttribute("data-name") ?? "")
		if (dp) return dp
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
	for (const ch of text) {
		if (UNICODE_PIECE_MAP[ch]) return UNICODE_PIECE_MAP[ch]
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

let lastCanvasSyncLayers: HTMLCanvasElement[] = []

// Fast board-info cache: eliminates 5-8 full-DOM walks per 85ms tick!
type DomGridCell = { el: Element; visRow: number; visCol: number }
type ActiveBoardInfo =
	| { kind: "chesscom"; board: HTMLElement; root: Document | ShadowRoot }
	| { kind: "chessground"; board: HTMLElement; root: Document | ShadowRoot }
	| { kind: "datasquare"; board: HTMLElement; squares: { el: Element; sq: string }[] }
	| { kind: "canvas_notation"; board: HTMLCanvasElement; root: Document | ShadowRoot; layers: HTMLCanvasElement[] }
	| { kind: "dom_grid"; board: HTMLElement; root: Document | ShadowRoot; cells: DomGridCell[] }
	| { kind: "timeline_board"; board: HTMLElement; root: Document | ShadowRoot }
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
	lastCanvasSyncMs = 0
	cpReader?.markDirty()
	if (cachedBoardInfo && !cachedBoardInfo.board.isConnected) {
		cachedBoardInfoMs = 0
		cachedRootsMs = 0
	}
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

export const isChessPointActive = (): boolean => {
	if (isChessPointPage()) return true
	const info = findActiveBoardInfo()
	return info?.kind === "canvas_notation" || info?.kind === "timeline_board"
}

export const getChessPointStatus = (): string => lastCanvasSourceLabel

export const isCanvasPixelBlocked = (): boolean => canvasTracker?.wasLastSnapshotBlank() ?? false

export const setCanvasPerspectiveHint = (color: "White" | "Black") => {
	getCanvasTracker().setPerspectiveHint(color)
	lastCanvasSyncMs = 0
	lastCanvasGpuMs = 0
}

const isFlutterCanvasEl = (el: Element, root: Document | ShadowRoot): boolean =>
	!!el.closest("flt-canvas-container, flt-scene-host, flutter-view, flt-glass-pane") ||
	(typeof ShadowRoot !== "undefined" &&
		root instanceof ShadowRoot &&
		!!root.host &&
		/^(FLT-GLASS-PANE|FLUTTER-VIEW)$/i.test(root.host.tagName))

const pickBestSquareCanvas = (
	root: Document | ShadowRoot,
): { canvas: HTMLCanvasElement; layers: HTMLCanvasElement[]; root: Document | ShadowRoot; area: number } | null => {
	const items: { el: HTMLCanvasElement; rect: DOMRect; area: number; square: boolean }[] = []
	const allowViewportCanvas = isChessPointPage()
	for (const el of Array.from(root.querySelectorAll("canvas"))) {
		if (el.closest("#cc-parent")) continue
		const r = el.getBoundingClientRect()
		if (r.width < 180 || r.height < 180) continue
		const maxDim = Math.max(r.width, r.height)
		const isSquare = Math.abs(r.width - r.height) <= maxDim * 0.25
		if (!isSquare && !allowViewportCanvas && !isFlutterCanvasEl(el, root)) continue
		items.push({ el: el as HTMLCanvasElement, rect: r, area: r.width * r.height, square: isSquare })
	}
	if (items.length === 0) return null
	const pool = items.some((it) => it.square) ? items.filter((it) => it.square) : items
	let best = pool[0]
	for (let i = 1; i < pool.length; i++) {
		if (pool[i].area > best.area) best = pool[i]
	}
	// Group stacked <canvas> layers sharing the same board bounding box (preserve paint order)
	const br = best.rect
	const layers = pool
		.filter(
			(it) =>
				Math.abs(it.rect.left - br.left) < 12 &&
				Math.abs(it.rect.top - br.top) < 12 &&
				Math.abs(it.rect.width - br.width) < 14 &&
				Math.abs(it.rect.height - br.height) < 14,
		)
		.map((it) => it.el)
	const topCanvas = layers[layers.length - 1] ?? best.el
	return { canvas: topCanvas, layers: layers.length > 0 ? layers : [best.el], root, area: best.area }
}

const findVisibleSquareCanvas = (): {
	canvas: HTMLCanvasElement
	layers: HTMLCanvasElement[]
	root: Document | ShadowRoot
} | null => {
	// Fast path: check main document first without running getAllRoots() (querySelectorAll("*"))!
	const docBest = pickBestSquareCanvas(document)
	if (docBest) return { canvas: docBest.canvas, layers: docBest.layers, root: docBest.root }
	const roots = getAllRoots()
	let best: { canvas: HTMLCanvasElement; layers: HTMLCanvasElement[]; root: Document | ShadowRoot; area: number } | null = null
	for (const root of roots) {
		if (root === document) continue
		const cand = pickBestSquareCanvas(root)
		if (cand && (!best || cand.area > best.area)) best = cand
	}
	return best ? { canvas: best.canvas, layers: best.layers, root: best.root } : null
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

const syncCanvasState = (
	canvas: HTMLCanvasElement,
	root: Document | ShadowRoot,
	layers?: HTMLCanvasElement[],
): CanvasTrackerResult | null => {
	const now = Date.now()
	const mode = getChessPointMode()
	const tracker = getCanvasTracker()
	const activeLayers = layers && layers.length > 0 ? layers : lastCanvasSyncLayers

	const isViewportCanvas = Math.abs(canvas.width - canvas.height) > Math.max(canvas.width, canvas.height) * 0.14
	const needsCropLock = isViewportCanvas && tracker.getCropNormRect().rh >= 0.99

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
			// Refresh inner grid rect once per canvas mount (or until rectangular viewport crop locks), without polling GPU every move
			if (lastCanvasSyncCanvas !== canvas || (needsCropLock && now - lastCanvasGpuMs >= 450)) {
				const snap = tracker.snapshotCanvas(canvas, activeLayers)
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
			lastCanvasSyncLayers = activeLayers
			lastCanvasSyncMs = now
			lastCanvasSyncTlSig = tl.sig
			lastCanvasSyncResult = res
			return res
		}
		lastCanvasSourceLabel = "Timeline (waiting)"
		return lastCanvasSyncResult
	}

	// Read cached Move Timeline first (O(1) signature check on unchanged frames — zero GPU work!).
	const tl = mode === "canvas" ? null : getCpReader().read(root, canvas, false)
	const hint = tl ? { fen: tl.fen, moveCount: tl.moveCount, turn: tl.turn } : null

	// Fast path in AUTO mode: when a verified Move Timeline is active, emit at 0ms when tl.sig changes
	// and NEVER stall mobile WebGL GPUs with periodic 900ms getImageData() polling once viewport crop is locked!
	if (mode === "auto" && tl) {
		const tlChanged = tl.sig !== lastCanvasSyncTlSig
		const canvasChanged = lastCanvasSyncCanvas !== canvas
		const needGpuVerify = canvasChanged || (needsCropLock && now - lastCanvasGpuMs >= 650)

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
				lastCanvasSyncLayers = activeLayers
				lastCanvasSyncMs = now
				lastCanvasSyncTlSig = tl.sig
				lastCanvasSyncResult = fastRes
				return fastRes
			}
			return lastCanvasSyncResult
		}

		// Initial mount / crop-lock check only (runs once per canvas, never repeats mid-game!)
		lastCanvasGpuMs = now
		const cvRes = tracker.syncFromCanvas(canvas, hint, activeLayers)
		if (cvRes && !(cvRes.source === "canvas_reconstruct" && tl.moveCount > 0)) {
			if (cvRes.moveCount === 0 && cvRes.source === "canvas_track" && tl.moveCount > 2) {
				getCpReader().reset()
			} else if (tl.moveCount === 0 && lastCanvasSyncResult && lastCanvasSyncResult.moveCount > 2) {
				tracker.resetGridCache()
			}
			setCanvasNormRect(cvRes.normRect)
			lastCanvasSourceLabel =
				cvRes.source === "canvas_timeline"
					? `Timeline (${cvRes.moveCount})`
					: cvRes.source === "canvas_reconstruct"
						? `Canvas scan (${cvRes.moveCount})`
						: `Canvas track (${cvRes.moveCount})`
			lastCanvasSyncCanvas = canvas
			lastCanvasSyncLayers = activeLayers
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
		lastCanvasSyncLayers = activeLayers
		lastCanvasSyncMs = now
		lastCanvasSyncTlSig = tl.sig
		lastCanvasSyncResult = fallback
		return fallback
	}

	// Pure canvas tracking (no Move Timeline found or user explicitly selected "Canvas")
	if (lastCanvasSyncCanvas === canvas && lastCanvasSyncResult && now - lastCanvasSyncMs < 45) {
		return lastCanvasSyncResult
	}

	lastCanvasGpuMs = now
	const res = tracker.syncFromCanvas(canvas, null, activeLayers)
	if (res) {
		setCanvasNormRect(res.normRect)
		lastCanvasSourceLabel =
			res.source === "canvas_reconstruct" ? `Canvas scan (${res.moveCount})` : `Canvas track (${res.moveCount})`
		lastCanvasSyncCanvas = canvas
		lastCanvasSyncLayers = activeLayers
		lastCanvasSyncMs = now
		lastCanvasSyncResult = res
		return res
	}
	return lastCanvasSyncResult
}

const isChessCanvasBoard = (canvas: HTMLCanvasElement, root: Document | ShadowRoot, layers?: HTMLCanvasElement[]): boolean => {
	if (isChessPointPage()) return true
	if (getCpReader().read(root, canvas, false) !== null) return true
	const snap = getCanvasTracker().snapshotCanvas(canvas, layers)
	if (!snap) return false
	return isCanvasCheckerboard(snap.data, snap.w, snap.h)
}

const detectCanvasPerspective = (canvas: HTMLCanvasElement, chess: Chess): "White" | "Black" | null => {
	try {
		// Use shared 192x192 offscreen snapshot instead of full-resolution Retina getImageData() (multi-MB stall on phones!)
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

/**
 * Universal 8x8 HTML grid & SVG board detector for React/Tailwind sites (e.g. ChessPoint)
 * that render 64 <div>/<button> square cells or an <svg> board without `data-square` attrs.
 */
const findVisualGridOrSvgBoard = (
	roots: (Document | ShadowRoot)[],
):
	| { kind: "dom_grid"; board: HTMLElement; root: Document | ShadowRoot; cells: DomGridCell[]; area: number }
	| { kind: "timeline_board"; board: HTMLElement; root: Document | ShadowRoot; area: number }
	| null => {
	let bestGrid: { board: HTMLElement; root: Document | ShadowRoot; cells: DomGridCell[]; area: number } | null = null
	let bestSvg: { board: HTMLElement; root: Document | ShadowRoot; area: number } | null = null

	const map64Cells = (containerRect: DOMRect, rawCells: Element[]): DomGridCell[] | null => {
		const cellW = containerRect.width / 8
		const cellH = containerRect.height / 8
		const valid: { el: Element; cx: number; cy: number }[] = []
		for (const el of rawCells) {
			if (el.id === "cc-parent" || el.tagName.toUpperCase() === "SVG") continue
			const er = el.getBoundingClientRect()
			if (er.width < cellW * 0.55 || er.width > cellW * 1.45) continue
			if (er.height < cellH * 0.55 || er.height > cellH * 1.45) continue
			valid.push({ el, cx: er.left + er.width / 2, cy: er.top + er.height / 2 })
		}
		if (valid.length !== 64) return null
		// Sort by visual row (top to bottom) then visual col (left to right)
		valid.sort((a, b) => {
			if (Math.abs(a.cy - b.cy) > cellH * 0.4) return a.cy - b.cy
			return a.cx - b.cx
		})
		const cells: DomGridCell[] = []
		for (let i = 0; i < 64; i++) {
			cells.push({ el: valid[i].el, visRow: Math.floor(i / 8), visCol: i % 8 })
		}
		return cells
	}

	for (const root of roots) {
		for (const el of Array.from(root.querySelectorAll("div, section, main, [role='grid'], [role='region']"))) {
			if (!(el instanceof HTMLElement) || el.id === "cc-parent" || el.closest("#cc-parent")) continue
			const childCount = el.children.length
			if (childCount < 8 || childCount > 72) continue
			const r = el.getBoundingClientRect()
			if (r.width < 180 || r.height < 180) continue
			const maxDim = Math.max(r.width, r.height)
			if (Math.abs(r.width - r.height) > maxDim * 0.24) continue

			let cells: DomGridCell[] | null = null
			if (childCount >= 64) {
				cells = map64Cells(r, Array.from(el.children))
			} else if (childCount <= 12) {
				const rowCandidates = Array.from(el.children).filter((rowEl) => {
					const rr = rowEl.getBoundingClientRect()
					return rr.width >= r.width * 0.7 && rr.height >= r.height / 14 && rowEl.children.length >= 8
				})
				if (rowCandidates.length === 8) {
					const flatCells: Element[] = []
					for (const rc of rowCandidates) flatCells.push(...Array.from(rc.children))
					cells = map64Cells(r, flatCells)
				}
			}

			if (cells) {
				const area = r.width * r.height
				// Prefer tightest innermost 8x8 square grid if same size, else largest valid board
				if (!bestGrid || area > bestGrid.area * 1.05) {
					bestGrid = { board: el, root, cells, area }
				}
			}
		}

		if (!bestGrid) {
			for (const svg of Array.from(root.querySelectorAll("svg"))) {
				if (svg.closest("#cc-parent")) continue
				const r = svg.getBoundingClientRect()
				if (r.width < 180 || r.height < 180) continue
				const maxDim = Math.max(r.width, r.height)
				if (Math.abs(r.width - r.height) > maxDim * 0.22) continue
				const rectCount = svg.querySelectorAll("rect").length
				if (rectCount < 64) continue
				const area = r.width * r.height
				if (!bestSvg || area > bestSvg.area) {
					bestSvg = { board: svg as unknown as HTMLElement, root, area }
				}
			}
		}
	}

	if (bestGrid) return { kind: "dom_grid", ...bestGrid }
	if (bestSvg) return { kind: "timeline_board", ...bestSvg }
	return null
}

/**
 * Last-resort square board box detector for ChessPoint pages where the board uses
 * nested/obfuscated components but a readable square box sits above Move Timeline / Resign.
 */
const findChessPointFallbackBoard = (
	roots: (Document | ShadowRoot)[],
): { board: HTMLElement; root: Document | ShadowRoot } | null => {
	let best: { board: HTMLElement; root: Document | ShadowRoot; area: number; score: number } | null = null
	for (const root of roots) {
		for (const el of Array.from(root.querySelectorAll("div, section, canvas, svg"))) {
			if (!(el instanceof HTMLElement) || el.id === "cc-parent" || el.closest("#cc-parent")) continue
			if (el.tagName === "BODY" || el.tagName === "HTML") continue
			const r = el.getBoundingClientRect()
			if (r.width < 200 || r.height < 200 || r.width > window.innerWidth * 1.02) continue
			const maxDim = Math.max(r.width, r.height)
			if (Math.abs(r.width - r.height) > maxDim * 0.16) continue
			// Exclude outer page containers that also wrap the Move Timeline or Resign cards
			const txt = (el.textContent ?? "").slice(0, 600)
			if (/move\s*(?:timeline|history)/i.test(txt) || /\bresign\b/i.test(txt)) continue
			const richChildren = el.querySelectorAll("svg, img, canvas, div").length
			if (richChildren < 8) continue
			const area = r.width * r.height
			const score = Math.min(richChildren, 128) * 100 - area * 0.001
			if (!best || score > best.score) {
				best = { board: el, root, area, score }
			}
		}
	}
	return best ? { board: best.board, root: best.root } : null
}

const chessComBoardHasDomPieces = (el: Element): boolean =>
	el.querySelectorAll(".piece, [data-piece]").length > 0 ||
	(el.shadowRoot ? el.shadowRoot.querySelectorAll(".piece, [data-piece]").length > 0 : false)

const pickChessComBoard = (boards: Element[]): { board: HTMLElement; hasPieces: boolean } | null => {
	const withPieces = pickLargestVisible(boards.filter(chessComBoardHasDomPieces))
	if (withPieces) return { board: withPieces, hasPieces: true }
	const visible = pickLargestVisible(boards)
	if (visible) return { board: visible, hasPieces: false }
	return null
}

const findActiveBoardInfo = (): ActiveBoardInfo => {
	const now = Date.now()
	if (cachedBoardInfo && cachedBoardInfo.board.isConnected) {
		const cacheTtl = cachedBoardInfo.kind === "canvas_notation" && isChessPointPage() ? 1200 : isChessPointPage() ? 1200 : 320
		if (now - cachedBoardInfoMs < cacheTtl) {
			return cachedBoardInfo
		}
	}

	// Fast path on ChessPoint when a <canvas> board sits in document OR Flutter flt-glass-pane shadowRoot (avoids querySelectorAll('*'))
	const isCp = isChessPointPage()
	if (isCp) {
		const flutterHost = document.querySelector("flt-glass-pane, flutter-view")?.shadowRoot ?? null
		const cv = pickBestSquareCanvas(document) ?? (flutterHost ? pickBestSquareCanvas(flutterHost) : null)
		if (cv) {
			cachedBoardInfo = { kind: "canvas_notation", board: cv.canvas, root: cv.root, layers: cv.layers }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
	} else {
		// Fast path for Chess.com & Lichess directly in document (zero querySelectorAll('*') overhead!)
		const docBoards = Array.from(document.querySelectorAll("wc-chess-board, chess-board"))
		const picked = pickChessComBoard(docBoards)
		if (picked) {
			if (!picked.hasPieces) {
				const subCv =
					pickBestSquareCanvas(picked.board as unknown as Document) ??
					(picked.board.shadowRoot ? pickBestSquareCanvas(picked.board.shadowRoot) : null)
				if (subCv) {
					cachedBoardInfo = { kind: "canvas_notation", board: subCv.canvas, root: subCv.root, layers: subCv.layers }
					cachedBoardInfoMs = now
					return cachedBoardInfo
				}
			}
			cachedBoardInfo = { kind: "chesscom", board: picked.board, root: document }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
		const docCg = pickLargestVisible(Array.from(document.querySelectorAll("cg-board")))
		if (docCg) {
			cachedBoardInfo = { kind: "chessground", board: docCg, root: document }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
	}

	const roots = getAllRoots()

	// 1. Chess.com (supports DOM pieces, Shadow DOM pieces, and 3D/Canvas board themes)
	for (const root of roots) {
		const boards = Array.from(root.querySelectorAll("wc-chess-board, chess-board"))
		const picked = pickChessComBoard(boards)
		if (picked) {
			if (!picked.hasPieces) {
				const subCv =
					pickBestSquareCanvas(picked.board as unknown as Document) ??
					(picked.board.shadowRoot ? pickBestSquareCanvas(picked.board.shadowRoot) : null)
				if (subCv) {
					cachedBoardInfo = { kind: "canvas_notation", board: subCv.canvas, root: subCv.root, layers: subCv.layers }
					cachedBoardInfoMs = now
					return cachedBoardInfo
				}
			}
			cachedBoardInfo = { kind: "chesscom", board: picked.board, root }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
	}
	if (!isCp) {
		// Fallback if board is briefly zero-sized while mounting
		for (const root of roots) {
			const fallback = root.querySelector("wc-chess-board, chess-board") as HTMLElement | null
			if (fallback) {
				cachedBoardInfo = { kind: "chesscom", board: fallback, root }
				cachedBoardInfoMs = now
				return cachedBoardInfo
			}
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

	// 3. Dedicated ChessPoint / nested <canvas> across shadow DOM & iframes
	if (isCp) {
		const cv = findVisibleSquareCanvas()
		if (cv) {
			cachedBoardInfo = { kind: "canvas_notation", board: cv.canvas, root: cv.root, layers: cv.layers }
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

	// 5. 8x8 HTML <div>/<button> grid or <svg> board (common on modern React / Tailwind chess UIs incl. ChessPoint)
	const visual = findVisualGridOrSvgBoard(roots)
	if (visual) {
		if (visual.kind === "dom_grid") {
			cachedBoardInfo = { kind: "dom_grid", board: visual.board, root: visual.root, cells: visual.cells }
		} else {
			cachedBoardInfo = { kind: "timeline_board", board: visual.board, root: visual.root }
		}
		cachedBoardInfoMs = now
		return cachedBoardInfo
	}

	// 6. Generic Canvas chessboard (with or without visible Move Timeline)
	const cv = findVisibleSquareCanvas()
	if (cv && isChessCanvasBoard(cv.canvas, cv.root, cv.layers)) {
		cachedBoardInfo = { kind: "canvas_notation", board: cv.canvas, root: cv.root, layers: cv.layers }
		cachedBoardInfoMs = now
		return cachedBoardInfo
	}

	// 7. ChessPoint Move Timeline + visual square container fallback (never fails to attach arrows on ChessPoint!)
	if (isCp) {
		const cpBox = findChessPointFallbackBoard(roots)
		if (cpBox) {
			cachedBoardInfo = { kind: "timeline_board", board: cpBox.board, root: cpBox.root }
			cachedBoardInfoMs = now
			return cachedBoardInfo
		}
	}

	cachedBoardInfo = null
	cachedBoardInfoMs = now
	return null
}

export const getActiveBoardElement = (): HTMLElement | null => findActiveBoardInfo()?.board ?? null

export const hasCanvasBoard = (): boolean => !!findVisibleSquareCanvas()

export const hasDomChessBoard = (): boolean =>
	!!document.querySelector("wc-chess-board, chess-board, cg-board")

const isRedPremoveElement = (el: Element): boolean => {
	if (el.classList.contains("premove") || el.classList.contains("current-premove") || el.classList.contains("premove-dest")) {
		return true
	}
	const dt = el.getAttribute("data-test-element") ?? ""
	if (/premove/i.test(dt)) return true
	const inlineBg = (el as HTMLElement).style?.backgroundColor ?? ""
	const styleAttr = el.getAttribute("style") ?? ""
	if (/#(?:f42a32|e02828|d92626|eb6150)/i.test(styleAttr)) return true
	const bgStr = inlineBg || (() => {
		try {
			return getComputedStyle(el).backgroundColor
		} catch {
			return ""
		}
	})()
	const m = bgStr.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
	if (m) {
		const r = parseInt(m[1], 10)
		const g = parseInt(m[2], 10)
		const b = parseInt(m[3], 10)
		// Chess.com premove squares are red/coral (including semi-transparent blends over dark/blue/green boards)
		if (r >= 150 && r - g >= 35 && r - b >= 28) return true
	}
	return false
}

const getPremoveNumericSquares = (): Set<string> => {
	const sqs = new Set<string>()
	const info = findActiveBoardInfo()
	if (!info) return sqs
	if (info.kind === "chessground") {
		for (const el of Array.from(info.board.querySelectorAll("square.current-premove, square.premove-dest"))) {
			const sq = getCgSquareFromEl(el, info.board)
			if (sq) sqs.add(sq)
		}
		return sqs
	}
	if (info.kind === "chesscom") {
		const collectFrom = (scope: Document | ShadowRoot | Element) => {
			for (const el of Array.from(scope.querySelectorAll(".premove, [data-test-element*='premove'], .highlight"))) {
				if (!isRedPremoveElement(el)) continue
				let foundSq = false
				for (const cls of Array.from(el.classList)) {
					if (cls.startsWith("square-") && cls.length === 9) {
						sqs.add(cls.slice(7))
						foundSq = true
					}
				}
				if (!foundSq) {
					const rawSq = el.getAttribute("data-square") ?? el.getAttribute("data-coord")
					const parsed = rawSq ? sqNameToNumeric(rawSq) : null
					if (parsed) sqs.add(parsed)
					else sqs.add("__pm__")
				}
			}
		}
		collectFrom(info.board)
		if (info.board.shadowRoot) collectFrom(info.board.shadowRoot)
	}
	return sqs
}

export const hasActivePremove = (): boolean => getPremoveNumericSquares().size > 0

export const isBoardDragging = (): boolean => {
	const info = findActiveBoardInfo()
	if (!info) return false
	if (info.kind === "chesscom") {
		return (
			!!info.board.querySelector(".piece.dragging, .dragging") ||
			!!info.board.shadowRoot?.querySelector(".piece.dragging, .dragging")
		)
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
		const cvRes = syncCanvasState(info.board, info.root, info.layers)
		if (cvRes) return cvRes.perspective
		const st = getCanvasNotationState(info.root, info.board)
		if (st?.perspective) return st.perspective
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

	if (info.kind === "timeline_board") {
		const domP = getCpReader().getCachedPerspective(info.root, info.board)
		if (domP) return domP
		const tl = getCpReader().read(info.root, info.board, false)
		return tl?.perspective ?? null
	}

	if (info.kind === "dom_grid") {
		const domP = getCpReader().getCachedPerspective(info.root, info.board)
		if (domP) return domP
		let wRowSum = 0
		let wCnt = 0
		let bRowSum = 0
		let bCnt = 0
		for (const cell of info.cells) {
			const pc = extractPieceFromSquareEl(cell.el)
			if (!pc) continue
			if (pc[0] === "w") {
				wRowSum += cell.visRow
				wCnt++
			} else {
				bRowSum += cell.visRow
				bCnt++
			}
		}
		if (wCnt >= 2 && bCnt >= 2) {
			const diff = wRowSum / wCnt - bRowSum / bCnt
			if (diff >= 1.0) return "White"
			if (diff <= -1.0) return "Black"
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
	const scan = (target: Document | ShadowRoot | Element) => {
		const nodes = target.querySelectorAll(".piece")
		for (const el of Array.from(nodes)) {
			if (el.classList.contains("dragging")) continue
			let sq: string | null = null
			let pc: string | null = null
			for (const cls of Array.from(el.classList)) {
				if (cls.startsWith("square-") && cls.length === 9) {
					sq = cls.slice(7)
				} else if (cls.length === 2 && (cls[0] === "w" || cls[0] === "b")) {
					pc = cls
				}
			}
			if (!pc) pc = extractPieceFromSquareEl(el)
			if (!sq) {
				const rawSq = el.getAttribute("data-square") ?? el.getAttribute("data-coord")
				if (rawSq) sq = sqNameToNumeric(rawSq)
			}
			if (sq && pc) map[sq] = pc
		}
		if (Object.keys(map).length === 0) {
			const dataNodes = target.querySelectorAll("[data-piece]")
			for (const el of Array.from(dataNodes)) {
				const pc = parsePieceToken(el.getAttribute("data-piece") ?? "")
				const rawSq = el.getAttribute("data-square") ?? el.closest("[data-square]")?.getAttribute("data-square")
				const sq = rawSq ? sqNameToNumeric(rawSq) : null
				if (sq && pc) map[sq] = pc
			}
		}
	}
	scan(scope)
	if (Object.keys(map).length === 0 && typeof Element !== "undefined" && scope instanceof Element && scope.shadowRoot) {
		scan(scope.shadowRoot)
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

const getDomGridPieceMap = (
	board: HTMLElement,
	root: Document | ShadowRoot,
	cells: DomGridCell[],
): Record<string, string> => {
	const tokens: { visRow: number; visCol: number; pc: string }[] = []
	let wRowSum = 0
	let wCnt = 0
	let bRowSum = 0
	let bCnt = 0
	for (const cell of cells) {
		const pc = extractPieceFromSquareEl(cell.el)
		if (!pc) continue
		tokens.push({ visRow: cell.visRow, visCol: cell.visCol, pc })
		if (pc[0] === "w") {
			wRowSum += cell.visRow
			wCnt++
		} else {
			bRowSum += cell.visRow
			bCnt++
		}
	}
	if (tokens.length < 2) return {}
	let persp = getCpReader().getCachedPerspective(root, board)
	if (!persp && wCnt >= 2 && bCnt >= 2) {
		const diff = wRowSum / wCnt - bRowSum / bCnt
		if (diff >= 1.0) persp = "White"
		else if (diff <= -1.0) persp = "Black"
	}
	const uiPersp =
		typeof document !== "undefined" && document.getElementById("cc-current-color")?.innerText === "Black"
			? "Black"
			: "White"
	const whiteBottom = (persp ?? uiPersp) === "White"
	const map: Record<string, string> = {}
	for (const t of tokens) {
		const file = whiteBottom ? t.visCol + 1 : 8 - t.visCol
		const rank = whiteBottom ? 8 - t.visRow : t.visRow + 1
		map[`${file}${rank}`] = t.pc
	}
	return map
}

const getPieceMap = (): Record<string, string> => {
	const info = findActiveBoardInfo()
	if (info?.kind === "canvas_notation" || info?.kind === "timeline_board") return {}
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
	if (info?.kind === "dom_grid") {
		return getDomGridPieceMap(info.board, info.root, info.cells)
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
		const checkHighlightsIn = (target: Document | ShadowRoot | Element) => {
			const highlights = target.querySelectorAll(".highlight")
			for (const el of Array.from(highlights)) {
				if (isRedPremoveElement(el)) continue
				for (const cls of Array.from(el.classList)) {
					if (cls.startsWith("square-") && cls.length === 9) {
						const sq = cls.slice(7)
						const pc = pieceMap[sq]
						if (pc && (pc[0] === "w" || pc[0] === "b")) seenColors.add(pc[0])
					}
				}
			}
		}
		checkHighlightsIn(scope)
		if (seenColors.size === 0 && typeof Element !== "undefined" && scope instanceof Element && scope.shadowRoot) {
			checkHighlightsIn(scope.shadowRoot)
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
		const cvRes = syncCanvasState(info.board, info.root, info.layers)
		if (cvRes) return cvRes.sig
		const st = getCanvasNotationState(info.root, info.board)
		return st ? `canvas|${st.moveCount}|${st.fen}` : ""
	}
	if (info?.kind === "timeline_board") {
		const tl = getCpReader().read(info.root, info.board, false)
		if (tl) {
			lastCanvasSourceLabel = `Timeline (${tl.moveCount})`
			return `cp|${tl.moveCount}|${tl.fen}`
		}
		lastCanvasSourceLabel = "Timeline (waiting)"
		return ""
	}
	const pieceMap = getPieceMap()
	const keys = Object.keys(pieceMap).sort()
	if (keys.length === 0) {
		if (isChessPointPage()) {
			const tl = getCpReader().read(info && "root" in info ? info.root : document, info?.board ?? null, false)
			if (tl) {
				lastCanvasSourceLabel = `Timeline (${tl.moveCount})`
				return `cp|${tl.moveCount}|${tl.fen}`
			}
			lastCanvasSourceLabel = "Timeline (waiting)"
		}
		return ""
	}
	const placement = keys.map((k) => `${k}:${pieceMap[k]}`).join(",")
	const mc = getMoveCount()
	const turn = inferTurnFromHighlights(pieceMap) ?? (mc % 2 === 0 ? "w" : "b")
	const pm = hasActivePremove() ? "P" : ""
	return `${turn}|${mc}|${pm}|${placement}`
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
		const piece = (figEl?.getAttribute("data-figurine") ?? moveDiv.children[0]?.getAttribute("data-figurine") ?? "").trim()
		const mvRaw = (moveDiv.textContent ?? "")
			.replace(/\d+:\d+(?:\.\d+)?/g, "")
			.replace(/\s+/g, "")
			.replace(/[!?‼⁇⁈⁉]+/g, "")
			.trim()
		if (!mvRaw || /^\d+\.+$/.test(mvRaw)) continue
		let mv = normalizeSanToken(mvRaw)
		if (piece) {
			if (mv.includes("=")) {
				mv = mv.replace(/=(?=[+#]?$)/, `=${piece}`)
			} else if (!mv.startsWith(piece)) {
				mv = piece + mv
			}
		}
		moves.push(mv)
	}
	return moves.join(" ")
}

const getLichessMoves = (): string => {
	const nodes = document.querySelectorAll("l4x kwdb, rm6 kwdb, .tview2 move")
	if (nodes.length === 0) return ""
	const moves: string[] = []
	for (const n of Array.from(nodes)) {
		if (n.closest("lines, line")) continue
		const mvRaw = (n.textContent ?? "")
			.replace(/\s+/g, "")
			.replace(/[!?‼⁇]+/g, "")
			.trim()
		if (!mvRaw || /^\d+\.+$/.test(mvRaw) || mvRaw === "..." || /^\d+:\d+/.test(mvRaw)) continue
		moves.push(normalizeSanToken(mvRaw))
	}
	return moves.join(" ")
}

const countChessPieceMapDiff = (chess: Chess, pieceMap: Record<string, string>, ignoreNumSqs?: Set<string>): number => {
	const board = chess.board()
	let diff = 0
	for (let r = 0; r < 8; r++) {
		const rank = 8 - r
		for (let c = 0; c < 8; c++) {
			const numSq = `${c + 1}${rank}`
			if (ignoreNumSqs?.has(numSq)) continue
			const sq = board[r][c]
			const expected = sq ? `${sq.color}${sq.type}` : undefined
			const actual = pieceMap[numSq]
			if (expected !== actual) diff++
		}
	}
	return diff
}

const bridgeChessToPieceMap = (baseChess: Chess, pieceMap: Record<string, string>, ignoreNumSqs?: Set<string>): Chess | null => {
	const startFen = baseChess.fen()
	const changedSqs = new Set<string>()
	const board = baseChess.board()
	for (let r = 0; r < 8; r++) {
		const rank = 8 - r
		const fileChars = "abcdefgh"
		for (let c = 0; c < 8; c++) {
			const numSq = `${c + 1}${rank}`
			if (ignoreNumSqs?.has(numSq)) continue
			const sq = board[r][c]
			const expected = sq ? `${sq.color}${sq.type}` : undefined
			const actual = pieceMap[numSq]
			if (expected !== actual) changedSqs.add(`${fileChars[c]}${rank}`)
		}
	}
	if (changedSqs.size === 0) return baseChess
	if (changedSqs.size > 10) return null

	const clone1 = new Chess(startFen)
	const moves1 = clone1.moves({ verbose: true })
	// Fast 1-ply match (covers DOM running 1 move ahead of PGN, e.g. rapid move or capture)
	for (const m of moves1) {
		if (!changedSqs.has(m.from) && !changedSqs.has(m.to)) continue
		clone1.move(m)
		if (countChessPieceMapDiff(clone1, pieceMap, ignoreNumSqs) === 0) {
			return clone1
		}
		clone1.undo()
	}

	// Fast 2-ply match (covers opponent move + user premove executing before move list updates)
	for (const m1 of moves1) {
		if (!changedSqs.has(m1.from) && !changedSqs.has(m1.to)) continue
		if (m1.promotion && m1.promotion !== "q") continue
		clone1.move(m1)
		const moves2 = clone1.moves({ verbose: true })
		for (const m2 of moves2) {
			if (!changedSqs.has(m2.from) && !changedSqs.has(m2.to)) continue
			if (m2.promotion && m2.promotion !== "q") continue
			clone1.move(m2)
			if (countChessPieceMapDiff(clone1, pieceMap, ignoreNumSqs) === 0) {
				return clone1
			}
			clone1.undo()
		}
		clone1.undo()
	}

	return null
}

export const getChess = (forcedGamemode: string | null = null) => {
	const modeEl = document.getElementById("cc-current-gamemode") as HTMLSpanElement | null
	const gamemode = (forcedGamemode ?? modeEl?.innerText ?? "Standard") === "Standard"

	const activeInfo = findActiveBoardInfo()
	if (activeInfo?.kind === "canvas_notation") {
		if (gamemode && !isChessPointPage()) {
			const pgnMoves = getMoves() || getLichessMoves()
			if (pgnMoves.length > 0) {
				const pgnChess = new Chess()
				try {
					pgnChess.loadPgn(pgnMoves)
					return pgnChess
				} catch {
					// Fall through to canvas pixel tracker
				}
			}
		}
		const cvRes = syncCanvasState(activeInfo.board, activeInfo.root, activeInfo.layers)
		if (cvRes) return cvRes.chess
		const st = getCanvasNotationState(activeInfo.root, activeInfo.board)
		if (st?.chess) return st.chess
	}
	// Dedicated ChessPoint full-page reader: works cleanly across canvas, 8x8 HTML grid, SVG, or timeline_board!
	if (isChessPointPage() || activeInfo?.kind === "timeline_board") {
		const tl = getCpReader().read(
			activeInfo && "root" in activeInfo ? activeInfo.root : document,
			activeInfo?.board ?? null,
			false,
		)
		if (tl?.chess) {
			lastCanvasSourceLabel = `Timeline (${tl.moveCount})`
			return tl.chess
		}
	}

	const pieceMap = getPieceMap()
	const hasBoard = Object.keys(pieceMap).length > 0
	const premoveSqs = getPremoveNumericSquares()
	const premoveQueued = premoveSqs.size > 0

	let pgnFallback: Chess | null = null
	if (gamemode) {
		const moves = activeInfo?.kind === "chessground" ? getLichessMoves() || getMoves() : getMoves()
		if (moves.length > 0) {
			const chess = new Chess()
			try {
				chess.loadPgn(moves)
				pgnFallback = chess
				if (!hasBoard) {
					return chess
				}
				const domDiff = countChessPieceMapDiff(chess, pieceMap)
				if (domDiff === 0) {
					return chess
				}
				// PGN is slightly behind live DOM pieces (common during premoves & bullet recaptures): bridge 1..2 legal plies cleanly!
				const bridged = bridgeChessToPieceMap(chess, pieceMap)
				if (bridged) {
					return bridged
				}
				// If a premove visually displaced piece(s) on premove squares, bridge/match ignoring those premove squares!
				if (premoveQueued) {
					if (countChessPieceMapDiff(chess, pieceMap, premoveSqs) === 0) {
						return chess
					}
					const bridgedPm = bridgeChessToPieceMap(chess, pieceMap, premoveSqs)
					if (bridgedPm) {
						return bridgedPm
					}
					if (domDiff <= 6) {
						return chess
					}
				}
				// Sanity-check move-list turn against live board highlight turn before falling back to DOM FEN.
				const liveTurn = inferTurnFromHighlights(pieceMap)
				if (!liveTurn || (chess.turn() === liveTurn && domDiff <= 1)) {
					return chess
				}
			} catch {
				// Fall through to live DOM FEN extraction below.
			}
		}
	}

	if (!hasBoard) {
		if (pgnFallback) return pgnFallback
		throw new Error("No game found")
	}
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
		if (pgnFallback) return pgnFallback
		throw new Error("No game found")
	}
}

const win = window as unknown as {
	__ccInitialized?: boolean
	__ccOnRouteChange?: () => void
}
win.__ccOnRouteChange = () => {
	cachedBoardInfo = null
	cachedBoardInfoMs = 0
	cachedRootsMs = 0
	lastCanvasSyncMs = 0
	lastCanvasGpuMs = 0
	lastCanvasSyncTlSig = ""
	lastCanvasSyncCanvas = null
	lastCanvasSyncLayers = []
	lastCanvasSyncResult = null
	lastCanvasSourceLabel = "Idle"
	resetArrowsState()
	canvasTracker?.resetSession()
	cpReader?.reset()
}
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
