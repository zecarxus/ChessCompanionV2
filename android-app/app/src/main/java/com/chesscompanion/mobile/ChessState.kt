package com.chesscompanion.mobile

import kotlin.math.abs

/**
 * Lightweight board state tracker for Screen Overlay mode.
 * Applies 2-square (normal move/capture), 3-square (en passant), and 4-square (castling)
 * deltas detected by ScreenBoardScanner with pseudo-legal chess move validation so
 * noisy pixel deltas never corrupt the tracked position.
 */
class ChessState {
	private val board = Array(8) { CharArray(8) { '.' } }
	private var turn: Char = 'w'
	private var castling: String = "KQkq"
	private var enPassant: String = "-"
	private var halfMove: Int = 0
	private var fullMove: Int = 1

	private data class Snapshot(val fen: String, val uci: String)
	private val history = mutableListOf<Snapshot>()

	init {
		reset()
	}

	fun reset() {
		history.clear()
		loadFen(START_FEN)
	}

	fun loadFen(fen: String): Boolean {
		val parts = fen.trim().split(Regex("\\s+"))
		if (parts.isEmpty()) return false
		val ranks = parts[0].split("/")
		if (ranks.size != 8) return false

		val nextBoard = Array(8) { CharArray(8) { '.' } }
		for (r in 0..7) {
			var c = 0
			for (ch in ranks[r]) {
				when {
					ch in '1'..'8' -> c += (ch - '0')
					ch in VALID_PIECES -> {
						if (c >= 8) return false
						nextBoard[r][c] = ch
						c++
					}
					else -> return false
				}
			}
			if (c != 8) return false
		}

		for (r in 0..7) nextBoard[r].copyInto(board[r])
		turn = if (parts.getOrNull(1) == "b") 'b' else 'w'
		castling = parts.getOrNull(2)?.takeIf { it.isNotEmpty() } ?: "-"
		enPassant = parts.getOrNull(3)?.takeIf { it.isNotEmpty() } ?: "-"
		halfMove = parts.getOrNull(4)?.toIntOrNull() ?: 0
		fullMove = parts.getOrNull(5)?.toIntOrNull() ?: 1
		return true
	}

	fun toFen(): String {
		val sb = StringBuilder()
		for (r in 0..7) {
			if (r > 0) sb.append('/')
			var empty = 0
			for (c in 0..7) {
				val ch = board[r][c]
				if (ch == '.') {
					empty++
				} else {
					if (empty > 0) {
						sb.append(empty)
						empty = 0
					}
					sb.append(ch)
				}
			}
			if (empty > 0) sb.append(empty)
		}
		sb.append(' ').append(turn)
		sb.append(' ').append(castling.ifEmpty { "-" })
		sb.append(' ').append(enPassant)
		sb.append(' ').append(halfMove)
		sb.append(' ').append(fullMove)
		return sb.toString()
	}

	fun toMoveListText(): String =
		history.mapIndexed { idx, snap ->
			if (idx % 2 == 0) "${idx / 2 + 1}. ${snap.uci}" else snap.uci
		}.joinToString(" ")

	fun canUndo(): Boolean = history.isNotEmpty()

	fun undo(): Boolean {
		if (history.isEmpty()) return false
		val last = history.removeAt(history.lastIndex)
		loadFen(last.fen)
		return true
	}

	/**
	 * Attempts to infer and apply a pseudo-legal move from two changed squares reported by pixel diff.
	 */
	fun applyDeltaPair(sqA: String, sqB: String): String? {
		val pA = getPiece(sqA)
		val pB = getPiece(sqB)

		val aFriendly = isTurnPiece(pA)
		val bFriendly = isTurnPiece(pB)

		val (from, to) = when {
			aFriendly && !bFriendly -> sqA to sqB
			bFriendly && !aFriendly -> sqB to sqA
			else -> return null
		}

		if (!isPseudoLegalMove(from, to)) return null
		return if (applyMove(from, to)) "$from$to" else null
	}

