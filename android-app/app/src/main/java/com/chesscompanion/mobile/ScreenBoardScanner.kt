package com.chesscompanion.mobile

import android.graphics.PixelFormat
import android.graphics.RectF
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Ultra-fast background 8x8 occupancy scanner fed by MediaProjection.
 *
 * Detects piece occupancy and piece color (White vs Black) inside each square by
 * comparing inner-grid pixels against each square's own corner background RGB —
 * completely immune to Chess.com/Lichess yellow last-move highlights, board themes,
 * and our own red/green outer box borders & emerald arrows.
 */
class ScreenBoardScanner(
	@Volatile private var screenWidth: Int,
	@Volatile private var screenHeight: Int,
	@Volatile private var densityDpi: Int,
	private val onOccupancyFrame: (occupied: BooleanArray, isWhitePiece: BooleanArray) -> Unit,
	private val onBoardDetected: (RectF) -> Unit,
	private val onBoundsChanged: (RectF) -> Unit = {},
	private val onBoardLost: () -> Unit = {},
) {
	private var virtualDisplay: VirtualDisplay? = null
	private var imageReader: ImageReader? = null
	private var projectionAttached: Boolean = false
	private val mainHandler = Handler(Looper.getMainLooper())
	private var workerThread: HandlerThread? = null
	private var workerHandler: Handler? = null

	@Volatile private var scanning = false
	@Volatile private var released = false
	@Volatile private var manualBounds: RectF? = null
	@Volatile private var sideColor: SideColor = SideColor.WHITE
	@Volatile private var lastSentSignature: String = ""

	private var activeBoundsCache: RectF? = null
	private var boardVisible: Boolean = false
	private var missingFrames: Int = 0
	private val occBuffer = BooleanArray(64)
	private val whiteBuffer = BooleanArray(64)
	private val sigBuilder = StringBuilder(130)

	private val scanRunnable = object : Runnable {
		override fun run() {
			if (!scanning || released) return
			processLatestFrame()
			// Fast 120ms polling when board is visible (< 1.5ms CPU per frame), light 700ms when searching.
			val nextDelay = if (boardVisible) 120L else 700L
			workerHandler?.postDelayed(this, nextDelay)
		}
	}

	private fun ensureWorker() {
		if (workerThread == null) {
			val t = HandlerThread("CCScannerThread").apply { start() }
			workerThread = t
			workerHandler = Handler(t.looper)
		}
	}

	fun setBounds(bounds: RectF?) {
		manualBounds = bounds?.let { RectF(it) }
		lastSentSignature = ""
	}

	fun setOrientation(color: SideColor) {
		sideColor = color
		lastSentSignature = ""
	}

	fun forceEmitNextFrame() {
		lastSentSignature = ""
	}

	fun attachAndStart(projection: MediaProjection) {
		ensureWorker()
		if (released) return
		if (!projectionAttached) {
			projectionAttached = true
			projection.registerCallback(
				object : MediaProjection.Callback() {
					override fun onStop() {
						release()
					}
				},
				mainHandler,
			)
			createDisplay(projection)
		}
		resume()
	}

	fun updateDisplaySize(newWidth: Int, newHeight: Int, newDpi: Int) {
		if (newWidth == screenWidth && newHeight == screenHeight && newDpi == densityDpi) return
		screenWidth = newWidth
		screenHeight = newHeight
		densityDpi = newDpi
		manualBounds = null
		activeBoundsCache = null
		lastSentSignature = ""

		val vd = virtualDisplay ?: return
		val nextW = max(360, newWidth / 2)
		val nextH = max(360, newHeight / 2)
		val nextDpi = max(120, newDpi / 2)
		workerHandler?.post {
			val oldReader = imageReader
			val nextReader = ImageReader.newInstance(nextW, nextH, PixelFormat.RGBA_8888, 2)
			imageReader = nextReader
			try {
				vd.setSurface(nextReader.surface)
				vd.resize(nextW, nextH, nextDpi)
			} catch (_: Exception) {
				// Ignore transient resize failure
			}
			oldReader?.close()
		}
	}

	fun resume() {
		ensureWorker()
		if (released || scanning) return
		scanning = true
		lastSentSignature = ""
		workerHandler?.removeCallbacks(scanRunnable)
		workerHandler?.postDelayed(scanRunnable, 200L)
	}

	fun pause() {
		scanning = false
		workerHandler?.removeCallbacks(scanRunnable)
		lastSentSignature = ""
		boardVisible = false
		missingFrames = 0
	}

	fun release() {
		released = true
		scanning = false
		workerHandler?.removeCallbacks(scanRunnable)
		val vd = virtualDisplay
		virtualDisplay = null
		val ir = imageReader
		imageReader = null
		try { vd?.release() } catch (_: Exception) {}
		try { ir?.close() } catch (_: Exception) {}
		workerThread?.quitSafely()
		workerThread = null
		workerHandler = null
		activeBoundsCache = null
		boardVisible = false
		missingFrames = 0
		projectionAttached = false
	}

	private fun createDisplay(projection: MediaProjection) {
		val w = max(360, screenWidth / 2)
		val h = max(360, screenHeight / 2)
		val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
		imageReader = reader
		virtualDisplay = projection.createVirtualDisplay(
			"ChessCompanionScanner",
			w,
			h,
			max(120, densityDpi / 2),
			DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
			reader.surface,
			null,
			workerHandler,
		)
	}

	private fun processLatestFrame() {
		val reader = imageReader ?: return
		val image = try {
			reader.acquireLatestImage()
		} catch (_: Exception) {
			null
		} ?: return

		try {
			val w = image.width
			val h = image.height
			if (w <= 0 || h <= 0) return

			val plane = image.planes[0]
			val buffer = plane.buffer
			val pixelStride = plane.pixelStride
			val rowStride = plane.rowStride

			val scaleX = screenWidth.toFloat() / w.toFloat()
			val scaleY = screenHeight.toFloat() / h.toFloat()

			val manual = manualBounds
			val activeBounds: RectF? = if (manual != null) {
				val imgManual = RectF(
					manual.left / scaleX,
					manual.top / scaleY,
					manual.right / scaleX,
					manual.bottom / scaleY,
				)
				if (hasBoardContrast(buffer, rowStride, pixelStride, w, h, imgManual)) {
					RectF(manual)
				} else {
					null
				}
			} else {
				detectBoardBounds(buffer, rowStride, pixelStride, w, h)?.let { d ->
					RectF(d.left * scaleX, d.top * scaleY, d.right * scaleX, d.bottom * scaleY)
				}
			}

			if (activeBounds == null) {
				lastSentSignature = ""
				if (boardVisible) {
					missingFrames++
					if (missingFrames >= 4) {
						boardVisible = false
						missingFrames = 0
						activeBoundsCache = null
						mainHandler.post { onBoardLost() }
					}
				}
				return
			}

			missingFrames = 0
			val prevBounds = activeBoundsCache
			val newlyDetected = !boardVisible
			if (newlyDetected) {
				boardVisible = true
				activeBoundsCache = RectF(activeBounds)
				lastSentSignature = ""
				val report = RectF(activeBounds)
				mainHandler.post { onBoardDetected(report) }
			} else if (prevBounds == null || boundsDiffer(prevBounds, activeBounds, 10f)) {
				activeBoundsCache = RectF(activeBounds)
				lastSentSignature = ""
				val report = RectF(activeBounds)
				mainHandler.post { onBoundsChanged(report) }
			}

			val imgBounds = RectF(
				activeBounds.left / scaleX,
				activeBounds.top / scaleY,
				activeBounds.right / scaleX,
				activeBounds.bottom / scaleY,
			)
			sampleBoardOccupancy(buffer, rowStride, pixelStride, w, h, imgBounds, occBuffer, whiteBuffer)

			sigBuilder.setLength(0)
			for (i in 0 until 64) {
				sigBuilder.append(
					when {
						!occBuffer[i] -> '.'
						whiteBuffer[i] -> 'W'
						else -> 'B'
					},
				)
			}
			val sig = sigBuilder.toString()
			if (newlyDetected || sig != lastSentSignature) {
				lastSentSignature = sig
				val occCopy = occBuffer.copyOf()
				val whiteCopy = whiteBuffer.copyOf()
				mainHandler.post { onOccupancyFrame(occCopy, whiteCopy) }
			}
		} catch (_: Exception) {
			// Skip transient frame acquisition errors
		} finally {
			image.close()
		}
	}

	private fun isOverlayPixel(r: Int, g: Int, b: Int): Boolean {
		// Emerald arrow/box (#10b981) or red source box (#ef4444)
		val isEmerald = g > 145 && r < 85 && b > 90 && b < 175
		val isRedBox = r > 205 && g < 110 && b < 110
		return isEmerald || isRedBox
	}

	/**
	 * Outputs occupancy & piece color in FEN square order (index 0 = a8, 63 = h1),
	 * independent of White/Black board orientation.
	 */
	private fun sampleBoardOccupancy(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		bounds: RectF,
		outOcc: BooleanArray,
		outWhite: BooleanArray,
	) {
		val cellW = bounds.width() / 8f
		val cellH = bounds.height() / 8f
		val whitePerspective = sideColor == SideColor.WHITE
		val limit = buf.limit()

		for (visRow in 0 until 8) {
			val sqTop = bounds.top + visRow * cellH
			for (visCol in 0 until 8) {
				val sqLeft = bounds.left + visCol * cellW

				// Estimate square's true background RGB from 4 inner corners (avoids outer box border & piece center).
				var bgR = 0
				var bgG = 0
				var bgB = 0
				var bgCount = 0
				val cornerFracs = floatArrayOf(0.19f, 0.81f)
				for (fy in cornerFracs) {
					val py = (sqTop + fy * cellH).toInt().coerceIn(0, h - 1)
					for (fx in cornerFracs) {
						val px = (sqLeft + fx * cellW).toInt().coerceIn(0, w - 1)
						val off = py * rowStride + px * pixelStride
						if (off >= 0 && off + 2 < limit) {
							val r = buf.get(off).toInt() and 0xFF
							val g = buf.get(off + 1).toInt() and 0xFF
							val b = buf.get(off + 2).toInt() and 0xFF
							if (!isOverlayPixel(r, g, b)) {
								bgR += r; bgG += g; bgB += b; bgCount++
							}
						}
					}
				}
				if (bgCount > 0) {
					bgR /= bgCount; bgG /= bgCount; bgB /= bgCount
				}

				// Sample a 7x7 inner grid avoiding the outer red/green box border (0.20..0.80).
				var totalSamples = 0
				var piecePixels = 0
				var pieceLumaSum = 0.0
				var minLuma = 255.0
				var maxLuma = 0.0
				var brightestPieceLuma = 0.0

				for (gy in 0..6) {
					val fy = 0.22f + gy * (0.56f / 6f)
					val py = (sqTop + fy * cellH).toInt().coerceIn(0, h - 1)
					for (gx in 0..6) {
						val fx = 0.22f + gx * (0.56f / 6f)
						val px = (sqLeft + fx * cellW).toInt().coerceIn(0, w - 1)
						val off = py * rowStride + px * pixelStride
						if (off < 0 || off + 2 >= limit) continue
						val r = buf.get(off).toInt() and 0xFF
						val g = buf.get(off + 1).toInt() and 0xFF
						val b = buf.get(off + 2).toInt() and 0xFF
						if (isOverlayPixel(r, g, b)) continue

						totalSamples++
						val luma = 0.299 * r + 0.587 * g + 0.114 * b
						if (luma < minLuma) minLuma = luma
						if (luma > maxLuma) maxLuma = luma

						val manhattan = abs(r - bgR) + abs(g - bgG) + abs(b - bgB)
						if (bgCount == 0 || manhattan > 42) {
							piecePixels++
							pieceLumaSum += luma
							if (luma > brightestPieceLuma) brightestPieceLuma = luma
						}
					}
				}

				val lumaSpread = maxLuma - minLuma
				val pieceRatio = if (totalSamples > 0) piecePixels.toDouble() / totalSamples else 0.0
				val occupied = pieceRatio >= 0.15 && lumaSpread >= 38.0
				val avgPieceLuma = if (piecePixels > 0) pieceLumaSum / piecePixels else 0.0
				// White pieces have bright inner fill (high brightest core + higher mean luma); Black pieces stay dark.
				val isWhitePiece = occupied && (brightestPieceLuma >= 210.0 || avgPieceLuma >= 145.0)

				val fenRow = if (whitePerspective) visRow else 7 - visRow
				val fenCol = if (whitePerspective) visCol else 7 - visCol
				val fenIdx = fenRow * 8 + fenCol
				outOcc[fenIdx] = occupied
				outWhite[fenIdx] = isWhitePiece
			}
		}
	}

	private fun boundsDiffer(a: RectF, b: RectF, tolerancePx: Float): Boolean =
		abs(a.left - b.left) > tolerancePx ||
			abs(a.top - b.top) > tolerancePx ||
			abs(a.right - b.right) > tolerancePx ||
			abs(a.bottom - b.bottom) > tolerancePx

	private fun lumaAt(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		x: Int,
		y: Int,
		w: Int,
		h: Int,
	): Double {
		val cx = x.coerceIn(0, w - 1)
		val cy = y.coerceIn(0, h - 1)
		val offset = cy * rowStride + cx * pixelStride
		if (offset < 0 || offset + 2 >= buf.limit()) return 0.0
		val r = buf.get(offset).toInt() and 0xFF
		val g = buf.get(offset + 1).toInt() and 0xFF
		val b = buf.get(offset + 2).toInt() and 0xFF
		return 0.299 * r + 0.587 * g + 0.114 * b
	}

	private fun hasBoardContrast(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		bounds: RectF,
	): Boolean {
		val bw = bounds.width()
		val bh = bounds.height()
		if (bw < 64f || bh < 64f) return false

		var rowHits = 0
		for (frac in floatArrayOf(0.18f, 0.5f, 0.82f)) {
			val y = (bounds.top + bh * frac).toInt()
			if (alternatingRowScore(buf, rowStride, pixelStride, w, h, y, bounds.left, bounds.right) >= 15.0) {
				rowHits++
			}
		}
		if (rowHits < 2) return false

		var colHits = 0
		for (frac in floatArrayOf(0.25f, 0.75f)) {
			val x = (bounds.left + bw * frac).toInt()
			if (alternatingColScore(buf, rowStride, pixelStride, w, h, x, bounds.top, bounds.bottom) >= 12.0) {
				colHits++
			}
		}
		return colHits >= 1
	}

	private fun detectBoardBounds(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
	): RectF? {
		val minDim = min(w, h).toFloat()
		val candidates = if (w <= h) {
			floatArrayOf(1.0f, 0.94f, 0.88f)
		} else {
			floatArrayOf(0.92f, 0.80f, 0.68f)
		}

		for (scale in candidates) {
			val size = minDim * scale
			val left = (w - size) / 2f
			val right = left + size
			val found = findVerticalBandForSpan(buf, rowStride, pixelStride, w, h, left, right, size)
			if (found != null) return found
		}
		return null
	}

	private fun findVerticalBandForSpan(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		left: Float,
		right: Float,
		size: Float,
	): RectF? {
		val stepY = max(4, (size / 64f).toInt())
		val rows = h / stepY
		var runStart = -1
		var bestStart = -1
		var bestEnd = -1
		val missAllowed = 1
		var missCount = 0

		for (i in 0 until rows) {
			val y = i * stepY
			val score = alternatingRowScore(buf, rowStride, pixelStride, w, h, y, left, right)
			if (score >= 16.0) {
				if (runStart < 0) runStart = y
				missCount = 0
				val runLen = y - runStart
				if (runLen > (bestEnd - bestStart)) {
					bestStart = runStart
					bestEnd = y
				}
			} else if (runStart >= 0) {
				missCount++
				if (missCount > missAllowed) {
					runStart = -1
					missCount = 0
				}
			}
		}

		if (bestStart < 0) return null
		val bandHeight = (bestEnd - bestStart + stepY).toFloat()
		val ratio = bandHeight / size
		if (ratio < 0.78f || ratio > 1.24f) return null

		val centerY = (bestStart + bestEnd + stepY) / 2f
		val top = (centerY - size / 2f).coerceIn(0f, max(0f, h - size))
		val candidate = RectF(left, top, right, top + size)

		var colHits = 0
		for (frac in floatArrayOf(0.25f, 0.5f, 0.75f)) {
			val x = (candidate.left + candidate.width() * frac).toInt()
			if (alternatingColScore(buf, rowStride, pixelStride, w, h, x, candidate.top, candidate.bottom) >= 13.0) {
				colHits++
			}
		}
		return if (colHits >= 2) candidate else null
	}

	private fun alternatingRowScore(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		y: Int,
		left: Float,
		right: Float,
	): Double {
		val span = right - left
		val cell = span / 8f
		var prevLuma = lumaAt(buf, rowStride, pixelStride, (left + 0.5f * cell).toInt(), y, w, h)
		var diffSum = 0.0
		var alternatingCount = 0
		var lastSign = 0
		for (col in 1 until 8) {
			val x = (left + (col + 0.5f) * cell).toInt()
			val curLuma = lumaAt(buf, rowStride, pixelStride, x, y, w, h)
			val signedDiff = curLuma - prevLuma
			val d = abs(signedDiff)
			val sign = if (signedDiff >= 0) 1 else -1
			diffSum += d
			if (d > 14.0 && (lastSign == 0 || sign != lastSign)) {
				alternatingCount++
				lastSign = sign
			}
			prevLuma = curLuma
		}
		return if (alternatingCount >= 5) diffSum / 7.0 else 0.0
	}

	private fun alternatingColScore(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		x: Int,
		top: Float,
		bottom: Float,
	): Double {
		val span = bottom - top
		val cell = span / 8f
		var prevLuma = lumaAt(buf, rowStride, pixelStride, x, (top + 0.5f * cell).toInt(), w, h)
		var diffSum = 0.0
		var alternatingCount = 0
		var lastSign = 0
		for (row in 1 until 8) {
			val y = (top + (row + 0.5f) * cell).toInt()
			val curLuma = lumaAt(buf, rowStride, pixelStride, x, y, w, h)
			val signedDiff = curLuma - prevLuma
			val d = abs(signedDiff)
			val sign = if (signedDiff >= 0) 1 else -1
			diffSum += d
			if (d > 14.0 && (lastSign == 0 || sign != lastSign)) {
				alternatingCount++
				lastSign = sign
			}
			prevLuma = curLuma
		}
		return if (alternatingCount >= 5) diffSum / 7.0 else 0.0
	}
}
