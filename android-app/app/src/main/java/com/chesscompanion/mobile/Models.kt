package com.chesscompanion.mobile

import android.graphics.RectF

enum class GameMode(val label: String) {
	STANDARD("Standard"),
	FEN("FEN"),
}

enum class EngineMode(val label: String) {
	SINGLE("Single"),
	ASM("ASM"),
}

enum class SideColor(val label: String) {
	WHITE("White"),
	BLACK("Black"),
}

enum class TurnFilter(val label: String) {
	BOTH("Both"),
	MINE("Mine"),
}

data class EvalLine(
	val multiPv: Int,
	val moves: List<String>,
	val cp: Int?,
	val mate: Int?,
	val evaluation: String,
)

data class EvalResult(
	val fen: String,
	val depth: Int,
	val evaluation: String,
	val bestMove: String,
	val source: String,
	val lines: List<EvalLine>,
	val tag: Int = 0,
)

data class OverlaySettings(
	var gameMode: GameMode = GameMode.STANDARD,
	var engineMode: EngineMode = EngineMode.SINGLE,
	var sideColor: SideColor = SideColor.WHITE,
	var turnFilter: TurnFilter = TurnFilter.BOTH,
	var multiLines: Int = 3,
	var maxDepth: Int = -1, // -1 means infinite
	var arrowsHidden: Boolean = false,
	var boardBounds: RectF? = null,
	var hasManualBounds: Boolean = false,
)
