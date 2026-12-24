import { Chess } from "chess.js"
import { engine } from "./engine.js"
import { loadPopup } from "./popup.js"
import { checkVersion } from "./version.js"

const queryMoveNodes = () => {
	const desktop = document.querySelectorAll("div[data-ply]:not(.time-white):not(.time-black)")
	if (desktop.length > 0) return desktop
	return document.querySelectorAll(
		".move-list [data-ply]:not(.time-white):not(.time-black), wc-simple-move-list [data-ply]:not(.time-white):not(.time-black), [data-ply].node:not(.time-white):not(.time-black), span.node-highlight-content, .move-text-component",
	)
}

export const getMoveCount = () => queryMoveNodes().length

const ROLE_TO_CHAR: Record<string, string> = {
	pawn: "p",
	knight: "n",
	bishop: "b",
	rook: "r",
	queen: "q",
	king: "k",
}

const getCgSquareFromEl = (el: Element, board: Element): string | null => {
	const rect = board.getBoundingClientRect()
	if (rect.width <= 0 || rect.height <= 0) return null
	const er = el.getBoundingClientRect()
	if (er.width <= 0 || er.height <= 0) return null
	const cellW = rect.width / 8
	const cellH = rect.height / 8
	const cx = er.left + er.width / 2 - rect.left
	const cy = er.top + er.height / 2 - rect.top
	const visCol = Math.max(0, Math.min(7, Math.floor(cx / cellW)))
	const visRow = Math.max(0, Math.min(7, Math.floor(cy / cellH)))
	const flipped = !!board.closest(".orientation-black")
	const file = flipped ? 8 - visCol : visCol + 1
	const rank = flipped ? visRow + 1 : 8 - visRow
	return `${file}${rank}`
}

const getLichessPieceMap = (): Record<string, string> => {
	const map: Record<string, string> = {}
	const board = document.querySelector("cg-board")
	if (!board) return map
	const pieces = board.querySelectorAll("piece")
	for (const el of Array.from(pieces)) {
		if (el.classList.contains("ghost") || el.classList.contains("dragging")) continue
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

const getPieceMap = (): Record<string, string> => {
	const map: Record<string, string> = {}
	const nodes = document.querySelectorAll(".piece")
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
	if (Object.keys(map).length > 0) return map
	// Fallback: Lichess / Chessground DOM (cg-board)
	return getLichessPieceMap()
}

const inferTurnFromHighlights = (pieceMap: Record<string, string>): "w" | "b" | null => {
	const highlights = document.querySelectorAll("wc-chess-board .highlight, chess-board .highlight, .highlight")
	for (const el of Array.from(highlights)) {
		for (const cls of Array.from(el.classList)) {
			if (cls.startsWith("square-") && cls.length === 9) {
				const sq = cls.slice(7)
				const pc = pieceMap[sq]
				if (pc && pc[0] === "w") return "b"
				if (pc && pc[0] === "b") return "w"
			}
		}
	}
	// Lichess / Chessground last-move highlights
	const cgBoard = document.querySelector("cg-board")
	if (cgBoard) {
		const lastMoves = cgBoard.querySelectorAll("square.last-move")
		for (const el of Array.from(lastMoves)) {
			const sq = getCgSquareFromEl(el, cgBoard)
			const pc = sq ? pieceMap[sq] : null
			if (pc && pc[0] === "w") return "b"
			if (pc && pc[0] === "b") return "w"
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
 * works even when Chess.com hides or restructures the move list on mobile WebView.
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
	for (const moveDiv of Array.from(moveDivs)) {
		const piece = moveDiv.children[0]?.getAttribute("data-figurine") ?? ""
		const mv = (moveDiv.textContent ?? "").replace(/\s+/g, "").trim()
		if (!mv || /^\d+\.+$/.test(mv)) continue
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