	/**
	 * Handles 3-square en passant capture deltas automatically.
	 */
	fun applyEnPassantDelta(changed: Set<String>): String? {
		if (enPassant == "-" || enPassant !in changed) return null
		val epRC = squareToRC(enPassant) ?: return null
		val capRow = if (turn == 'w') epRC.first + 1 else epRC.first - 1
		val capSq = rcToSquare(capRow, epRC.second)
		if (capSq !in changed) return null
		val from = changed.firstOrNull { it != enPassant && it != capSq } ?: return null
		if (!isPseudoLegalMove(from, enPassant)) return null
		return if (applyMove(from, enPassant)) "$from$enPassant" else null
	}

	/**
	 * Handles 4-square castling deltas automatically.
	 */
	fun applyCastlingDelta(changed: Set<String>): String? {
		return when {
			turn == 'w' && changed.containsAll(listOf("e1", "g1", "h1", "f1")) && isPseudoLegalMove("e1", "g1") ->
				if (applyMove("e1", "g1")) "e1g1" else null
			turn == 'w' && changed.containsAll(listOf("e1", "c1", "a1", "d1")) && isPseudoLegalMove("e1", "c1") ->
				if (applyMove("e1", "c1")) "e1c1" else null
			turn == 'b' && changed.containsAll(listOf("e8", "g8", "h8", "f8")) && isPseudoLegalMove("e8", "g8") ->
				if (applyMove("e8", "g8")) "e8g8" else null
			turn == 'b' && changed.containsAll(listOf("e8", "c8", "a8", "d8")) && isPseudoLegalMove("e8", "c8") ->
				if (applyMove("e8", "c8")) "e8c8" else null
			else -> null
		}
	}

	private fun isPseudoLegalMove(from: String, to: String): Boolean {
		val f = squareToRC(from) ?: return false
		val t = squareToRC(to) ?: return false
		val fr = f.first
		val fc = f.second
		val tr = t.first
		val tc = t.second
		if (fr == tr && fc == tc) return false

		val moving = board[fr][fc]
		if (!isTurnPiece(moving)) return false
		val target = board[tr][tc]
		if (isTurnPiece(target)) return false

		val dr = tr - fr
		val dc = tc - fc
		val adr = abs(dr)
		val adc = abs(dc)

		return when (moving.lowercaseChar()) {
			'p' -> {
				val dir = if (moving == 'P') -1 else 1
				val startRow = if (moving == 'P') 6 else 1
				when {
					dc == 0 && dr == dir && target == '.' -> true
					dc == 0 && fr == startRow && dr == 2 * dir && target == '.' && board[fr + dir][fc] == '.' -> true
					adc == 1 && dr == dir && (target != '.' || to == enPassant) -> true
					else -> false
				}
			}
			'n' -> (adr == 2 && adc == 1) || (adr == 1 && adc == 2)
			'b' -> adr == adc && isPathClear(fr, fc, tr, tc)
			'r' -> (dr == 0 || dc == 0) && isPathClear(fr, fc, tr, tc)
			'q' -> (adr == adc || dr == 0 || dc == 0) && isPathClear(fr, fc, tr, tc)
			'k' -> when {
				adr <= 1 && adc <= 1 -> true
				moving == 'K' && from == "e1" && to == "g1" && 'K' in castling &&
					board[7][5] == '.' && board[7][6] == '.' && board[7][7] == 'R' -> true
				moving == 'K' && from == "e1" && to == "c1" && 'Q' in castling &&
					board[7][1] == '.' && board[7][2] == '.' && board[7][3] == '.' && board[7][0] == 'R' -> true
				moving == 'k' && from == "e8" && to == "g8" && 'k' in castling &&
					board[0][5] == '.' && board[0][6] == '.' && board[0][7] == 'r' -> true
				moving == 'k' && from == "e8" && to == "c8" && 'q' in castling &&
					board[0][1] == '.' && board[0][2] == '.' && board[0][3] == '.' && board[0][0] == 'r' -> true
				else -> false
			}
			else -> false
		}
	}

