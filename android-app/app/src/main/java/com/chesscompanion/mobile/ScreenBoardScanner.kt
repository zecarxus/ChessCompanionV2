package com.chesscompanion.mobile

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.RectF
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.os.Handler
import android.os.Looper
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Lightweight 8x8 board tracker synchronized with screen frames from MediaProjection.
 * Auto-detects board bounds using alternating square contrast and tracks move deltas
 * from the current board position (start position or user-synced FEN).
 */
class ScreenBoardScanner(
	private val screenWidth: Int,
	private val screenHeight: Int,
	private val densityDpi: Int,
	private val onDeltaDetected: (changedSquares: Set<String>) -> Unit,
	private val onBoardDetected: (RectF) -> Unit,
	private val onBoardLost: () -> Unit = {},
) {
	private var virtualDisplay: VirtualDisplay? = null
	private var imageReader: ImageReader? = null
	private val mainHandler = Handler(Looper.getMainLooper())
	private var scanning = false
	private var manualBounds: RectF? = null
	private var lastFrameSquares: DoubleArray? = null
	private var sideColor: SideColor = SideColor.WHITE
	private var boardVisible: Boolean = false
	private var missingFrames: Int = 0

	private val scanRunnable = object : Runnable {
		override fun run() {
			if (!scanning) return
			processLatestFrame()
			mainHandler.postDelayed(this, 600)
		}
	}

	fun setBounds(bounds: RectF?) {
		manualBounds = bounds?.let { RectF(it) }
		lastFrameSquares = null
	}

	fun setOrientation(color: SideColor) {
		sideColor = color
		lastFrameSquares = null
	}

	fun start(projection: MediaProjection) {
		stop()
		scanning = true

		projection.registerCallback(
			object : MediaProjection.Callback() {
				override fun onStop() {
					stop()
				}
			},
			mainHandler,
		)

		val scaledW = max(360, screenWidth / 2)
		val scaledH = max(640, screenHeight / 2)
		imageReader = ImageReader.newInstance(scaledW, scaledH, PixelFormat.RGBA_8888, 2)
		virtualDisplay = projection.createVirtualDisplay(
			"ChessCompanionScanner",
			scaledW,
			scaledH,
			densityDpi / 2,
			DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
			imageReader?.surface,
			null,
			mainHandler,
		)
		mainHandler.postDelayed(scanRunnable, 800)
	}

	fun stop() {
		scanning = false
		mainHandler.removeCallbacks(scanRunnable)
		virtualDisplay?.release()
		virtualDisplay = null
		imageReader?.close()
		imageReader = null
		lastFrameSquares = null
		boardVisible = false
		missingFrames = 0
	}

	private fun processLatestFrame() {
		val reader = imageReader ?: return
		val image = reader.acquireLatestImage() ?: return
		try {
			val plane = image.planes[0]
			val buffer = plane.buffer
			val pixelStride = plane.pixelStride
			val rowStride = plane.rowStride
			val rowPadding = rowStride - pixelStride * image.width
			val bmp = Bitmap.createBitmap(
				image.width + rowPadding / pixelStride,
				image.height,
				Bitmap.Config.ARGB_8888,
			)
			bmp.copyPixelsFromBuffer(buffer)

			val scaleX = screenWidth.toFloat() / image.width.toFloat()
			val scaleY = screenHeight.toFloat() / image.height.toFloat()

			val detectedBounds = detectBoardBounds(bmp)
			val activeBounds = when {
				manualBounds != null -> {
					val imgManual = RectF(
						manualBounds!!.left / scaleX,
						manualBounds!!.top / scaleY,
						manualBounds!!.right / scaleX,
						manualBounds!!.bottom / scaleY,
					)
					val stillBoard = hasBoardContrast(bmp, imgManual)
					if (stillBoard) manualBounds else null
				}
				detectedBounds != null -> RectF(
					detectedBounds.left * scaleX,
					detectedBounds.top * scaleY,
					detectedBounds.right * scaleX,
					detectedBounds.bottom * scaleY,
				)
				else -> null
			}

			if (activeBounds == null) {
				bmp.recycle()
				lastFrameSquares = null
				if (boardVisible) {
					missingFrames++
					if (missingFrames >= 3) {
						boardVisible = false
						missingFrames = 0
						onBoardLost()
					}
				}
				return
			}

			missingFrames = 0
			if (!boardVisible) {
				boardVisible = true
				onBoardDetected(activeBounds)
			}

			val imgBounds = RectF(
				activeBounds.left / scaleX,
				activeBounds.top / scaleY,
				activeBounds.right / scaleX,
				activeBounds.bottom / scaleY,
			)
			val signatures = sampleSquareSignatures(bmp, imgBounds)
			bmp.recycle()

			val prev = lastFrameSquares
			lastFrameSquares = signatures
			if (prev == null) return

			val changed = mutableSetOf<String>()
			for (i in 0 until 64) {
				val delta = abs(signatures[i] - prev[i])
				if (delta > 16.0) {
					changed.add(indexToSquare(i))
				}
			}

			// 2 changed squares = normal move / capture; 4 changed squares = castling
			if (changed.size == 2 || changed.size == 4) {
				onDeltaDetected(changed)
			}
		} catch (_: Exception) {
			// Skip transient frame acquisition errors
		} finally {
			image.close()
		}
	}

	private fun hasBoardContrast(bmp: Bitmap, bounds: RectF): Boolean {
		val sampleRows = listOf(0.2f, 0.5f, 0.8f)
		var hits = 0
		for (frac in sampleRows) {
			val y = (bounds.top + bounds.height() * frac).toInt().coerceIn(0, bmp.height - 1)
			val score = alternatingRowScore(bmp, y, bmp.width)
			if (score >= 16.0) hits++
		}
		return hits >= 2
	}

	private fun sampleSquareSignatures(bmp: Bitmap, bounds: RectF): DoubleArray {
		val sigs = DoubleArray(64)
		val cellW = bounds.width() / 8f
		val cellH = bounds.height() / 8f
		for (row in 0 until 8) {
			for (col in 0 until 8) {
				val cx = (bounds.left + (col + 0.5f) * cellW).toInt().coerceIn(0, bmp.width - 1)
				val cy = (bounds.top + (row + 0.5f) * cellH).toInt().coerceIn(0, bmp.height - 1)
				val r = max(2, (min(cellW, cellH) * 0.24f).toInt())
				var sum = 0.0
				var count = 0
				for (dy in -r..r step 2) {
					val py = (cy + dy).coerceIn(0, bmp.height - 1)
					for (dx in -r..r step 2) {
						val px = (cx + dx).coerceIn(0, bmp.width - 1)
						val p = bmp.getPixel(px, py)
						val luma = 0.299 * Color.red(p) + 0.587 * Color.green(p) + 0.114 * Color.blue(p)
						sum += luma
						count++
					}
				}
				sigs[row * 8 + col] = if (count > 0) sum / count else 0.0
			}
		}
		return sigs
	}

	/**
	 * Heuristic full-width square board detector suitable for portrait mobile chess apps
	 * (Chess.com, Lichess, etc.). Users can fine-tune using CalibrationOverlayView.
	 */
	private fun detectBoardBounds(bmp: Bitmap): RectF? {
		val w = bmp.width
		val h = bmp.height
		val boardSize = w.toFloat()
		var bestY = -1
		var bestScore = 0.0

		var y = (h * 0.12f).toInt()
		val maxY = (h * 0.55f).toInt()
		while (y < maxY) {
			val score = alternatingRowScore(bmp, y, w)
			if (score > bestScore) {
				bestScore = score
				bestY = y
			}
			y += 12
		}

		if (bestY < 0 || bestScore < 18.0) return null
		val top = (bestY - boardSize / 2f).coerceIn(0f, max(0f, h - boardSize))
		return RectF(0f, top, boardSize, top + boardSize)
	}

	private fun alternatingRowScore(bmp: Bitmap, y: Int, w: Int): Double {
		val cell = w / 8f
		val lumas = DoubleArray(8)
		for (col in 0 until 8) {
			val x = ((col + 0.5f) * cell).toInt().coerceIn(0, w - 1)
			val p = bmp.getPixel(x, y.coerceIn(0, bmp.height - 1))
			lumas[col] = 0.299 * Color.red(p) + 0.587 * Color.green(p) + 0.114 * Color.blue(p)
		}
		var diffSum = 0.0
		var alternatingCount = 0
		for (i in 0 until 7) {
			val d = abs(lumas[i + 1] - lumas[i])
			diffSum += d
			if (d > 15.0) alternatingCount++
		}
		return if (alternatingCount >= 5) diffSum / 7.0 else 0.0
	}

	private fun indexToSquare(index: Int): String {
		val row = index / 8
		val col = index % 8
		val file = if (sideColor == SideColor.WHITE) ('a' + col) else ('h' - col)
		val rank = if (sideColor == SideColor.WHITE) (8 - row) else (row + 1)
		return "$file$rank"
	}
}
