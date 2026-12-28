import { Chess, type Color } from "chess.js"
import type { CanvasNormRect } from "./canvasVision.js"

export type ChessPointReadMode = "auto" | "timeline" | "canvas"

export interface ChessPointSnapshot {
	chess: Chess
	fen: string
	moveCount: number
	turn: Color
	perspective: "White" | "Black" | null
	source: "cp_timeline" | "cp_timeline_cached" | "cp_start"
	sig: string
	normRect?: CanvasNormRect
	rawMoves: string[]
}

interface ParsedMovePair {
	num: number
	sans: string[]
	startsBlack?: boolean
}

interface Checkpoint {
	num: number
	isBlack: boolean
	fen: string
	san: string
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

const SAN_TOKEN_RE = /^([KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|O-O(?:-O)?)[+#]?$/
const MODE_STORAGE_KEY = "cc-chesspoint-mode"

export const getChessPointMode = (): ChessPointReadMode => {
	try {
		const raw = localStorage.getItem(MODE_STORAGE_KEY)
		if (raw === "timeline" || raw === "canvas" || raw === "auto") return raw
	} catch {
		// ignore
	}
	return "auto"
}

export const setChessPointMode = (mode: ChessPointReadMode) => {
	try {
		localStorage.setItem(MODE_STORAGE_KEY, mode)
	} catch {
		// ignore
	}
}

export const isChessPointPage = (): boolean => {
	try {
		const win = window as unknown as { __ccSiteMode?: string }
		if (win.__ccSiteMode === "chesspoint") return true
		const host = (window.location.hostname || "").toLowerCase()
		return host.includes("chesspoint")
	} catch {
		return false
	}
}

const normalizeSanToken = (raw: string): string => {
	let s = raw
		.trim()
		.replace(/[\u00D7\u2715\u2716]/g, "x")
		.replace(/[\u2212\u2013\u2014]/g, "-")
		.replace(/^[([{•·|,;:\-]+/, "")
		.replace(/[)\]}.•·|,;:\-!?‼⁇]+$/g, "")
	if (!s) return ""
	for (const [uni, ch] of Object.entries(FIGURINE_ASCII)) {
		if (s.includes(uni)) s = s.replaceAll(uni, ch)
	}
	if (/^[0o]-[0o]-[0o]([+#])?$/i.test(s)) {
		return s.replace(/^[0o]-[0o]-[0o]/i, "O-O-O")
	}
	if (/^[0o]-[0o]([+#])?$/i.test(s)) {
		return s.replace(/^[0o]-[0o]/i, "O-O")
	}
	return s
}

const isIgnorableNoiseToken = (raw: string): boolean => {
	const t = raw.trim()
	if (!t) return true
	// Clocks like 0:12, 10:00, 1:23.4, 5s, 2m, 45ms
	if (/^\d{1,2}:\d{2}(?:\.\d+)?$/.test(t)) return true
	if (/^\d+(?:\.\d+)?(?:ms|s|m|h|sec|min)$/i.test(t)) return true
	// Evaluations like +0.35, -1.2, 0.00, #3, M-2, +M4
	if (/^[+-]?\d+\.\d+$/.test(t)) return true
	if (/^[+-]?[M#]-?\d+$/i.test(t)) return true
	// Common UI words/separators inside timeline cards
	if (/^(move|moves|timeline|history|notation|pgn|white|black|turn|ply|now|latest|start|end|resign|draw|offer|flip|copy|share|undo|next|prev|back|forward|replay|analysis|review|you|opponent|bot|engine|best|book|great|good|inaccuracy|mistake|blunder|brilliant|excellent|miss|\.\.\.|…|•|·|–|—|\||\/|→|▸|▶|◀|◄)$/i.test(t)) {
		return true
	}
	// Pure result tokens
	if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t)) return true
	return false
}

const collectSpacedMoveText = (container: Element, stopAtActive = false): string => {
	const chunks: string[] = []
	let stopped = false

	const walk = (node: Node) => {
		if (stopped) return
		if (node instanceof Element) {
			if (node.id === "cc-parent" || node.tagName === "SVG" || node.tagName === "STYLE" || node.tagName === "SCRIPT") {
				return
			}
			const cls = typeof node.className === "string" ? node.className : ""
			const ariaCurrent = node.getAttribute("aria-current")
			const isExplicitCurrent =
				ariaCurrent === "true" ||
				ariaCurrent === "step" ||
				node.getAttribute("data-active") === "true" ||
				node.getAttribute("data-selected") === "true" ||
				node.getAttribute("data-current") === "true"

			const children = node.childNodes
			if (children.length === 0) {
				const t = (node.textContent ?? "").replace(/\s+/g, " ").trim()
				if (t) chunks.push(t)
				if (stopAtActive && isExplicitCurrent && SAN_TOKEN_RE.test(normalizeSanToken(t))) {
					stopped = true
				}
				return
			}

			for (let i = 0; i < children.length; i++) {
				walk(children[i])
				if (stopped) return
			}

			if (stopAtActive && isExplicitCurrent && chunks.length > 0 && /active|current/i.test(cls)) {
				stopped = true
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
	// Separate glued move pills like "bxc67.", "e8=Q+9.", "O-O9.", "e41...e5"
	return joined
		.replace(/([a-h][1-8][+#]?|(?:O-O(?:-O)?|0-0(?:-0)?|=[QRBN])[+#]?)(\d+\.)/gi, "$1 $2")
		.replace(/(\d+\.{1,3})(?=[KQRBNO0a-h♔♕♖♗♘♙♚♛♜♝♞♟])/gi, "$1 ")
}

const expandGluedTokens = (rawText: string): string[] => {
	const cleaned = rawText
		.replace(/[\u00A0\u200B-\u200D\uFEFF]/g, " ")
		.replace(/\b(1-0|0-1|1\/2-1\/2|\*)\b/g, " ")
		.replace(/(\d+)\.(?=[KQRBNO0a-h♔♕♖♗♘♙♚♛♜♝♞♟])/gi, "$1. ")
	const rawTokens = cleaned.split(/\s+/).filter(Boolean)
	const tokens: string[] = []
	for (const tok of rawTokens) {
		const norm = normalizeSanToken(tok)
		if (/^\d+\.{1,3}$/.test(tok) || SAN_TOKEN_RE.test(norm)) {
			tokens.push(tok)
			continue
		}
		if (isIgnorableNoiseToken(tok)) {
			tokens.push(tok)
			continue
		}
		const expanded = tok
			.replace(/((?:O-O(?:-O)?|0-0(?:-0)?|=[QRBN])[+#]?|[+#])(?=[KQRBNO0a-h♔♕♖♗♘♙♚♛♜♝♞♟])/gi, "$1 ")
			.replace(/([a-h][1-8])(?=(?:O-O|0-0|[KQRBN♔♕♖♗♘♙♚♛♜♝♞♟]|[a-h](?:x|[1-8])))/g, "$1 ")
			.replace(/([a-h][1-8])(\d+\.)/g, "$1 $2")
			.split(/\s+/)
			.filter(Boolean)
		tokens.push(...expanded)
	}
	return tokens
}

/**
 * Extracts the longest valid sequential numbered move run (e.g. 1. e4 e5 2. Nf3 Nc6 ...),
 * ignoring clocks, eval badges, annotation marks, and UI labels inside move cards.
 */
const extractSequentialPairs = (rawText: string): ParsedMovePair[] => {
	const tokens = expandGluedTokens(rawText)
	let bestRun: ParsedMovePair[] = []
	let bestMoves = 0
	let curRun: ParsedMovePair[] = []
	let curPair: ParsedMovePair | null = null

	const scoreRun = (run: ParsedMovePair[]) => {
		let total = 0
		for (const p of run) total += p.sans.length
		return total
	}

	const commitCurRun = () => {
		if (curPair && curPair.sans.length > 0) {
			curRun.push(curPair)
			curPair = null
		}
		const cnt = scoreRun(curRun)
		if (cnt > bestMoves || (cnt === bestMoves && curRun.length > bestRun.length)) {
			bestRun = curRun
			bestMoves = cnt
		}
		curRun = []
	}

	let straySinceMove = 0
	for (const rawTok of tokens) {
		const numMatch = rawTok.match(/^(\d+)(\.{1,3})$/)
		if (numMatch) {
			const n = parseInt(numMatch[1], 10)
			if (n >= 1 && n <= 400) {
				straySinceMove = 0
				// Handle "1. e4 1... e5" cleanly inside the same pair
				if (numMatch[2].length >= 2 && curPair && curPair.num === n && curPair.sans.length === 1) {
					continue
				}
				// Handle repeated move number header if still empty
				if (curPair && curPair.num === n && curPair.sans.length === 0) {
					continue
				}
				if (curPair && curPair.sans.length > 0) {
					curRun.push(curPair)
					curPair = null
				}
				if (curRun.length > 0 && n !== curRun[curRun.length - 1].num + 1) {
					commitCurRun()
				}
				curPair = { num: n, sans: [], startsBlack: numMatch[2].length >= 2 }
				continue
			}
		}

		if (!curPair) continue
		const san = normalizeSanToken(rawTok)
		if (SAN_TOKEN_RE.test(san) && curPair.sans.length < 2) {
			curPair.sans.push(san)
			straySinceMove = 0
			continue
		}

		if (isIgnorableNoiseToken(rawTok)) {
			continue
		}

		// Tolerate up to 2 short noise tokens (e.g., player glyph / badge) inside a pair before breaking the run
		straySinceMove++
		if (curPair.sans.length >= 2 && straySinceMove >= 3) {
			commitCurRun()
			straySinceMove = 0
		}
	}

	commitCurRun()
	return bestRun
}

/**
 * Fallback for flat unnumbered SAN move lists (e.g., "e4 e5 Nf3 Nc6 Bb5 a6") inside a known timeline container.
 */
const extractUnnumberedSanRun = (rawText: string): string[] => {
	const tokens = expandGluedTokens(rawText)
	let best: string[] = []
	let cur: string[] = []
	const flush = () => {
		if (cur.length > best.length) best = cur
		cur = []
	}
	for (const tok of tokens) {
		if (/^\d+\.{1,3}$/.test(tok)) continue
		const san = normalizeSanToken(tok)
		if (SAN_TOKEN_RE.test(san)) {
			cur.push(san)
		} else if (!isIgnorableNoiseToken(tok)) {
			if (cur.length > 0) flush()
		}
	}
	flush()
	if (best.length < 1) return []
	// Validate sequence starting from Move 1 so random UI text like "a1" or "b2" never passes
	const chess = new Chess()
	const valid: string[] = []
	for (const san of best) {
		try {
			const mv = chess.move(san)
			valid.push(mv.san)
		} catch {
			break
		}
	}
	return valid
}

const timelineMoveCount = (pairs: ParsedMovePair[]): number => {
	let c = 0
	for (const p of pairs) c += p.sans.length
	return c
}

/**
 * Parses dotless 3-cell move rows (e.g., <tr><td>1</td><td>e4</td><td>e5</td></tr> or role="row")
 * when sites render Move Timeline as a table/grid without "1." dots.
 */
const extractTableMovePairs = (container: Element): ParsedMovePair[] => {
	const rows = container.querySelectorAll("tr, [role='row']")
	if (rows.length === 0) return []
	const out: ParsedMovePair[] = []
	for (const row of Array.from(rows)) {
		if (row.closest("#cc-parent")) continue
		const cells = row.querySelectorAll("td, [role='cell'], [role='gridcell']")
		if (cells.length < 2) continue
		const numRaw = (cells[0].textContent ?? "").replace(/\./g, "").trim()
		if (!/^\d{1,3}$/.test(numRaw)) continue
		const n = parseInt(numRaw, 10)
		if (n < 1 || n > 400) continue
		const sans: string[] = []
		for (let i = 1; i < Math.min(3, cells.length); i++) {
			const tok = normalizeSanToken(cells[i].textContent ?? "")
			if (SAN_TOKEN_RE.test(tok)) sans.push(tok)
		}
		if (sans.length > 0) {
			if (out.length > 0 && n !== out[out.length - 1].num + 1) {
				if (n === 1) out.length = 0
				else continue
			}
			out.push({ num: n, sans })
		}
	}
	return out
}

const getQueryRoots = (extraRoot?: Document | ShadowRoot | null): (Document | ShadowRoot)[] => {
	const roots: (Document | ShadowRoot)[] = []
	const seen = new Set<Document | ShadowRoot>()
	const add = (r: Document | ShadowRoot | null | undefined) => {
		if (r && !seen.has(r)) {
			seen.add(r)
			roots.push(r)
		}
	}
	add(extraRoot)
	add(document)
	// Shallow iframe discovery (fast, skips full querySelectorAll('*'))
	try {
		for (const iframe of Array.from(document.querySelectorAll("iframe"))) {
			try {
				add((iframe as HTMLIFrameElement).contentDocument)
			} catch {
				// cross-origin
			}
		}
	} catch {
		// ignore
	}
	return roots
}

const detectDomPerspective = (scopeRoots: (Document | ShadowRoot)[], boardEl?: HTMLElement | null): "White" | "Black" | null => {
	// 1. Check explicit orientation attributes on board/container
	if (boardEl) {
		let cur: HTMLElement | null = boardEl
		for (let i = 0; i < 4 && cur; i++) {
			const orient = (cur.getAttribute("data-orientation") ?? cur.getAttribute("orientation") ?? "").toLowerCase()
			if (orient === "black") return "Black"
			if (orient === "white") return "White"
			const cls = typeof cur.className === "string" ? cur.className.toLowerCase() : ""
			if (/\borientation-black\b|\bflipped\b/.test(cls)) return "Black"
			if (/\borientation-white\b/.test(cls)) return "White"
			cur = cur.parentElement
		}
	}

	// 2. Check visible rank labels ("1" and "8") ONLY near the board container (avoids full-DOM layout reflow!)
	if (boardEl) {
		const br = boardEl.getBoundingClientRect()
		const searchScope: Element | null = boardEl.parentElement?.parentElement ?? boardEl.parentElement
		if (br.width >= 120 && br.height >= 120 && searchScope) {
			let r1Y: number | null = null
			let r8Y: number | null = null
			const nodes = searchScope.querySelectorAll("span, div, text")
			if (nodes.length <= 180) {
				for (const el of Array.from(nodes)) {
					if (el.children.length > 0 || el.closest("#cc-parent")) continue
					const txt = (el.textContent ?? "").trim()
					if (txt !== "1" && txt !== "8") continue
					const er = el.getBoundingClientRect()
					if (er.width <= 0 || er.height <= 0 || er.width > 34 || er.height > 34) continue
					const insideX = er.left >= br.left - 32 && er.right <= br.right + 32
					const insideY = er.top >= br.top - 16 && er.bottom <= br.bottom + 16
					if (!insideX || !insideY) continue
					const cy = er.top + er.height / 2
					if (txt === "1" && r1Y === null) r1Y = cy
					if (txt === "8" && r8Y === null) r8Y = cy
				}
			}
			if (r1Y !== null && r8Y !== null && Math.abs(r1Y - r8Y) > br.height * 0.4) {
				return r1Y < r8Y ? "Black" : "White"
			}
		}
	}

	return null
}

/**
 * Dedicated, cached, zero-lag full-page Move Timeline reader built specifically for ChessPoint.org
 * (and any canvas chess site with a bottom notation / Move Timeline bar).
 */
export class ChessPointReader {
	private cachedTimelineEl: Element | null = null
	private cachedGameUi = false
	private lastDiscoveryMs = 0
	private lastRawTextSig = ""
	private lastQuickText = ""
	private lastHref = ""
	private lastResult: ChessPointSnapshot | null = null
	private checkpoints: Checkpoint[] = []
	private moves: string[] = []
	private dirty = true
	private lastPerspCheckMs = 0
	private lastPerspBoard: HTMLElement | null = null
	private lastPersp: "White" | "Black" | null = null

	public markDirty() {
		this.dirty = true
	}

	public reset() {
		this.cachedTimelineEl = null
		this.cachedGameUi = false
		this.lastDiscoveryMs = 0
		this.lastRawTextSig = ""
		this.lastQuickText = ""
		this.lastResult = null
		this.checkpoints = []
		this.moves = []
		this.dirty = true
	}

	public getCachedSnapshot(): ChessPointSnapshot | null {
		return this.lastResult
	}

	public getCachedPerspective(scopeRoot?: Document | ShadowRoot | null, boardEl?: HTMLElement | null): "White" | "Black" | null {
		const now = Date.now()
		if (this.lastPerspBoard === (boardEl ?? null) && now - this.lastPerspCheckMs < 900) {
			return this.lastPersp
		}
		this.lastPerspCheckMs = now
		this.lastPerspBoard = boardEl ?? null
		this.lastPersp = detectDomPerspective(getQueryRoots(scopeRoot), boardEl)
		return this.lastPersp
	}

	private discoverTimelineContainer(scopeRoots: (Document | ShadowRoot)[]): {
		el: Element | null
		pairs: ParsedMovePair[]
		unnumbered: string[]
		hasGameUi: boolean
	} {
		let bestEl: Element | null = null
		let bestPairs: ParsedMovePair[] = []
		let bestMoveTotal = 0
		let bestUnnumbered: string[] = []
		let hasGameUi = false

		const considerEl = (el: Element, allowUnnumbered = false) => {
			if (el.closest("#cc-parent")) return
			// Never swallow the entire body/root as our cached container unless nothing narrower exists
			const txt = collectSpacedMoveText(el, false)
			if (!txt) return
			let pairs = extractSequentialPairs(txt)
			if (pairs.length === 0) pairs = extractTableMovePairs(el)
			const total = timelineMoveCount(pairs)
			if (total > bestMoveTotal || (total === bestMoveTotal && total > 0 && bestEl && bestEl.contains(el))) {
				bestMoveTotal = total
				bestPairs = pairs
				bestEl = el
			} else if (allowUnnumbered && bestMoveTotal === 0) {
				const unnum = extractUnnumberedSanRun(txt)
				if (unnum.length > bestUnnumbered.length) {
					bestUnnumbered = unnum
					bestEl = el
				}
			}
		}

		for (const root of scopeRoots) {
			// 1. Direct notation/timeline semantic containers (fast CSS selector)
			const directSel = [
				"[class*='timeline' i]",
				"[class*='move-list' i]",
				"[class*='movelist' i]",
				"[class*='notation' i]",
				"[class*='pgn' i]",
				"[data-testid*='timeline' i]",
				"[data-testid*='move' i]",
				"[aria-label*='move' i]",
				".moves",
			].join(", ")
			for (const el of Array.from(root.querySelectorAll(directSel))) {
				considerEl(el, true)
			}

			// 2. Locate ChessPoint's "Move Timeline" / "Move History" heading or bottom game strip
			for (const el of Array.from(root.querySelectorAll("h1, h2, h3, h4, p, span, div, button"))) {
				if (el.closest("#cc-parent") || el.children.length > 2) continue
				const t = (el.textContent ?? "").replace(/\s+/g, " ").trim()
				if (t.length === 0 || t.length > 36) continue
				if (/^move\s*(?:timeline|history|list|log)\b/i.test(t) || /^pgn$/i.test(t) || /^notation$/i.test(t)) {
					hasGameUi = true
					let box: Element | null = el.parentElement
					for (let up = 0; up < 5 && box && box.tagName !== "BODY" && !box.querySelector("canvas"); up++) {
						considerEl(box, true)
						box = box.parentElement
					}
					if (bestMoveTotal === 0 && bestUnnumbered.length === 0 && el.parentElement && el.parentElement.tagName !== "BODY") {
						// Remember the empty Move Timeline card so Move 0 is recognized immediately!
						bestEl = el.parentElement
					}
				} else if (/^(resign|offer\s*draw|rematch|new\s*game|play\s*again|draw)$/i.test(t)) {
					hasGameUi = true
				}
			}

			// 3. Narrow pill scan ONLY if still empty: look for "1. e4", "6. Nxc6 bxc6", "18. g4" elements
			if (bestMoveTotal === 0 && bestUnnumbered.length === 0) {
				const matched: Element[] = []
				const pillTexts: string[] = []
				for (const el of Array.from(root.querySelectorAll("button, span, div, li, p"))) {
					if (el.closest("#cc-parent") || el.children.length > 3) continue
					if (matched.some((p) => p.contains(el))) continue
					const t = (el.textContent ?? "").replace(/\s+/g, " ").trim()
					if (t.length >= 4 && t.length <= 30 && /^\d+\.{1,3}\s*[KQRBNO0a-h♔♕♖♗♘♙♚♛♜♝♞♟]/.test(t)) {
						matched.push(el)
						pillTexts.push(t)
					}
				}
				if (pillTexts.length > 0) {
					const pairs = extractSequentialPairs(pillTexts.join(" "))
					const total = timelineMoveCount(pairs)
					if (total > bestMoveTotal) {
						bestMoveTotal = total
						bestPairs = pairs
						// Cache their closest shared parent container for ultra-fast future reads!
						if (matched.length >= 2) {
							let common: Element | null = matched[0].parentElement
							while (common && common.tagName !== "BODY" && !common.contains(matched[matched.length - 1])) {
								common = common.parentElement
							}
							if (common && common.tagName !== "BODY" && !common.querySelector("canvas")) {
								bestEl = common
							}
						} else if (matched[0].parentElement && matched[0].parentElement.tagName !== "BODY") {
							bestEl = matched[0].parentElement
						}
					}
				}
			}
		}

		// 4. Last-resort full-page text scan (works even if ChessPoint completely obfuscates DOM hierarchy)
		if (bestMoveTotal === 0 && document.body) {
			const bodyTxt = collectSpacedMoveText(document.body, false)
			const pairs = extractSequentialPairs(bodyTxt)
			const total = timelineMoveCount(pairs)
			if (total > 0) {
				bestPairs = pairs
				bestMoveTotal = total
			}
		}

		return { el: bestEl, pairs: bestPairs, unnumbered: bestUnnumbered, hasGameUi }
	}

	private buildFromPairs(
		pairs: ParsedMovePair[],
		unnumbered: string[],
		hasGameUi: boolean,
		perspective: "White" | "Black" | null,
	): ChessPointSnapshot | null {
		// Move 0 (active game UI detected, no moves yet)
		if (pairs.length === 0 && unnumbered.length === 0) {
			if (!hasGameUi) return null
			const startSig = "START"
			if (this.lastRawTextSig === startSig && this.lastResult) {
				return { ...this.lastResult, perspective: perspective ?? this.lastResult.perspective }
			}
			const startChess = new Chess()
			const fen = startChess.fen()
			this.checkpoints = []
			this.moves = []
			this.lastRawTextSig = startSig
			this.lastResult = {
				chess: startChess,
				fen,
				moveCount: 0,
				turn: "w",
				perspective,
				source: "cp_start",
				sig: `cp|0|${fen}`,
				rawMoves: [],
			}
			return this.lastResult
		}

		// Unnumbered sequence fallback
		if (pairs.length === 0 && unnumbered.length > 0) {
			const uSig = `U|${unnumbered.join(",")}`
			if (this.lastRawTextSig === uSig && this.lastResult) {
				return { ...this.lastResult, perspective: perspective ?? this.lastResult.perspective }
			}
			const chess = new Chess()
			const moves: string[] = []
			const cps: Checkpoint[] = []
			for (let i = 0; i < unnumbered.length; i++) {
				try {
					const mv = chess.move(unnumbered[i])
					moves.push(mv.san)
					cps.push({
						num: Math.floor(i / 2) + 1,
						isBlack: i % 2 === 1,
						fen: chess.fen(),
						san: mv.san,
					})
				} catch {
					break
				}
			}
			if (moves.length === 0) return null
			const fen = chess.fen()
			this.moves = moves
			this.checkpoints = cps
			this.lastRawTextSig = uSig
			this.lastResult = {
				chess,
				fen,
				moveCount: moves.length,
				turn: chess.turn(),
				perspective,
				source: "cp_timeline",
				sig: `cp|${moves.length}|${fen}`,
				rawMoves: moves,
			}
			return this.lastResult
		}

		const rawSig = pairs.map((p) => `${p.num}:${p.sans.join(",")}`).join("|")
		if (this.lastRawTextSig === rawSig && this.lastResult) {
			return { ...this.lastResult, perspective: perspective ?? this.lastResult.perspective }
		}

		// Case A: Full history from Move 1 — mathematically exact!
		if (pairs[0].num === 1) {
			const chess = new Chess()
			const moves: string[] = []
			const cps: Checkpoint[] = []
			outerA: for (const pair of pairs) {
				for (let idx = 0; idx < pair.sans.length; idx++) {
					try {
						const mv = chess.move(pair.sans[idx])
						moves.push(mv.san)
						cps.push({ num: pair.num, isBlack: idx === 1, fen: chess.fen(), san: mv.san })
					} catch {
						// Stop cleanly on malformed tail token without discarding valid earlier moves
						break outerA
					}
				}
			}
			if (moves.length === 0 && !hasGameUi) return null
			const fen = chess.fen()
			this.moves = moves
			this.checkpoints = cps
			this.lastRawTextSig = rawSig
			this.lastResult = {
				chess,
				fen,
				moveCount: moves.length,
				turn: chess.turn(),
				perspective,
				source: "cp_timeline",
				sig: `cp|${moves.length}|${fen}`,
				rawMoves: moves,
			}
			return this.lastResult
		}

		// Case B: Virtualized/scrolled bottom timeline (starts at move N > 1) — stitch cleanly onto cached memory history!
		if (this.checkpoints.length > 0) {
			const firstNum = pairs[0].num
			const wantBlack = !!pairs[0].startsBlack
			let anchorIdx = wantBlack
				? this.checkpoints.findIndex((cp) => cp.num === firstNum && cp.isBlack)
				: this.checkpoints.findIndex((cp) => cp.num === firstNum && !cp.isBlack)
			let startBlackOnly = false
			let baseFen: string | null = null
			let sliceLen = 0
			if (wantBlack && anchorIdx > 0) {
				baseFen = this.checkpoints[anchorIdx - 1].fen
				sliceLen = anchorIdx
				startBlackOnly = true
			} else if (!wantBlack && anchorIdx > 0) {
				baseFen = this.checkpoints[anchorIdx - 1].fen
				sliceLen = anchorIdx
			} else if (!wantBlack && anchorIdx === 0) {
				baseFen = new Chess().fen()
				sliceLen = 0
			} else {
				const lastCp = this.checkpoints[this.checkpoints.length - 1]
				if (lastCp.isBlack && firstNum === lastCp.num + 1 && !wantBlack) {
					baseFen = lastCp.fen
					sliceLen = this.checkpoints.length
					anchorIdx = sliceLen
				} else if (!lastCp.isBlack && firstNum === lastCp.num && wantBlack) {
					baseFen = lastCp.fen
					sliceLen = this.checkpoints.length
					anchorIdx = sliceLen
					startBlackOnly = true
				}
			}
			if (baseFen && anchorIdx >= 0) {
				const chess = new Chess()
				try {
					chess.load(baseFen)
					const nextCps = this.checkpoints.slice(0, sliceLen)
					const nextMoves = this.moves.slice(0, sliceLen)
					let appliedFromPairs = 0
					outerB: for (let pIdx = 0; pIdx < pairs.length; pIdx++) {
						const pair = pairs[pIdx]
						for (let idx = 0; idx < pair.sans.length; idx++) {
							try {
								const mv = chess.move(pair.sans[idx])
								const isBlack = pIdx === 0 && startBlackOnly ? true : idx === 1
								nextMoves.push(mv.san)
								nextCps.push({ num: pair.num, isBlack, fen: chess.fen(), san: mv.san })
								appliedFromPairs++
							} catch {
								break outerB
							}
						}
					}
					// Only commit if at least 1 move from the visible scrolled pairs was legally applied!
					if (appliedFromPairs > 0) {
						const fen = chess.fen()
						this.moves = nextMoves
						this.checkpoints = nextCps
						this.lastRawTextSig = rawSig
						this.lastResult = {
							chess,
							fen,
							moveCount: nextMoves.length,
							turn: chess.turn(),
							perspective,
							source: "cp_timeline",
							sig: `cp|${nextMoves.length}|${fen}`,
							rawMoves: nextMoves,
						}
						return this.lastResult
					}
				} catch {
					// Anchor mismatch (new game?) — fall through
				}
			}
		}

		// No anchor yet for a mid-game scrolled timeline — return null so Canvas pixel tracker seeds it cleanly!
		return null
	}

	/**
	 * Reads ChessPoint's Move Timeline in < 0.02ms on steady frames using C++ textContent equality,
	 * cached container lookup, and a calm 2s discovery throttle (eliminates mobile CPU spikes!).
	 */
	public read(
		scopeRoot?: Document | ShadowRoot | null,
		boardEl?: HTMLElement | null,
		forceRescan = false,
	): ChessPointSnapshot | null {
		// Auto-reset cleanly on SPA navigation (e.g. switching from one ChessPoint game room to another)
		const href = typeof window !== "undefined" ? window.location.href : ""
		if (href && this.lastHref && href !== this.lastHref) {
			this.reset()
		}
		this.lastHref = href

		const now = Date.now()
		const perspective = this.getCachedPerspective(scopeRoot, boardEl)

		// Ultra-fast path: cached timeline element is still connected in DOM
		if (!forceRescan && this.cachedTimelineEl && this.cachedTimelineEl.isConnected) {
			// Single native textContent check (~0.01ms): skips ALL tree walking, regexes, and Chess allocations!
			// Only short-circuit unchanged text when we already confirmed real moves inside this container;
			// if it's still an empty "Move Timeline" header (moves.length === 0), let the 2s discovery check siblings!
			const quick = this.cachedTimelineEl.textContent ?? ""
			if (quick === this.lastQuickText && this.lastResult && this.moves.length > 0) {
				this.dirty = false
				return {
					...this.lastResult,
					perspective: perspective ?? this.lastResult.perspective,
					source: "cp_timeline_cached",
				}
			}
			if (quick !== this.lastQuickText) {
				this.lastQuickText = quick
				const txt = collectSpacedMoveText(this.cachedTimelineEl, false)
				let pairs = extractSequentialPairs(txt)
				if (pairs.length === 0) pairs = extractTableMovePairs(this.cachedTimelineEl)
				const unnumbered = pairs.length === 0 ? extractUnnumberedSanRun(txt) : []
				const built = this.buildFromPairs(pairs, unnumbered, this.cachedGameUi, perspective)
				this.dirty = false
				if (built && this.moves.length > 0) return built
			}
		}

		// Throttle expensive full-page discovery to at most once every 2000ms (never thrashing phone CPU!)
		if (!forceRescan && now - this.lastDiscoveryMs < 2000) {
			return this.lastResult
				? { ...this.lastResult, perspective: perspective ?? this.lastResult.perspective, source: "cp_timeline_cached" }
				: null
		}

		this.lastDiscoveryMs = now
		this.dirty = false
		const found = this.discoverTimelineContainer(getQueryRoots(scopeRoot))
		if (found.el) {
			this.cachedTimelineEl = found.el
			this.lastQuickText = found.el.textContent ?? ""
		} else if (found.pairs.length > 0) {
			// Body scan succeeded while previously cached element was stale
			this.cachedTimelineEl = null
			this.lastQuickText = ""
		}
		this.cachedGameUi = found.hasGameUi
		return this.buildFromPairs(found.pairs, found.unnumbered, found.hasGameUi, perspective)
	}
}
