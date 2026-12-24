import { Chess } from "chess.js"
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
	const chessComMoves = queryMoveNodes().length
	if (chessComMoves > 0) return chessComMoves
	return countGenericMoves()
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

const findActiveBoardInfo = ():
	| { kind: "chesscom"; board: HTMLElement; root: Document | ShadowRoot }
	| { kind: "chessground"; board: HTMLElement; root: Document | ShadowRoot }
	| { kind: "datasquare"; board: HTMLElement; squares: { el: Element; sq: string }[] }
	| null => {
	const roots = getAllRoots()

	// 1. Chess.com (highest priority — exact 1:1 behavior preserved!)
	for (const root of roots) {
		const boards = Array.from(root.querySelectorAll("wc-chess-board, chess-board"))
		const best = pickLargestVisible(boards)
		if (best) return { kind: "chesscom", board: best, root }
	}
	// Fallback if board is briefly zero-sized while mounting
	for (const root of roots) {
		const fallback = root.querySelector("wc-chess-board, chess-board") as HTMLElement | null
		if (fallback) return { kind: "chesscom", board: fallback, root }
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
		return { kind: "chessground", board: cgCandidates[0].board, root: cgCandidates[0].root }
	}

	// 3. react-chessboard / chessboard.js / chessboard-element / generic [data-square] boards
	const ds = findSquareNodesBoard()
	if (ds) return { kind: "datasquare", board: ds.board, squares: ds.squares }

	return null
}

export const getActiveBoardElement = (): HTMLElement | null => findActiveBoardInfo()?.board ?? null

export const hasCanvasBoard = (): boolean => {
	for (const root of getAllRoots()) {
		for (const el of Array.from(root.querySelectorAll("canvas"))) {
			const r = el.getBoundingClientRect()
			if (r.width >= 200 && r.height >= 200) {
				return true
			}
		}
	}
	return false
}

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
