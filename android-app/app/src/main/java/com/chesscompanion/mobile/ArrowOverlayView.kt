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
	private var opponentTurn: Boolean = false
	private var lastDrawSignature: String = ""

	// Reusable drawing state to avoid allocations inside onDraw()
	private val windowOrigin = IntArray(2)
	private val drawnRect = RectF()
	private val tmpRect = RectF()
	private val startPoint = PointF()
	private val endPoint = PointF()
	private val headPath = Path()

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
		color = Color.argb(115, 16, 185, 129)
	}

	private val fromBoxFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.FILL
		color = Color.argb(68, 239, 68, 68)
	}

	private val fromBoxStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		color = Color.rgb(239, 68, 68)
	}

	private val toBoxFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.FILL
		color = Color.argb(68, 16, 185, 129)
	}

	private val toBoxStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		color = Color.rgb(16, 185, 129)
	}

	private val boxHaloPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		color = Color.argb(140, 0, 0, 0)
	}

	fun update(
		bounds: RectF?,
		evalLines: List<EvalLine>,
		maxArrows: Int,
		perspective: SideColor,
		isHidden: Boolean,
		showGuide: Boolean = false,
		isOpponentTurn: Boolean = false,
	) {
		val deduped = if (evalLines.isEmpty() || maxArrows <= 0) {
			emptyList()
		} else {
			val seen = HashSet<String>(maxArrows)
			val list = ArrayList<EvalLine>(minOf(maxArrows, evalLines.size))
			for (line in evalLines) {
				val uci = line.moves.firstOrNull() ?: continue
				if (uci.length < 4) continue
				val sqKey = uci.substring(0, 4)
				if (seen.add(sqKey)) {
					list.add(line)
					if (list.size >= maxArrows) break
				}
			}
			list
		}

		val sigBuilder = StringBuilder(96)
		if (bounds == null) {
			sigBuilder.append("null")
		} else {
			sigBuilder.append(bounds.left.toInt()).append(',')
				.append(bounds.top.toInt()).append(',')
				.append(bounds.right.toInt()).append(',')
				.append(bounds.bottom.toInt())
		}
		sigBuilder.append('|').append(if (isHidden) '1' else '0')
			.append(if (showGuide) '1' else '0')
			.append(if (perspective == SideColor.WHITE) 'W' else 'B')
			.append(if (isOpponentTurn) 'O' else 'M')
			.append('|')
		val best = deduped.firstOrNull()
		if (best != null) {
			for (i in deduped.indices) {
				val line = deduped[i]
				val uci = line.moves.firstOrNull() ?: continue
				val alpha = (LichessClient.arrowOpacity(best, line, perspective) * 255).toInt().coerceIn(20, 255)
				sigBuilder.append(uci, 0, 4).append(':').append(i == 0).append(':').append(alpha).append(';')
			}
		}
		val sig = sigBuilder.toString()
		if (sig == lastDrawSignature) return
		lastDrawSignature = sig

		boardBounds = bounds?.let { RectF(it) }
		lines = deduped
		multiLines = maxArrows
		sideColor = perspective
		hidden = isHidden
		showGridGuide = showGuide
		opponentTurn = isOpponentTurn
		postInvalidate()
	}

	private fun fillSquareRect(uciSquare: String, bounds: RectF, out: RectF): Boolean {
		if (uciSquare.length < 2) return false
		val file = uciSquare[0] - 'a'
		val rank = uciSquare[1].digitToIntOrNull() ?: return false
		if (file !in 0..7 || rank !in 1..8) return false

		val cellW = bounds.width() / 8f
		val cellH = bounds.height() / 8f
		val col = if (sideColor == SideColor.WHITE) file else 7 - file
		val row = if (sideColor == SideColor.WHITE) 8 - rank else rank - 1
		val left = bounds.left + col * cellW
		val top = bounds.top + row * cellH
		out.set(left, top, left + cellW, top + cellH)
		return true
	}

	private fun fillSquareCenter(uciSquare: String, bounds: RectF, out: PointF): Boolean {
		if (!fillSquareRect(uciSquare, bounds, tmpRect)) return false
		out.set(tmpRect.centerX(), tmpRect.centerY())
		return true
	}

	private fun drawSquareBox(
		canvas: Canvas,
		rect: RectF,
		cellSize: Float,
		fillPaint: Paint,
		strokePaint: Paint,
	) {
		val inset = cellSize * 0.04f
		val radius = cellSize * 0.09f
		val strokeW = cellSize * 0.065f
		drawnRect.set(
			rect.left + inset,
			rect.top + inset,
			rect.right - inset,
			rect.bottom - inset,
		)
		canvas.drawRoundRect(drawnRect, radius, radius, fillPaint)
		boxHaloPaint.strokeWidth = strokeW + 2.5f
		canvas.drawRoundRect(drawnRect, radius, radius, boxHaloPaint)
		strokePaint.strokeWidth = strokeW
		canvas.drawRoundRect(drawnRect, radius, radius, strokePaint)
	}

	override fun onDraw(canvas: Canvas) {
		super.onDraw(canvas)
		val bounds = boardBounds ?: return
		if (hidden) return

		// Align physical screen coordinates (MediaProjection/Calibration) with this overlay window.
		getLocationOnScreen(windowOrigin)
		canvas.save()
		canvas.translate(-windowOrigin[0].toFloat(), -windowOrigin[1].toFloat())

		try {
			if (showGridGuide) {
				canvas.drawRect(bounds, guidePaint)
			}

			if (lines.isEmpty()) return
			val best = lines.first()
			val cellSize = bounds.width() / 8f

			// Highlight the best move with a red source box and green destination box.
			val bestUci = best.moves.firstOrNull()
			if (bestUci != null && bestUci.length >= 4) {
				if (fillSquareRect(bestUci.substring(0, 2), bounds, tmpRect)) {
					drawSquareBox(canvas, tmpRect, cellSize, fromBoxFillPaint, fromBoxStrokePaint)
				}
				if (fillSquareRect(bestUci.substring(2, 4), bounds, tmpRect)) {
					drawSquareBox(canvas, tmpRect, cellSize, toBoxFillPaint, toBoxStrokePaint)
				}
			}

			val count = minOf(multiLines, lines.size)
			for (i in count - 1 downTo 0) {
				val line = lines[i]
				val uci = line.moves.firstOrNull() ?: continue
				if (uci.length < 4) continue
				if (!fillSquareCenter(uci.substring(0, 2), bounds, startPoint)) continue
				if (!fillSquareCenter(uci.substring(2, 4), bounds, endPoint)) continue

				val isBest = i == 0
				val opacity = LichessClient.arrowOpacity(best, line, sideColor)
				val alpha = (opacity * 255).toInt().coerceIn(20, 255)

				val angle = atan2((endPoint.y - startPoint.y).toDouble(), (endPoint.x - startPoint.x).toDouble())
				val headLen = cellSize * if (isBest) 0.36f else 0.31f
				val headHalfW = cellSize * if (isBest) 0.21f else 0.17f
				val tailTrim = cellSize * 0.18f

				val cosA = cos(angle).toFloat()
				val sinA = sin(angle).toFloat()
				val sx = startPoint.x + cosA * tailTrim
				val sy = startPoint.y + sinA * tailTrim
				val bx = endPoint.x - cosA * headLen
				val by = endPoint.y - sinA * headLen

				val strokeW = cellSize * if (isBest) 0.145f else 0.105f
				haloPaint.strokeWidth = strokeW + 4f
				haloPaint.alpha = (alpha * 0.28f).toInt()
				canvas.drawLine(sx, sy, bx, by, haloPaint)

				val bestAccent = if (opponentTurn) Color.rgb(14, 165, 233) else Color.rgb(16, 185, 129)
				val arrowColor = if (isBest) bestAccent else Color.rgb(17, 24, 39)
				shaftPaint.color = arrowColor
				shaftPaint.alpha = alpha
				shaftPaint.strokeWidth = strokeW
				canvas.drawLine(sx, sy, bx, by, shaftPaint)

				val perpX = -sinA * headHalfW
				val perpY = cosA * headHalfW
				headPath.reset()
				headPath.moveTo(endPoint.x, endPoint.y)
				headPath.lineTo(bx + perpX, by + perpY)
				headPath.lineTo(bx - perpX, by - perpY)
				headPath.close()
				headPaint.color = arrowColor
				headPaint.alpha = alpha
				canvas.drawPath(headPath, headPaint)
			}
		} finally {
			canvas.restore()
		}
	}

	companion object {
		private fun squareCenter(uciSquare: String, bounds: RectF, perspective: SideColor): PointF? {
			if (uciSquare.length < 2) return null
			val file = uciSquare[0] - 'a'
			val rank = uciSquare[1].digitToIntOrNull() ?: return null
			if (file !in 0..7 || rank !in 1..8) return null
			val cellW = bounds.width() / 8f
			val cellH = bounds.height() / 8f
			val col = if (perspective == SideColor.WHITE) file else 7 - file
			val row = if (perspective == SideColor.WHITE) 8 - rank else rank - 1
			return PointF(
				bounds.left + (col + 0.5f) * cellW,
				bounds.top + (row + 0.5f) * cellH,
			)
		}

		fun computeScreenArrows(
			bounds: RectF?,
			lines: List<EvalLine>,
			maxArrows: Int,
			perspective: SideColor,
		): List<ScreenBoardScanner.ArrowSegment> {
			if (bounds == null || lines.isEmpty()) return emptyList()
			val cellSize = bounds.width() / 8f
			val count = minOf(maxArrows, lines.size)
			val seen = HashSet<String>(count)
			val result = ArrayList<ScreenBoardScanner.ArrowSegment>(count)
			for (i in lines.indices) {
				val uci = lines[i].moves.firstOrNull() ?: continue
				if (uci.length < 4) continue
				if (!seen.add(uci.substring(0, 4))) continue
				val start = squareCenter(uci.substring(0, 2), bounds, perspective) ?: continue
				val end = squareCenter(uci.substring(2, 4), bounds, perspective) ?: continue
				val isBest = result.isEmpty()
				val angle = atan2((end.y - start.y).toDouble(), (end.x - start.x).toDouble())
				val headLen = cellSize * if (isBest) 0.36f else 0.31f
				val headHalfW = cellSize * if (isBest) 0.21f else 0.17f
				val tailTrim = cellSize * 0.18f
				val strokeW = cellSize * if (isBest) 0.145f else 0.105f

				val cosA = cos(angle).toFloat()
				val sinA = sin(angle).toFloat()
				val sx = start.x + cosA * tailTrim
				val sy = start.y + sinA * tailTrim
				val bx = end.x - cosA * headLen
				val by = end.y - sinA * headLen
				val perpX = -sinA * headHalfW
				val perpY = cosA * headHalfW

				result.add(
					ScreenBoardScanner.ArrowSegment(
						sx = sx,
						sy = sy,
						bx = bx,
						by = by,
						ex = end.x,
						ey = end.y,
						halfStroke = (strokeW + 4f) * 0.5f,
						h1x = bx + perpX,
						h1y = by + perpY,
						h2x = bx - perpX,
						h2y = by - perpY,
					),
				)
				if (result.size >= count) break
			}
			return result
		}
	}
}
