package com.chesscompanion.mobile

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.view.MotionEvent
import android.view.View
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Interactive 8x8 alignment frame allowing users to drag or resize the board capture
 * box from any corner directly over any chess app or website.
 */
class CalibrationOverlayView(
	context: Context,
	initialBounds: RectF,
	private val onConfirm: (RectF) -> Unit,
	private val onAuto: () -> Unit,
	private val onCancel: () -> Unit,
) : View(context) {

	private val density = context.resources.displayMetrics.density
	private fun dp(v: Float): Float = v * density

	private val boardRect = RectF(initialBounds)
	private val windowOrigin = IntArray(2)
	private var dragMode = 0 // 0=none, 1=move, 2=br, 3=tl, 4=tr, 5=bl
	private var lastX = 0f
	private var lastY = 0f

	private val dimPaint = Paint().apply {
		color = Color.argb(128, 0, 0, 0)
	}
	private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeWidth = dp(2.2f)
		color = Color.rgb(16, 185, 129)
	}
	private val gridPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeWidth = dp(1f)
		color = Color.argb(155, 255, 255, 255)
	}
	private val handlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		color = Color.rgb(16, 185, 129)
	}
	private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		color = Color.WHITE
		textSize = dp(14f)
		textAlign = Paint.Align.CENTER
	}
	private val btnBgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
	private val confirmBtn = RectF()
	private val autoBtn = RectF()
	private val cancelBtn = RectF()
	private val minSize = dp(120f)
	private val handleRadius = dp(9f)
	private val handleHitSlop = dp(28f)

	override fun onDraw(canvas: Canvas) {
		super.onDraw(canvas)
		getLocationOnScreen(windowOrigin)
		val ox = windowOrigin[0].toFloat()
		val oy = windowOrigin[1].toFloat()
		val screenW = width.toFloat() + ox
		val screenH = height.toFloat() + oy

		canvas.save()
		canvas.translate(-ox, -oy)
		try {
			// Dim outside the board frame
			canvas.drawRect(0f, 0f, screenW, boardRect.top, dimPaint)
			canvas.drawRect(0f, boardRect.bottom, screenW, screenH, dimPaint)
			canvas.drawRect(0f, boardRect.top, boardRect.left, boardRect.bottom, dimPaint)
			canvas.drawRect(boardRect.right, boardRect.top, screenW, boardRect.bottom, dimPaint)

			// 8x8 grid
			val cell = boardRect.width() / 8f
			for (i in 1..7) {
				val x = boardRect.left + i * cell
				val y = boardRect.top + i * cell
				canvas.drawLine(x, boardRect.top, x, boardRect.bottom, gridPaint)
				canvas.drawLine(boardRect.left, y, boardRect.right, y, gridPaint)
			}
			canvas.drawRect(boardRect, borderPaint)

			// 4 corner resize handles
			canvas.drawCircle(boardRect.left, boardRect.top, handleRadius, handlePaint)
			canvas.drawCircle(boardRect.right, boardRect.top, handleRadius, handlePaint)
			canvas.drawCircle(boardRect.left, boardRect.bottom, handleRadius, handlePaint)
			canvas.drawCircle(boardRect.right, boardRect.bottom, handleRadius, handlePaint)

			// Instructions
			val labelY = max(dp(44f), boardRect.top - dp(16f))
			canvas.drawText("Drag to move · pull any corner to fit board", screenW / 2f, labelY, textPaint)

			// Action buttons below (or above if near bottom edge)
			val btnW = dp(92f)
			val btnH = dp(42f)
			val gap = dp(10f)
			val totalW = btnW * 3 + gap * 2
			val preferBelow = boardRect.bottom + dp(18f) + btnH <= screenH - dp(18f)
			val btnTop = if (preferBelow) {
				boardRect.bottom + dp(18f)
			} else {
				max(dp(56f), boardRect.top - dp(18f) - btnH)
			}
			val startX = screenW / 2f - totalW / 2f
			cancelBtn.set(startX, btnTop, startX + btnW, btnTop + btnH)
			autoBtn.set(startX + btnW + gap, btnTop, startX + btnW * 2 + gap, btnTop + btnH)
			confirmBtn.set(startX + btnW * 2 + gap * 2, btnTop, startX + totalW, btnTop + btnH)

			btnBgPaint.color = Color.rgb(38, 42, 48)
			canvas.drawRoundRect(cancelBtn, dp(10f), dp(10f), btnBgPaint)
			btnBgPaint.color = Color.rgb(55, 65, 81)
			canvas.drawRoundRect(autoBtn, dp(10f), dp(10f), btnBgPaint)
			btnBgPaint.color = Color.rgb(16, 185, 129)
			canvas.drawRoundRect(confirmBtn, dp(10f), dp(10f), btnBgPaint)

			val textBaselineOffset = dp(5f)
			textPaint.color = Color.WHITE
			canvas.drawText("Cancel", cancelBtn.centerX(), cancelBtn.centerY() + textBaselineOffset, textPaint)
			canvas.drawText("Auto", autoBtn.centerX(), autoBtn.centerY() + textBaselineOffset, textPaint)
			textPaint.color = Color.rgb(11, 13, 16)
			canvas.drawText("Save", confirmBtn.centerX(), confirmBtn.centerY() + textBaselineOffset, textPaint)
			textPaint.color = Color.WHITE
		} finally {
			canvas.restore()
		}
	}

	@SuppressLint("ClickableViewAccessibility")
	override fun onTouchEvent(event: MotionEvent): Boolean {
		val x = event.rawX
		val y = event.rawY
		val maxW = (width + windowOrigin[0]).toFloat()
		val maxH = (height + windowOrigin[1]).toFloat()

		when (event.action) {
			MotionEvent.ACTION_DOWN -> {
				if (confirmBtn.contains(x, y)) {
					onConfirm(RectF(boardRect))
					return true
				}
				if (autoBtn.contains(x, y)) {
					onAuto()
					return true
				}
				if (cancelBtn.contains(x, y)) {
					onCancel()
					return true
				}
				lastX = x
				lastY = y
				dragMode = when {
					near(x, y, boardRect.right, boardRect.bottom) -> 2
					near(x, y, boardRect.left, boardRect.top) -> 3
					near(x, y, boardRect.right, boardRect.top) -> 4
					near(x, y, boardRect.left, boardRect.bottom) -> 5
					boardRect.contains(x, y) -> 1
					else -> 0
				}
				return true
			}
			MotionEvent.ACTION_MOVE -> {
				val dx = x - lastX
				val dy = y - lastY
				val delta = (dx + dy) / 2f
				when (dragMode) {
					1 -> {
						boardRect.offset(dx, dy)
						clampBounds(maxW, maxH)
						invalidate()
					}
					2 -> { // bottom-right
						val size = (boardRect.width() + delta).coerceIn(minSize, min(maxW - boardRect.left, maxH - boardRect.top))
						boardRect.right = boardRect.left + size
						boardRect.bottom = boardRect.top + size
						invalidate()
					}
					3 -> { // top-left
						val size = (boardRect.width() - delta).coerceIn(minSize, min(boardRect.right, boardRect.bottom))
						boardRect.left = boardRect.right - size
						boardRect.top = boardRect.bottom - size
						invalidate()
					}
					4 -> { // top-right
						val d = (dx - dy) / 2f
						val size = (boardRect.width() + d).coerceIn(minSize, min(maxW - boardRect.left, boardRect.bottom))
						boardRect.right = boardRect.left + size
						boardRect.top = boardRect.bottom - size
						invalidate()
					}
					5 -> { // bottom-left
						val d = (-dx + dy) / 2f
						val size = (boardRect.width() + d).coerceIn(minSize, min(boardRect.right, maxH - boardRect.top))
						boardRect.left = boardRect.right - size
						boardRect.bottom = boardRect.top + size
						invalidate()
					}
				}
				lastX = x
				lastY = y
				return true
			}
			MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
				dragMode = 0
				return true
			}
		}
		return super.onTouchEvent(event)
	}

	private fun near(x: Float, y: Float, cx: Float, cy: Float): Boolean =
		abs(x - cx) < handleHitSlop && abs(y - cy) < handleHitSlop

	private fun clampBounds(maxW: Float, maxH: Float) {
		val size = boardRect.width().coerceAtMost(min(maxW, maxH))
		val clampedLeft = boardRect.left.coerceIn(0f, max(0f, maxW - size))
		val clampedTop = boardRect.top.coerceIn(0f, max(0f, maxH - size))
		boardRect.set(clampedLeft, clampedTop, clampedLeft + size, clampedTop + size)
	}
}
