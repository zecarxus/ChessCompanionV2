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
 * High-efficiency background 8x8 board detector & tracker fed by MediaProjection.
 *
 * Key optimizations & cross-app compatibility:
 * - Runs completely on a dedicated HandlerThread with direct ByteBuffer sampling
 *   (zero Bitmap allocations and zero main-thread stutter).
 * - Uses 2D horizontal + vertical checkerboard edge detection across full-width,
 *   padded, and landscape/tablet board layouts (Chess.com, Lichess, browsers, etc.).
 * - Tracks board shifts smoothly via [onBoundsChanged] when pages scroll or layouts resize.
 * - Suppresses self-overlay contamination via [notifyOverlayUpdated] so our own red/green
 *   boxes and arrows never trigger phantom move deltas.
 * - Keeps the VirtualDisplay alive across Pause/Resume cycles (Android 14 safe).
 */
class ScreenBoardScanner(
	@Volatile private var screenWidth: Int,
	@Volatile private var screenHeight: Int,
	@Volatile private var densityDpi: Int,
	private val onDeltaDetected: (changedSquares: Set<String>) -> Unit,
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
	@Volatile private var pendingResetBaseline: Boolean = false

	private var lastFrameSquares: DoubleArray? = null
	private var activeBoundsCache: RectF? = null
	private var boardVisible: Boolean = false
	private var missingFrames: Int = 0
	private var scaledW: Int = 0
	private var scaledH: Int = 0

	private val scanRunnable = object : Runnable {
		override fun run() {
			if (!scanning || released) return
			processLatestFrame()
			val nextDelay = if (boardVisible) 350L else 900L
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
		pendingResetBaseline = true
	}

	fun setOrientation(color: SideColor) {
		sideColor = color
		pendingResetBaseline = true
	}

	/**
	 * Call whenever the overlay draws a new best move (red/green boxes or arrow) so
	 * the next captured frame refreshes the clean baseline instead of firing a false delta.
	 */
	fun notifyOverlayUpdated() {
		pendingResetBaseline = true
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
			createOrResizeDisplay(projection)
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
		pendingResetBaseline = true

		val vd = virtualDisplay ?: return
		val nextW = computeScaledWidth(newWidth)
		val nextH = computeScaledHeight(newHeight)
		val nextDpi = max(120, newDpi / 2)
		scaledW = nextW
		scaledH = nextH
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
		if (released) return
		if (scanning) return
		scanning = true
		pendingResetBaseline = true
		workerHandler?.removeCallbacks(scanRunnable)
		workerHandler?.postDelayed(scanRunnable, 450L)
	}

	fun pause() {
		scanning = false
		workerHandler?.removeCallbacks(scanRunnable)
		pendingResetBaseline = true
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
		try {
			vd?.release()
		} catch (_: Exception) {}
		try {
			ir?.close()
		} catch (_: Exception) {}
		workerThread?.quitSafely()
		workerThread = null
		workerHandler = null
		lastFrameSquares = null
		activeBoundsCache = null
		boardVisible = false
		missingFrames = 0
		projectionAttached = false
	}

	private fun createOrResizeDisplay(projection: MediaProjection) {
		val w = computeScaledWidth(screenWidth)
		val h = computeScaledHeight(screenHeight)
		scaledW = w
		scaledH = h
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

	private fun computeScaledWidth(fullW: Int): Int = max(360, fullW / 2)
	private fun computeScaledHeight(fullH: Int): Int = max(360, fullH / 2)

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
				lastFrameSquares = null
				if (boardVisible) {
					missingFrames++
					if (missingFrames >= 3) {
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
			if (!boardVisible) {
				boardVisible = true
				activeBoundsCache = RectF(activeBounds)
				pendingResetBaseline = true
				val report = RectF(activeBounds)
				mainHandler.post { onBoardDetected(report) }
			} else if (prevBounds == null || boundsDiffer(prevBounds, activeBounds, 10f)) {
				activeBoundsCache = RectF(activeBounds)
				pendingResetBaseline = true
				val report = RectF(activeBounds)
				mainHandler.post { onBoundsChanged(report) }
			}

			val imgBounds = RectF(
				activeBounds.left / scaleX,
				activeBounds.top / scaleY,
				activeBounds.right / scaleX,
				activeBounds.bottom / scaleY,
			)
			val signatures = sampleSquareSignatures(buffer, rowStride, pixelStride, w, h, imgBounds)

			val prev = lastFrameSquares
			lastFrameSquares = signatures

			if (pendingResetBaseline || prev == null) {
				pendingResetBaseline = false
				return
			}

			val changed = mutableSetOf<String>()
			for (i in 0 until 64) {
				val delta = abs(signatures[i] - prev[i])
				if (delta > 16.5) {
					changed.add(indexToSquare(i))
				}
			}

			// 2 = normal move/capture, 3 = en passant capture, 4 = castling
			if (changed.size == 2 || changed.size == 3 || changed.size == 4) {
				val snapshot = changed.toSet()
				mainHandler.post { onDeltaDetected(snapshot) }
			}
		} catch (_: Exception) {
			// Skip transient frame acquisition errors
		} finally {
			image.close()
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

	/**
	 * Verifies 2D checkerboard contrast strictly within [bounds] (both horizontal and vertical alternation).
	 */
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

	/**
	 * Samples inner center region of each square (avoiding outer borders where our red/green boxes draw).
	 */
	private fun sampleSquareSignatures(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		bounds: RectF,
	): DoubleArray {
		val sigs = DoubleArray(64)
		val cellW = bounds.width() / 8f
		val cellH = bounds.height() / 8f
		val r = max(2, (min(cellW, cellH) * 0.22f).toInt())
		val step = max(2, r / 3)
		for (row in 0 until 8) {
			val cy = (bounds.top + (row + 0.5f) * cellH).toInt()
			for (col in 0 until 8) {
				val cx = (bounds.left + (col + 0.5f) * cellW).toInt()
				var sum = 0.0
				var count = 0
				var dy = -r
				while (dy <= r) {
					var dx = -r
					while (dx <= r) {
						sum += lumaAt(buf, rowStride, pixelStride, cx + dx, cy + dy, w, h)
						count++
						dx += step
					}
					dy += step
				}
				sigs[row * 8 + col] = if (count > 0) sum / count else 0.0
			}
		}
		return sigs
	}

	/**
	 * 2D checkerboard edge detector supporting:
	 * - Full-width portrait boards (Chess.com, Lichess mobile)
	 * - Slightly padded/inset boards (mobile browsers, themed chess apps)
	 * - Centered landscape / tablet boards
	 */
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
		var missAllowed = 1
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
		// Must be roughly square (tolerate minor padding/coordinates bar)
		val ratio = bandHeight / size
		if (ratio < 0.78f || ratio > 1.24f) return null

		val centerY = (bestStart + bestEnd + stepY) / 2f
		val top = (centerY - size / 2f).coerceIn(0f, max(0f, h - size))
		val candidate = RectF(left, top, right, top + size)

		// Confirm vertical alternation so striped UI lists never false-trigger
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

	private fun indexToSquare(index: Int): String {
		val row = index / 8
		val col = index % 8
		val file = if (sideColor == SideColor.WHITE) ('a' + col) else ('h' - col)
		val rank = if (sideColor == SideColor.WHITE) (8 - row) else (row + 1)
		return "$file$rank"
	}
}
