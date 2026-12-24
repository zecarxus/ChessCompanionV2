package com.chesscompanion.mobile

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PointF
import android.graphics.RectF
import android.view.View
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin

class ArrowOverlayView(context: Context) : View(context) {
	private var boardBounds: RectF? = null
	private var lines: List<EvalLine> = emptyList()
	private var multiLines: Int = 3
	private var sideColor: SideColor = SideColor.WHITE
	private var hidden: Boolean = false
	private var showGridGuide: Boolean = false

	private val haloPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeCap = Paint.Cap.ROUND
		color = Color.WHITE
	}

	private val shaftPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeCap = Paint.Cap.ROUND
	}

	private val headPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.FILL
	}

	private val guidePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeWidth = 3f
		color = Color.argb(110, 16, 185, 129)
	}

	fun update(
		bounds: RectF?,
		evalLines: List<EvalLine>,
		maxArrows: Int,
		perspective: SideColor,
		isHidden: Boolean,
		showGuide: Boolean = false,
	) {
		boardBounds = bounds
		lines = evalLines
		multiLines = maxArrows
		sideColor = perspective
		hidden = isHidden
		showGridGuide = showGuide
		postInvalidate()
	}

	private fun squareCenter(uciSquare: String, bounds: RectF): PointF? {
		if (uciSquare.length < 2) return null
		val file = uciSquare[0] - 'a'
		val rank = uciSquare[1].digitToIntOrNull() ?: return null
		if (file !in 0..7 || rank !in 1..8) return null

		val cellW = bounds.width() / 8f
		val cellH = bounds.height() / 8f
		val col = if (sideColor == SideColor.WHITE) file else 7 - file
		val row = if (sideColor == SideColor.WHITE) 8 - rank else rank - 1
		return PointF(
			bounds.left + (col + 0.5f) * cellW,
			bounds.top + (row + 0.5f) * cellH,
		)
	}

	override fun onDraw(canvas: Canvas) {
		super.onDraw(canvas)
		val bounds = boardBounds ?: return
		if (hidden) return

		if (showGridGuide) {
			canvas.drawRect(bounds, guidePaint)
		}

		if (lines.isEmpty()) return
		val best = lines.first()
		val cellSize = bounds.width() / 8f
		val toDraw = lines.take(multiLines).reversed()

		for ((revIdx, line) in toDraw.withIndex()) {
			val uci = line.moves.firstOrNull() ?: continue
			if (uci.length < 4) continue
			val start = squareCenter(uci.substring(0, 2), bounds) ?: continue
			val end = squareCenter(uci.substring(2, 4), bounds) ?: continue

			val isBest = revIdx == toDraw.lastIndex
			val opacity = LichessClient.arrowOpacity(best, line, sideColor)
			val alpha = (opacity * 255).toInt().coerceIn(20, 255)

			val angle = atan2((end.y - start.y).toDouble(), (end.x - start.x).toDouble())
			val headLen = cellSize * if (isBest) 0.38f else 0.32f
			val headHalfW = cellSize * if (isBest) 0.22f else 0.18f
			val tailTrim = cellSize * 0.18f

			val sx = start.x + (cos(angle) * tailTrim).toFloat()
			val sy = start.y + (sin(angle) * tailTrim).toFloat()
			val bx = end.x - (cos(angle) * headLen).toFloat()
			val by = end.y - (sin(angle) * headLen).toFloat()

			val strokeW = cellSize * if (isBest) 0.16f else 0.12f
			haloPaint.strokeWidth = strokeW + 6f
			haloPaint.alpha = (alpha * 0.45f).toInt()
			canvas.drawLine(sx, sy, bx, by, haloPaint)

			val arrowColor = if (isBest) Color.rgb(16, 185, 129) else Color.rgb(17, 24, 39)
			shaftPaint.color = arrowColor
			shaftPaint.alpha = alpha
			shaftPaint.strokeWidth = strokeW
			canvas.drawLine(sx, sy, bx, by, shaftPaint)

			val perpX = (-sin(angle) * headHalfW).toFloat()
			val perpY = (cos(angle) * headHalfW).toFloat()
			val headPath = Path().apply {
				moveTo(end.x, end.y)
				lineTo(bx + perpX, by + perpY)
				lineTo(bx - perpX, by - perpY)
				close()
			}
			headPaint.color = arrowColor
			headPaint.alpha = alpha
			canvas.drawPath(headPath, headPaint)
		}
	}
}
