package com.chesscompanion.mobile

import kotlin.math.abs

/**
 * Board state tracker for Screen Overlay mode.
 * Supports:
 * - Instant 1-ply and 2-ply occupancy sync directly from ScreenBoardScanner (immune to yellow
 *   last-move highlights and catches up automatically when opened mid-opening like 1. e4 c6).
 * - Full pseudo-legal move validation (normal moves, captures, en passant, castling, promotion).
 * - Undo/Reset/FEN load and move history export.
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

	@Synchronized
	fun reset() {
		history.clear()
		loadFen(START_FEN)
	}

	@Synchronized
	fun getTurnColor(): SideColor = if (turn == 'w') SideColor.WHITE else SideColor.BLACK

	@Synchronized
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

	@Synchronized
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

	@Synchronized
	fun toMoveListText(): String =
		history.mapIndexed { idx, snap ->
			if (idx % 2 == 0) "${idx / 2 + 1}. ${snap.uci}" else snap.uci
		}.joinToString(" ")

	@Synchronized
	fun undo(): Boolean {
		if (history.isEmpty()) return false
		val last = history.removeAt(history.lastIndex)
		loadFen(last.fen)
		return true
	}

	data class FrameEvalOutcome(
		val applied: List<String>,
		val fen: String,
		val turnColor: SideColor,
		val mismatch: Int,
		val colorMismatch: Int,
		val evalConsistent: Boolean,
		val hasHistory: Boolean,
	)

	@Synchronized
	fun evaluateOccupancyFrame(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
		bestUci: String?,
		evalTurnColor: SideColor?,
	): FrameEvalOutcome {
		val applied = syncFromOccupancy(occ, isWhite, ignoreMask)
		val fen = toFen()
		val turnColor = getTurnColor()
		val mismatch = if (applied.isEmpty()) countOccMismatch(occ, ignoreMask) else 0
		val colorMismatch = if (applied.isEmpty()) countColorMismatch(occ, isWhite, ignoreMask) else 0
		val effectiveEvalTurn = evalTurnColor ?: turnColor
		val evalConsistent = bestUci == null ||
			effectiveEvalTurn != turnColor ||
			isMoveConsistentWithScreen(bestUci, effectiveEvalTurn, occ, isWhite, ignoreMask)
		return FrameEvalOutcome(
			applied = applied,
			fen = fen,
			turnColor = turnColor,
			mismatch = mismatch,
			colorMismatch = colorMismatch,
			evalConsistent = evalConsistent,
			hasHistory = history.isNotEmpty(),
		)
	}

	@Synchronized
	fun flipTurnColor(): Pair<String, SideColor>? {
		val parts = toFen().split(" ").toMutableList()
		if (parts.size < 2) return null
		parts[1] = if (parts[1] == "w") "b" else "w"
		loadFen(parts.joinToString(" "))
		return toFen() to getTurnColor()
	}

	/**
	 * Matches a live 64-square occupancy snapshot (in FEN order: index 0 = a8, 63 = h1)
	 * against the current position, 1-ply legal moves, and 2-ply legal sequences.
	 * Skips any square marked true in ignoreMask (e.g. under our floating CC bubble).
	 * Also auto-resets if a fresh starting position appears mid-game (rematch/new game).
	 * Returns the list of applied UCI moves (empty if already synced or no clean match).
	 */
	@Synchronized
	fun syncFromOccupancy(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray = EMPTY_IGNORE,
	): List<String> {
		if (occ.size != 64 || isWhite.size != 64) return emptyList()

		// Auto-detect rematch / new game if visible squares match START_FEN cleanly.
		if (history.isNotEmpty() && matchesStartPosition(occ, isWhite, ignoreMask)) {
			reset()
			return listOf("RESET")
		}

		val baseScore = occupancyScore(occ, isWhite, ignoreMask)
		val baseOccMismatch = countOccMismatch(occ, ignoreMask)
		val baseColorMismatch = countColorMismatch(occ, isWhite, ignoreMask)
		if (baseOccMismatch == 0 && baseColorMismatch == 0) return emptyList()

		val savedFen = toFen()
		val savedHistorySize = history.size
		val turn1White = turn == 'w'

		// 1. Strict color-verified 1-ply search
		val moves1 = generateLegalMoves()
		var bestMove1: Pair<String, String>? = null
		var bestColor1 = Int.MAX_VALUE
		var bestScore1 = Int.MAX_VALUE
		var bestOcc1 = Int.MAX_VALUE

		for (m in moves1) {
			if (!isDestColorValid(m.second, turn1White, occ, isWhite, ignoreMask)) continue
			if (!applyMove(m.first, m.second)) continue
			val o = countOccMismatch(occ, ignoreMask)
			val c = countColorMismatch(occ, isWhite, ignoreMask)
			val s = occupancyScore(occ, isWhite, ignoreMask)
			restoreTemp(savedFen, savedHistorySize)
			if (o < bestOcc1 || (o == bestOcc1 && (c < bestColor1 || (c == bestColor1 && s < bestScore1)))) {
				bestOcc1 = o
				bestColor1 = c
				bestScore1 = s
				bestMove1 = m
			}
		}

		if (bestMove1 != null && bestOcc1 == 0 && bestColor1 == 0 && (baseOccMismatch > 0 || bestColor1 < baseColorMismatch)) {
			applyMove(bestMove1.first, bestMove1.second)
			return listOf("${bestMove1.first}${bestMove1.second}")
		}

		// 2. Color-strict 2-ply search (triggers even when baseOccMismatch == 1 for fast AI capture+recapture or castling + AI reply!)
		if (baseOccMismatch in 1..10 || baseColorMismatch >= 1) {
			val mismatchedSquares = collectMismatchedSquares(occ, isWhite, ignoreMask)
			val candidate1 = moves1.filter { it.first in mismatchedSquares || it.second in mismatchedSquares }
			var bestPair: Pair<Pair<String, String>, Pair<String, String>>? = null
			var bestPairColor = Int.MAX_VALUE
			var bestPairScore = Int.MAX_VALUE
			var bestPairOcc = Int.MAX_VALUE
			var bestAltPair: Pair<Pair<String, String>, Pair<String, String>>? = null
			var bestAltColor = Int.MAX_VALUE
			var bestAltScore = Int.MAX_VALUE
			val turn2White = !turn1White

			for (m1 in candidate1) {
				val isCastle1 = isCastlingPair(m1.first, m1.second)
				if (!applyMove(m1.first, m1.second)) continue
				val moves2 = generateLegalMoves()
				val fenAfter1 = toFen()
				val histAfter1 = history.size
				for (m2 in moves2) {
					if (m2.first !in mismatchedSquares && m2.second !in mismatchedSquares) continue
					if (!isDestColorValid(m2.second, turn2White, occ, isWhite, ignoreMask)) continue
					val dest1Valid = m1.second == m2.first ||
						m1.second == m2.second ||
						isDestColorValid(m1.second, turn1White, occ, isWhite, ignoreMask)
					if (!dest1Valid && !isCastle1) {
						continue
					}
					if (!applyMove(m2.first, m2.second)) continue
					val o = countOccMismatch(occ, ignoreMask)
					val c = countColorMismatch(occ, isWhite, ignoreMask)
					val s = occupancyScore(occ, isWhite, ignoreMask)
					restoreTemp(fenAfter1, histAfter1)
					if (dest1Valid) {
						if (o < bestPairOcc || (o == bestPairOcc && (c < bestPairColor || (c == bestPairColor && s < bestPairScore)))) {
							bestPairOcc = o
							bestPairColor = c
							bestPairScore = s
							bestPair = m1 to m2
						}
					} else if (o == 0 && c <= 1) {
						if (c < bestAltColor || (c == bestAltColor && s < bestAltScore)) {
							bestAltColor = c
							bestAltScore = s
							bestAltPair = m1 to m2
						}
					}
				}
				restoreTemp(savedFen, savedHistorySize)
			}

			if (bestPair != null && bestPairOcc == 0 && bestPairColor == 0) {
				val (m1, m2) = bestPair
				applyMove(m1.first, m1.second)
				applyMove(m2.first, m2.second)
				return listOf("${m1.first}${m1.second}", "${m2.first}${m2.second}")
			}
			if (bestMove1 != null && bestOcc1 == 0 && bestColor1 <= 2 &&
				(baseOccMismatch > 0 || bestColor1 < baseColorMismatch) &&
				(bestPair == null || bestPairOcc > 0 || bestColor1 <= bestPairColor)
			) {
				applyMove(bestMove1.first, bestMove1.second)
				return listOf("${bestMove1.first}${bestMove1.second}")
			}
			if (bestPair != null && bestPairOcc == 0 && bestPairColor <= 2) {
				val (m1, m2) = bestPair
				applyMove(m1.first, m1.second)
				applyMove(m2.first, m2.second)
				return listOf("${m1.first}${m1.second}", "${m2.first}${m2.second}")
			}
			if (bestAltPair != null && bestAltColor <= 1) {
				val (m1, m2) = bestAltPair
				applyMove(m1.first, m1.second)
				applyMove(m2.first, m2.second)
				return listOf("${m1.first}${m1.second}", "${m2.first}${m2.second}")
			}
		} else if (bestMove1 != null && bestOcc1 == 0 && bestColor1 <= 2 && (baseOccMismatch > 0 || bestColor1 < baseColorMismatch)) {
			applyMove(bestMove1.first, bestMove1.second)
			return listOf("${bestMove1.first}${bestMove1.second}")
		}

		// 3. Fast color-strict 3-ply catchup when opened after move 2 or rapid premove sequences
		if (baseOccMismatch in 1..12 || baseColorMismatch >= 2) {
			val match3 = search3Ply(occ, isWhite, ignoreMask, baseScore)
			if (match3 != null) {
				for (m in match3) applyMove(m.first, m.second)
				return match3.map { "${it.first}${it.second}" }
			}
		}

		// 4. Extended self-heal from up to 4 recent mis-tracked plies (2 full turns)
		if (history.isNotEmpty() && (baseOccMismatch >= 1 || baseColorMismatch >= 2)) {
			val backupFen = savedFen
			val backupHist = history.toList()
			for (stepsBack in 1..minOf(4, backupHist.size)) {
				loadFen(backupFen)
				history.clear()
				history.addAll(backupHist)
				repeat(stepsBack) { undo() }

				val healed = match1Or2PlyExact(occ, isWhite, ignoreMask)
				if (healed != null) {
					for (m in healed) applyMove(m.first, m.second)
					return healed.map { "${it.first}${it.second}" }
				}
			}
			// Restore if rollback couldn't find an exact clean match
			loadFen(backupFen)
			history.clear()
			history.addAll(backupHist)
		}

		// 5. Color-strict 4-ply catchup (bridges 2 missed full turns when panel was open or animating fast)
		if (baseOccMismatch in 1..14 || baseColorMismatch >= 2) {
			val match4 = search4Ply(occ, isWhite, ignoreMask, baseScore)
			if (match4 != null) {
				for (m in match4) applyMove(m.first, m.second)
				return match4.map { "${it.first}${it.second}" }
			}
		}

		// Intentionally do NOT apply speculative fallback moves — corrupted state causes permanent desync.
		return emptyList()
	}

	private fun isCastlingPair(fromSq: String, toSq: String): Boolean =
		(fromSq == "e1" && (toSq == "g1" || toSq == "c1") && board[7][4] == 'K') ||
			(fromSq == "e8" && (toSq == "g8" || toSq == "c8") && board[0][4] == 'k')

	private fun isDestColorValid(
		toSq: String,
		movedWhite: Boolean,
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
	): Boolean {
		val rc = squareToRC(toSq) ?: return true
		val idx = rc.first * 8 + rc.second
		if (idx < ignoreMask.size && ignoreMask[idx]) return true
		return occ[idx] && isWhite[idx] == movedWhite
	}

	private fun collectMismatchedSquares(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
	): HashSet<String> {
		val mismatched = HashSet<String>()
		for (i in 0 until 64) {
			if (i < ignoreMask.size && ignoreMask[i]) continue
			val r = i / 8
			val c = i % 8
			val expectedOcc = board[r][c] != '.'
			val expectedWhite = board[r][c] in 'A'..'Z'
			if (occ[i] != expectedOcc || (expectedOcc && isWhite[i] != expectedWhite)) {
				mismatched.add(rcToSquare(r, c))
			}
		}
		return mismatched
	}

	private fun search3Ply(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
		baseScore: Int,
	): List<Pair<String, String>>? {
		val savedFen = toFen()
		val savedHist = history.size
		val mismatched = collectMismatchedSquares(occ, isWhite, ignoreMask)
		if (mismatched.isEmpty()) return null

		val deadlineNs = System.nanoTime() + 90_000_000L
		val moves1 = generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }
		var bestTriple: List<Pair<String, String>>? = null
		var bestScore = Int.MAX_VALUE

		for (m1 in moves1.take(20)) {
			if (System.nanoTime() > deadlineNs) break
			if (!applyMove(m1.first, m1.second)) continue
			val fen1 = toFen()
			val hist1 = history.size
			val moves2 = generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }
			for (m2 in moves2.take(20)) {
				if (System.nanoTime() > deadlineNs) break
				if (!applyMove(m2.first, m2.second)) continue
				val fen2 = toFen()
				val hist2 = history.size
				val turn3White = turn == 'w'
				val moves3 = generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }
				for (m3 in moves3.take(20)) {
					if (!isDestColorValid(m3.second, turn3White, occ, isWhite, ignoreMask)) continue
					if (!applyMove(m3.first, m3.second)) continue
					val o = countOccMismatch(occ, ignoreMask)
					val c = countColorMismatch(occ, isWhite, ignoreMask)
					val s = occupancyScore(occ, isWhite, ignoreMask)
					restoreTemp(fen2, hist2)
					if (o == 0 && c <= 1 && s < baseScore && s < bestScore) {
						bestScore = s
						bestTriple = listOf(m1, m2, m3)
						if (s == 0) {
							restoreTemp(savedFen, savedHist)
							return bestTriple
						}
					}
				}
				restoreTemp(fen1, hist1)
			}
			restoreTemp(savedFen, savedHist)
		}
		restoreTemp(savedFen, savedHist)
		return bestTriple
	}

	private fun search4Ply(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
		baseScore: Int,
	): List<Pair<String, String>>? {
		val savedFen = toFen()
		val savedHist = history.size
		val mismatched = collectMismatchedSquares(occ, isWhite, ignoreMask)
		if (mismatched.isEmpty()) return null

		val deadlineNs = System.nanoTime() + 95_000_000L
		val moves1 = generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }
		for (m1 in moves1.take(12)) {
			if (System.nanoTime() > deadlineNs) break
			if (!applyMove(m1.first, m1.second)) continue
			val fen1 = toFen()
			val hist1 = history.size
			val moves2 = generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }
			for (m2 in moves2.take(12)) {
				if (System.nanoTime() > deadlineNs) break
				if (!applyMove(m2.first, m2.second)) continue
				val fen2 = toFen()
				val hist2 = history.size
				val moves3 = generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }
				for (m3 in moves3.take(12)) {
					if (System.nanoTime() > deadlineNs) break
					if (!applyMove(m3.first, m3.second)) continue
					val fen3 = toFen()
					val hist3 = history.size
					val turn4White = turn == 'w'
					val moves4 = generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }
					for (m4 in moves4.take(12)) {
						if (!isDestColorValid(m4.second, turn4White, occ, isWhite, ignoreMask)) continue
						if (!applyMove(m4.first, m4.second)) continue
						val o = countOccMismatch(occ, ignoreMask)
						val c = countColorMismatch(occ, isWhite, ignoreMask)
						val s = occupancyScore(occ, isWhite, ignoreMask)
						restoreTemp(fen3, hist3)
						if (o == 0 && c == 0 && s < baseScore) {
							restoreTemp(savedFen, savedHist)
							return listOf(m1, m2, m3, m4)
						}
					}
					restoreTemp(fen2, hist2)
				}
				restoreTemp(fen1, hist1)
			}
			restoreTemp(savedFen, savedHist)
		}
		restoreTemp(savedFen, savedHist)
		return null
	}

	private fun match1Or2PlyExact(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
	): List<Pair<String, String>>? {
		val savedFen = toFen()
		val savedHist = history.size
		val t1White = turn == 'w'
		var fallbackMatch: List<Pair<String, String>>? = null
		val moves1 = generateLegalMoves()
		for (m1 in moves1) {
			if (!isDestColorValid(m1.second, t1White, occ, isWhite, ignoreMask) && !isCastlingPair(m1.first, m1.second)) continue
			if (!applyMove(m1.first, m1.second)) continue
			val c = countColorMismatch(occ, isWhite, ignoreMask)
			val o = countOccMismatch(occ, ignoreMask)
			restoreTemp(savedFen, savedHist)
			if (o == 0 && c == 0) return listOf(m1)
			if (o == 0 && c == 1 && fallbackMatch == null) fallbackMatch = listOf(m1)
		}
		val mismatched = collectMismatchedSquares(occ, isWhite, ignoreMask)
		val t2White = !t1White
		for (m1 in moves1.filter { it.first in mismatched || it.second in mismatched }) {
			if (!applyMove(m1.first, m1.second)) continue
			val fen1 = toFen()
			val hist1 = history.size
			for (m2 in generateLegalMoves().filter { it.first in mismatched || it.second in mismatched }) {
				if (!isDestColorValid(m2.second, t2White, occ, isWhite, ignoreMask)) continue
				if (!applyMove(m2.first, m2.second)) continue
				val c = countColorMismatch(occ, isWhite, ignoreMask)
				val o = countOccMismatch(occ, ignoreMask)
				restoreTemp(fen1, hist1)
				if (o == 0 && c == 0) {
					restoreTemp(savedFen, savedHist)
					return listOf(m1, m2)
				}
				if (o == 0 && c == 1 && fallbackMatch == null) fallbackMatch = listOf(m1, m2)
			}
			restoreTemp(savedFen, savedHist)
		}
		return fallbackMatch
	}

	/**
	 * Live safety check before drawing an engine suggestion over the screen:
	 * ensures the source square really holds a piece of our color, and that straight pawn pushes
	 * or sliding pieces aren't blocked by real pieces visible on screen.
	 */
	fun isMoveConsistentWithScreen(
		uci: String,
		sideColor: SideColor,
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
	): Boolean {
		if (uci.length < 4 || occ.size != 64 || isWhite.size != 64) return true
		val f = squareToRC(uci.substring(0, 2)) ?: return true
		val t = squareToRC(uci.substring(2, 4)) ?: return true
		val fIdx = f.first * 8 + f.second
		val tIdx = t.first * 8 + t.second
		val expectWhite = sideColor == SideColor.WHITE

		if (fIdx < ignoreMask.size && !ignoreMask[fIdx]) {
			if (!occ[fIdx] || isWhite[fIdx] != expectWhite) return false
		}

		val moving = board[f.first][f.second]
		// Verify castling rook is still on its corner square so stale O-O / O-O-O arrows drop immediately.
		if (moving == 'K' && f.first == 7 && f.second == 4) {
			if (t.first == 7 && t.second == 6 && 63 < ignoreMask.size && !ignoreMask[63] && (!occ[63] || !isWhite[63])) return false
			if (t.first == 7 && t.second == 2 && 56 < ignoreMask.size && !ignoreMask[56] && (!occ[56] || !isWhite[56])) return false
		} else if (moving == 'k' && f.first == 0 && f.second == 4) {
			if (t.first == 0 && t.second == 6 && 7 < ignoreMask.size && !ignoreMask[7] && (!occ[7] || isWhite[7])) return false
			if (t.first == 0 && t.second == 2 && 0 < ignoreMask.size && !ignoreMask[0] && (!occ[0] || isWhite[0])) return false
		}
		if (moving == 'P' || moving == 'p') {
			val isStraightPush = f.second == t.second
			if (isStraightPush && tIdx < ignoreMask.size && !ignoreMask[tIdx] && occ[tIdx]) {
				return false
			}
			if (isStraightPush && abs(t.first - f.first) == 2) {
				val midR = (f.first + t.first) / 2
				val midIdx = midR * 8 + f.second
				if (midIdx < ignoreMask.size && !ignoreMask[midIdx] && occ[midIdx]) {
					return false
				}
			}
		}
		return true
	}

	private fun matchesStartPosition(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
	): Boolean {
		var checked = 0
		var mismatches = 0
		for (i in 0 until 64) {
			if (i < ignoreMask.size && ignoreMask[i]) continue
			checked++
			val r = i / 8
			val expOcc = r in 0..1 || r in 6..7
			if (occ[i] != expOcc || (expOcc && isWhite[i] != (r >= 6))) {
				mismatches++
				if (mismatches > 2) return false
			}
		}
		return checked >= 52
	}

	private fun restoreTemp(fen: String, histSize: Int) {
		loadFen(fen)
		while (history.size > histSize) {
			history.removeAt(history.lastIndex)
		}
	}

	fun countOccMismatch(occ: BooleanArray, ignoreMask: BooleanArray = EMPTY_IGNORE): Int {
		var mismatches = 0
		for (i in 0 until 64) {
			if (i < ignoreMask.size && ignoreMask[i]) continue
			val r = i / 8
			val c = i % 8
			val expectedOcc = board[r][c] != '.'
			if (occ[i] != expectedOcc) mismatches++
		}
		return mismatches
	}

	fun countColorMismatch(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray = EMPTY_IGNORE,
	): Int {
		var mismatches = 0
		for (i in 0 until 64) {
			if (i < ignoreMask.size && ignoreMask[i]) continue
			val r = i / 8
			val c = i % 8
			val piece = board[r][c]
			if (piece != '.' && occ[i]) {
				val expectedWhite = piece in 'A'..'Z'
				if (isWhite[i] != expectedWhite) mismatches++
			}
		}
		return mismatches
	}

	fun hasCleanScreenMatch(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray = EMPTY_IGNORE,
	): Boolean = countOccMismatch(occ, ignoreMask) == 0 && countColorMismatch(occ, isWhite, ignoreMask) <= 1

	private fun occupancyScore(
		occ: BooleanArray,
		isWhite: BooleanArray,
		ignoreMask: BooleanArray,
	): Int {
		var score = 0
		for (i in 0 until 64) {
			if (i < ignoreMask.size && ignoreMask[i]) continue
			val r = i / 8
			val c = i % 8
			val piece = board[r][c]
			val expectedOcc = piece != '.'
			if (occ[i] != expectedOcc) {
				score += 10
			} else if (expectedOcc) {
				val expectedWhite = piece in 'A'..'Z'
				if (isWhite[i] != expectedWhite) score += 4
			}
		}
		return score
	}

	private fun generateLegalMoves(): List<Pair<String, String>> {
		val result = ArrayList<Pair<String, String>>(36)
		val movingWhite = turn == 'w'
		for (fr in 0..7) {
			for (fc in 0..7) {
				val ch = board[fr][fc]
				if (!isTurnPiece(ch)) continue
				val from = rcToSquare(fr, fc)
				for (tr in 0..7) {
					for (tc in 0..7) {
						if (fr == tr && fc == tc) continue
						if (isTurnPiece(board[tr][tc])) continue
						val to = rcToSquare(tr, tc)
						if (isPseudoLegalMove(from, to) && leavesKingSafe(fr, fc, tr, tc, movingWhite)) {
							result.add(from to to)
						}
					}
				}
			}
		}
		return result
	}

	private fun leavesKingSafe(fr: Int, fc: Int, tr: Int, tc: Int, movingWhite: Boolean): Boolean {
		val moving = board[fr][fc]
		val captured = board[tr][tc]
		var epCapRow = -1
		var epCapPiece = '.'
		if ((moving == 'P' || moving == 'p') && fc != tc && captured == '.') {
			epCapRow = if (moving == 'P') tr + 1 else tr - 1
			if (epCapRow in 0..7) {
				epCapPiece = board[epCapRow][tc]
				board[epCapRow][tc] = '.'
			}
		}
		board[fr][fc] = '.'
		board[tr][tc] = moving

		var kr = -1
		var kc = -1
		val kingChar = if (movingWhite) 'K' else 'k'
		outer@ for (r in 0..7) {
			for (c in 0..7) {
				if (board[r][c] == kingChar) {
					kr = r
					kc = c
					break@outer
				}
			}
		}
		val safe = kr < 0 || !isSquareAttacked(kr, kc, !movingWhite)

		board[fr][fc] = moving
		board[tr][tc] = captured
		if (epCapRow in 0..7) board[epCapRow][tc] = epCapPiece
		return safe
	}

	private fun isSquareAttacked(tr: Int, tc: Int, byWhite: Boolean): Boolean {
		// Pawns
		val pRow = if (byWhite) tr + 1 else tr - 1
		val pawnChar = if (byWhite) 'P' else 'p'
		if (pRow in 0..7) {
			if (tc - 1 >= 0 && board[pRow][tc - 1] == pawnChar) return true
			if (tc + 1 <= 7 && board[pRow][tc + 1] == pawnChar) return true
		}
		// Knights
		val knightChar = if (byWhite) 'N' else 'n'
		for (i in 0 until 8) {
			val nr = tr + KNIGHT_DR[i]
			val nc = tc + KNIGHT_DC[i]
			if (nr in 0..7 && nc in 0..7 && board[nr][nc] == knightChar) return true
		}
		// King
		val kingChar = if (byWhite) 'K' else 'k'
		for (dr in -1..1) {
			for (dc in -1..1) {
				if (dr == 0 && dc == 0) continue
				val nr = tr + dr
				val nc = tc + dc
				if (nr in 0..7 && nc in 0..7 && board[nr][nc] == kingChar) return true
			}
		}
		// Sliding orthogonal (Rook / Queen)
		val rookChar = if (byWhite) 'R' else 'r'
		val queenChar = if (byWhite) 'Q' else 'q'
		for (d in 0 until 4) {
			var r = tr + ORTHO_DR[d]
			var c = tc + ORTHO_DC[d]
			while (r in 0..7 && c in 0..7) {
				val ch = board[r][c]
				if (ch != '.') {
					if (ch == rookChar || ch == queenChar) return true
					break
				}
				r += ORTHO_DR[d]
				c += ORTHO_DC[d]
			}
		}
		// Sliding diagonal (Bishop / Queen)
		val bishopChar = if (byWhite) 'B' else 'b'
		for (d in 0 until 4) {
			var r = tr + DIAG_DR[d]
			var c = tc + DIAG_DC[d]
			while (r in 0..7 && c in 0..7) {
				val ch = board[r][c]
				if (ch != '.') {
					if (ch == bishopChar || ch == queenChar) return true
					break
				}
				r += DIAG_DR[d]
				c += DIAG_DC[d]
			}
		}
		return false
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
					board[7][5] == '.' && board[7][6] == '.' && board[7][7] == 'R' &&
					!isSquareAttacked(7, 4, false) && !isSquareAttacked(7, 5, false) -> true
				moving == 'K' && from == "e1" && to == "c1" && 'Q' in castling &&
					board[7][1] == '.' && board[7][2] == '.' && board[7][3] == '.' && board[7][0] == 'R' &&
					!isSquareAttacked(7, 4, false) && !isSquareAttacked(7, 3, false) -> true
				moving == 'k' && from == "e8" && to == "g8" && 'k' in castling &&
					board[0][5] == '.' && board[0][6] == '.' && board[0][7] == 'r' &&
					!isSquareAttacked(0, 4, true) && !isSquareAttacked(0, 5, true) -> true
				moving == 'k' && from == "e8" && to == "c8" && 'q' in castling &&
					board[0][1] == '.' && board[0][2] == '.' && board[0][3] == '.' && board[0][0] == 'r' &&
					!isSquareAttacked(0, 4, true) && !isSquareAttacked(0, 3, true) -> true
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
		private val EMPTY_IGNORE = BooleanArray(64)
		private val KNIGHT_DR = intArrayOf(-2, -2, -1, -1, 1, 1, 2, 2)
		private val KNIGHT_DC = intArrayOf(-1, 1, -2, 2, -2, 2, -1, 1)
		private val ORTHO_DR = intArrayOf(-1, 1, 0, 0)
		private val ORTHO_DC = intArrayOf(0, 0, -1, 1)
		private val DIAG_DR = intArrayOf(-1, -1, 1, 1)
		private val DIAG_DC = intArrayOf(-1, 1, -1, 1)
	}
}
