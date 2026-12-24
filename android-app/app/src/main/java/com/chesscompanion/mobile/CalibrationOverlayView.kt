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
 * box directly over the native Chess.com or Lichess Android app screen.
 */
class CalibrationOverlayView(
	context: Context,
	initialBounds: RectF,
	private val onConfirm: (RectF) -> Unit,
	private val onCancel: () -> Unit,
) : View(context) {

	private val boardRect = RectF(initialBounds)
	private var dragMode = 0 // 0=none, 1=move, 2=resize-br
	private var lastX = 0f
	private var lastY = 0f

	private val dimPaint = Paint().apply {
		color = Color.argb(120, 0, 0, 0)
	}
	private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeWidth = 5f
		color = Color.rgb(16, 185, 129)
	}
	private val gridPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		style = Paint.Style.STROKE
		strokeWidth = 2f
		color = Color.argb(150, 255, 255, 255)
	}
	private val handlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		color = Color.rgb(16, 185, 129)
	}
	private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
		color = Color.WHITE
		textSize = 40f
		textAlign = Paint.Align.CENTER
	}
	private val btnBgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
	private val confirmBtn = RectF()
	private val cancelBtn = RectF()

	override fun onDraw(canvas: Canvas) {
		super.onDraw(canvas)
		val w = width.toFloat()
		val h = height.toFloat()

		// Dim outside the board frame
		canvas.drawRect(0f, 0f, w, boardRect.top, dimPaint)
		canvas.drawRect(0f, boardRect.bottom, w, h, dimPaint)
		canvas.drawRect(0f, boardRect.top, boardRect.left, boardRect.bottom, dimPaint)
		canvas.drawRect(boardRect.right, boardRect.top, w, boardRect.bottom, dimPaint)

		// 8x8 grid
		val cell = boardRect.width() / 8f
		for (i in 1..7) {
			val x = boardRect.left + i * cell
			val y = boardRect.top + i * cell
			canvas.drawLine(x, boardRect.top, x, boardRect.bottom, gridPaint)
			canvas.drawLine(boardRect.left, y, boardRect.right, y, gridPaint)
		}
		canvas.drawRect(boardRect, borderPaint)

		// Resize handle (bottom-right)
		canvas.drawCircle(boardRect.right, boardRect.bottom, 26f, handlePaint)

		// Instructions
		val labelY = max(90f, boardRect.top - 40f)
		canvas.drawText("Align grid over board (drag or resize corner)", w / 2f, labelY, textPaint)

		// Action buttons below board
		val btnTop = min(h - 150f, boardRect.bottom + 40f)
		cancelBtn.set(w / 2f - 280f, btnTop, w / 2f - 20f, btnTop + 100f)
		confirmBtn.set(w / 2f + 20f, btnTop, w / 2f + 280f, btnTop + 100f)

		btnBgPaint.color = Color.rgb(38, 42, 48)
		canvas.drawRoundRect(cancelBtn, 20f, 20f, btnBgPaint)
		btnBgPaint.color = Color.rgb(16, 185, 129)
		canvas.drawRoundRect(confirmBtn, 20f, 20f, btnBgPaint)

		textPaint.color = Color.WHITE
		canvas.drawText("Cancel", cancelBtn.centerX(), cancelBtn.centerY() + 14f, textPaint)
		textPaint.color = Color.rgb(11, 13, 16)
		canvas.drawText("Save", confirmBtn.centerX(), confirmBtn.centerY() + 14f, textPaint)
		textPaint.color = Color.WHITE
	}

	@SuppressLint("ClickableViewAccessibility")
	override fun onTouchEvent(event: MotionEvent): Boolean {
		val x = event.x
		val y = event.y

		when (event.action) {
			MotionEvent.ACTION_DOWN -> {
				if (confirmBtn.contains(x, y)) {
					onConfirm(RectF(boardRect))
					return true
				}
				if (cancelBtn.contains(x, y)) {
					onCancel()
					return true
				}
				lastX = x
				lastY = y
				dragMode = if (abs(x - boardRect.right) < 60f && abs(y - boardRect.bottom) < 60f) {
					2
				} else if (boardRect.contains(x, y)) {
					1
				} else {
					0
				}
				return true
			}
			MotionEvent.ACTION_MOVE -> {
				val dx = x - lastX
				val dy = y - lastY
				if (dragMode == 1) {
					boardRect.offset(dx, dy)
					clampBounds()
					invalidate()
				} else if (dragMode == 2) {
					val size = max(240f, min(width.toFloat() - boardRect.left, boardRect.width() + (dx + dy) / 2f))
					boardRect.right = boardRect.left + size
					boardRect.bottom = boardRect.top + size
					clampBounds()
					invalidate()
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

	private fun clampBounds() {
		val size = boardRect.width()
		val clampedLeft = boardRect.left.coerceIn(0f, max(0f, width - size))
		val clampedTop = boardRect.top.coerceIn(0f, max(0f, height - size))
		boardRect.set(clampedLeft, clampedTop, clampedLeft + size, clampedTop + size)
	}
}