	private fun isPathClear(fr: Int, fc: Int, tr: Int, tc: Int): Boolean {
		val stepR = (tr - fr).compareTo(0)
		val stepC = (tc - fc).compareTo(0)
		var r = fr + stepR
		var c = fc + stepC
		while (r != tr || c != tc) {
			if (board[r][c] != '.') return false
			r += stepR
			c += stepC
		}
		return true
	}

	fun applyMove(from: String, to: String, promotion: Char = 'q'): Boolean {
		val f = squareToRC(from) ?: return false
		val t = squareToRC(to) ?: return false
		val moving = board[f.first][f.second]
		if (!isTurnPiece(moving)) return false

		val captured = board[t.first][t.second]
		if (isTurnPiece(captured)) return false

		val prevFen = toFen()

		// Handle castling rook shift
		if (moving == 'K' && from == "e1" && to == "g1") {
			board[7][5] = 'R'; board[7][7] = '.'
		} else if (moving == 'K' && from == "e1" && to == "c1") {
			board[7][3] = 'R'; board[7][0] = '.'
		} else if (moving == 'k' && from == "e8" && to == "g8") {
			board[0][5] = 'r'; board[0][7] = '.'
		} else if (moving == 'k' && from == "e8" && to == "c8") {
			board[0][3] = 'r'; board[0][0] = '.'
		}

		// Handle en passant capture
		if ((moving == 'P' || moving == 'p') && to == enPassant && captured == '.') {
			val capRow = if (moving == 'P') t.first + 1 else t.first - 1
			if (capRow in 0..7) board[capRow][t.second] = '.'
		}

		// Move piece (auto-queen on promotion rank)
		board[f.first][f.second] = '.'
		board[t.first][t.second] = when {
			moving == 'P' && t.first == 0 -> promotion.uppercaseChar()
			moving == 'p' && t.first == 7 -> promotion.lowercaseChar()
			else -> moving
		}

		// Update en passant square
		enPassant = if (moving == 'P' && f.first == 6 && t.first == 4) {
			rcToSquare(5, f.second)
		} else if (moving == 'p' && f.first == 1 && t.first == 3) {
			rcToSquare(2, f.second)
		} else {
			"-"
		}

		// Update castling rights
		var nextCastling = castling
		if (moving == 'K') nextCastling = nextCastling.replace("K", "").replace("Q", "")
		if (moving == 'k') nextCastling = nextCastling.replace("k", "").replace("q", "")
		if (from == "h1" || to == "h1") nextCastling = nextCastling.replace("K", "")
		if (from == "a1" || to == "a1") nextCastling = nextCastling.replace("Q", "")
		if (from == "h8" || to == "h8") nextCastling = nextCastling.replace("k", "")
		if (from == "a8" || to == "a8") nextCastling = nextCastling.replace("q", "")
		castling = nextCastling.ifEmpty { "-" }

		halfMove = if (moving == 'P' || moving == 'p' || captured != '.') 0 else halfMove + 1
		if (turn == 'b') fullMove++
		turn = if (turn == 'w') 'b' else 'w'

		history.add(Snapshot(prevFen, "$from$to"))
		return true
	}

	private fun isTurnPiece(ch: Char): Boolean =
		if (turn == 'w') ch in 'A'..'Z' else ch in 'a'..'z'

	private fun getPiece(sq: String): Char {
		val rc = squareToRC(sq) ?: return '.'
		return board[rc.first][rc.second]
	}

	private fun squareToRC(sq: String): Pair<Int, Int>? {
		if (sq.length < 2) return null
		val col = sq[0] - 'a'
		val rank = sq[1].digitToIntOrNull() ?: return null
		if (col !in 0..7 || rank !in 1..8) return null
		return (8 - rank) to col
	}

	private fun rcToSquare(row: Int, col: Int): String = "${'a' + col}${8 - row}"

	companion object {
		const val START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
		private val VALID_PIECES = setOf('p', 'n', 'b', 'r', 'q', 'k', 'P', 'N', 'B', 'R', 'Q', 'K')
	}
}
