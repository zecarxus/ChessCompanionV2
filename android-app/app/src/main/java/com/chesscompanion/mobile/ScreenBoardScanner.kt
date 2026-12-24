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
	private val onOccupancyFrame: (occupied: BooleanArray, isWhitePiece: BooleanArray, ignoreMask: BooleanArray) -> Unit,
	private val onBoardDetected: (RectF) -> Unit,
	private val onBoundsChanged: (RectF) -> Unit = {},
	private val onBoardLost: () -> Unit = {},
	private val onOrientationDetected: (SideColor) -> Unit = {},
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
	private var pendingSignature: String = ""
	private var pendingStableCount: Int = 0
	@Volatile private var bubbleScreenRect: RectF? = null
	@Volatile private var panelScreenRect: RectF? = null
	@Volatile private var ignoreNextUntilMs: Long = 0L

	private var activeBoundsCache: RectF? = null
	private var boardVisible: Boolean = false
	private var missingFrames: Int = 0
	private var lastAutoSide: SideColor? = null
	private val occBuffer = BooleanArray(64)
	private val whiteBuffer = BooleanArray(64)
	private val ignoreBuffer = BooleanArray(64)
	private val sigBuilder = StringBuilder(130)

	private val scanRunnable = object : Runnable {
		override fun run() {
			if (!scanning || released) return
			processLatestFrame()
			// Fast 65ms polling with 2-frame stability (~130ms) eliminates mid-slide ghosts while staying super snappy.
			val nextDelay = if (boardVisible) 65L else 550L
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
		pendingSignature = ""
		pendingStableCount = 0
	}

	fun resetAutoOrientation() {
		lastAutoSide = null
	}

	/**
	 * Tells the scanner where our own floating bubble / control panel sit on screen so it
	 * never reads our own UI as chess pieces or board edges.
	 */
	fun setOverlayExclusionRects(bubbleRect: RectF?, panelRect: RectF?, settleDelayMs: Long = 0L) {
		bubbleScreenRect = bubbleRect?.let { RectF(it) }
		panelScreenRect = panelRect?.let { RectF(it) }
		if (settleDelayMs > 0L) {
			ignoreNextUntilMs = android.os.SystemClock.uptimeMillis() + settleDelayMs
			lastSentSignature = ""
			pendingSignature = ""
			pendingStableCount = 0
		}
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
		workerHandler?.postDelayed(scanRunnable, 150L)
	}

	fun pause() {
		scanning = false
		workerHandler?.removeCallbacks(scanRunnable)
		lastSentSignature = ""
		pendingSignature = ""
		pendingStableCount = 0
		lastAutoSide = null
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
			val now = android.os.SystemClock.uptimeMillis()
			if (now < ignoreNextUntilMs) return

			val w = image.width
			val h = image.height
			if (w <= 0 || h <= 0) return

			// If our own control panel is currently open and overlaps the cached board,
			// freeze board tracking & occupancy updates completely so tapping the menu never desyncs.
			val pRect = panelScreenRect
			val cached = activeBoundsCache
			if (pRect != null && cached != null && RectF.intersects(pRect, cached)) {
				return
			}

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
				// Fast path: once a board is locked, verify cached bounds (~0.2ms) instead of re-scanning
				// the entire screen 15x/sec, falling back to full detection only if the board moved/disappeared.
				val cachedRect = if (boardVisible) activeBoundsCache else null
				if (cachedRect != null) {
					val imgCached = RectF(
						cachedRect.left / scaleX,
						cachedRect.top / scaleY,
						cachedRect.right / scaleX,
						cachedRect.bottom / scaleY,
					)
					if (hasBoardContrast(buffer, rowStride, pixelStride, w, h, imgCached)) {
						RectF(cachedRect)
					} else if (pRect != null) {
						return
					} else {
						detectBoardBounds(buffer, rowStride, pixelStride, w, h)?.let { d ->
							RectF(d.left * scaleX, d.top * scaleY, d.right * scaleX, d.bottom * scaleY)
						}
					}
				} else {
					// If control panel is open while searching, wait until it closes before auto-detecting.
					if (pRect != null) return
					detectBoardBounds(buffer, rowStride, pixelStride, w, h)?.let { d ->
						RectF(d.left * scaleX, d.top * scaleY, d.right * scaleX, d.bottom * scaleY)
					}
				}
			}

			if (activeBounds == null) {
				lastSentSignature = ""
				pendingSignature = ""
				pendingStableCount = 0
				if (boardVisible) {
					missingFrames++
					if (missingFrames >= 5) {
						boardVisible = false
						missingFrames = 0
						lastAutoSide = null
						activeBoundsCache = null
						mainHandler.post { onBoardLost() }
					}
				}
				return
			}

			// Re-check overlap against freshly detected bounds.
			if (pRect != null && RectF.intersects(pRect, activeBounds)) {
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
			} else if (prevBounds == null || boundsDiffer(prevBounds, activeBounds, 8f)) {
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
			val imgBubble = bubbleScreenRect?.let {
				RectF(it.left / scaleX, it.top / scaleY, it.right / scaleX, it.bottom / scaleY)
			}
			sampleBoardOccupancy(buffer, rowStride, pixelStride, w, h, imgBounds, imgBubble, occBuffer, whiteBuffer, ignoreBuffer)

			// Auto-detect White vs Black at the bottom in opening/start positions by checking
			// piece colors in visual top rows (0..1) vs visual bottom rows (6..7).
			var topOcc = 0
			var topWhite = 0
			var botOcc = 0
			var botWhite = 0
			val curWhiteBottom = sideColor == SideColor.WHITE
			for (idx in 0 until 16) {
				val visTopIdx = if (curWhiteBottom) idx else 63 - idx
				if (!ignoreBuffer[visTopIdx] && occBuffer[visTopIdx]) {
					topOcc++
					if (whiteBuffer[visTopIdx]) topWhite++
				}
				val visBotIdx = if (curWhiteBottom) 63 - idx else idx
				if (!ignoreBuffer[visBotIdx] && occBuffer[visBotIdx]) {
					botOcc++
					if (whiteBuffer[visBotIdx]) botWhite++
				}
			}
			if (topOcc >= 12 && botOcc >= 12) {
				val topWhiteFrac = topWhite.toDouble() / topOcc
				val botWhiteFrac = botWhite.toDouble() / botOcc
				val detectedSide = when {
					botWhiteFrac >= 0.72 && topWhiteFrac <= 0.28 -> SideColor.WHITE
					botWhiteFrac <= 0.28 && topWhiteFrac >= 0.72 -> SideColor.BLACK
					else -> null
				}
				if (detectedSide != null && detectedSide != lastAutoSide) {
					lastAutoSide = detectedSide
					if (detectedSide != sideColor) {
						sideColor = detectedSide
						// Rotate sampled 64-square buffers 180 degrees to match corrected orientation immediately.
						for (k in 0 until 32) {
							val opp = 63 - k
							val tOcc = occBuffer[k]; occBuffer[k] = occBuffer[opp]; occBuffer[opp] = tOcc
							val tW = whiteBuffer[k]; whiteBuffer[k] = whiteBuffer[opp]; whiteBuffer[opp] = tW
							val tIgn = ignoreBuffer[k]; ignoreBuffer[k] = ignoreBuffer[opp]; ignoreBuffer[opp] = tIgn
						}
						lastSentSignature = ""
						pendingSignature = ""
						pendingStableCount = 0
						mainHandler.post { onOrientationDetected(detectedSide) }
					}
				}
			}

			sigBuilder.setLength(0)
			for (i in 0 until 64) {
				sigBuilder.append(
					when {
						ignoreBuffer[i] -> '?'
						!occBuffer[i] -> '.'
						whiteBuffer[i] -> 'W'
						else -> 'B'
					},
				)
			}
			val sig = sigBuilder.toString()
			if (sig == pendingSignature) {
				pendingStableCount++
			} else {
				pendingSignature = sig
				pendingStableCount = 1
			}
			// Require 2 identical consecutive frames before emitting occupancy changes so sliding piece
			// animations (e.g. e2 sliding past e3 on its way to e4) never flip ChessState's turn wrong!
			val isStable = pendingStableCount >= 2
			if ((newlyDetected && isStable) || (isStable && sig != lastSentSignature)) {
				lastSentSignature = sig
				val occCopy = occBuffer.copyOf()
				val whiteCopy = whiteBuffer.copyOf()
				val ignoreCopy = ignoreBuffer.copyOf()
				mainHandler.post { onOccupancyFrame(occCopy, whiteCopy, ignoreCopy) }
			}
		} catch (_: Exception) {
			// Skip transient frame acquisition errors
		} finally {
			image.close()
		}
	}

	private fun isEmeraldOverlayPixel(r: Int, g: Int, b: Int): Boolean =
		r <= 55 && g in 155..215 && b in 100..158

	private fun isOverlayPixel(r: Int, g: Int, b: Int): Boolean {
		// Tight match for our emerald arrow/box (#10b981) or red source box (#ef4444)
		// without falsely matching pure red (#ff0000) Lichess check halos or board theme greens.
		val isEmerald = isEmeraldOverlayPixel(r, g, b)
		val isRedBox = r >= 210 && g in 40..95 && b in 40..95
		return isEmerald || isRedBox
	}

	private fun medianInt(values: IntArray, count: Int): Int {
		if (count <= 0) return 128
		// Insertion sort on tiny arrays (<= 8 items) to stay allocation-free.
		for (i in 1 until count) {
			val key = values[i]
			var j = i - 1
			while (j >= 0 && values[j] > key) {
				values[j + 1] = values[j]
				j--
			}
			values[j + 1] = key
		}
		return values[count / 2]
	}

	private fun medianDouble(values: DoubleArray, count: Int): Double {
		if (count <= 0) return 0.0
		values.sort(0, count)
		return values[count / 2]
	}

	// Reusable scratch arrays for allocation-free 9x9 per-square sampling.
	private val edgeR = IntArray(8)
	private val edgeG = IntArray(8)
	private val edgeB = IntArray(8)
	private val gridLuma = FloatArray(81)
	private val gridValid = BooleanArray(81)
	private val pieceLumas = DoubleArray(81)

	private val bgEdgeFracsX = floatArrayOf(0.14f, 0.86f, 0.14f, 0.86f, 0.50f, 0.12f, 0.88f)
	private val bgEdgeFracsY = floatArrayOf(0.14f, 0.14f, 0.86f, 0.86f, 0.12f, 0.50f, 0.50f)

	/**
	 * Outputs occupancy & piece color in FEN square order (index 0 = a8, 63 = h1),
	 * independent of White/Black board orientation.
	 *
	 * Uses:
	 * - Median of 7 inner-perimeter pixels for background RGB (immune to opening-book badges & coord labels)
	 * - 9x9 inner-grid contour edge ratio + neutral dark/white core ratios (immune to yellow highlights,
	 *   red/green overlay box fills, emerald arrow white halo, and faded alternative arrows)
	 * - Median piece luma + white-core ratio (never single max pixel — immune to glossy black pieces)
	 */
	private fun sampleBoardOccupancy(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		bounds: RectF,
		bubbleRect: RectF?,
		outOcc: BooleanArray,
		outWhite: BooleanArray,
		outIgnore: BooleanArray,
	) {
		val cellW = bounds.width() / 8f
		val cellH = bounds.height() / 8f
		val whitePerspective = sideColor == SideColor.WHITE
		val limit = buf.limit()
		val gridN = 9
		val sqRect = RectF()

		for (visRow in 0 until 8) {
			val sqTop = bounds.top + visRow * cellH
			for (visCol in 0 until 8) {
				val sqLeft = bounds.left + visCol * cellW
				val fenRow = if (whitePerspective) visRow else 7 - visRow
				val fenCol = if (whitePerspective) visCol else 7 - visCol
				val fenIdx = fenRow * 8 + fenCol

				// Skip any square overlapped by the floating CC bubble so dragging CC over the board never corrupts tracking.
				if (bubbleRect != null) {
					sqRect.set(sqLeft, sqTop, sqLeft + cellW, sqTop + cellH)
					if (RectF.intersects(sqRect, bubbleRect)) {
						outIgnore[fenIdx] = true
						outOcc[fenIdx] = false
						outWhite[fenIdx] = false
						continue
					}
				}
				outIgnore[fenIdx] = false

				// 1. Median background RGB from 7 inner-perimeter samples.
				var bgCount = 0
				for (k in 0 until 7) {
					val py = (sqTop + bgEdgeFracsY[k] * cellH).toInt().coerceIn(0, h - 1)
					val px = (sqLeft + bgEdgeFracsX[k] * cellW).toInt().coerceIn(0, w - 1)
					val off = py * rowStride + px * pixelStride
					if (off < 0 || off + 2 >= limit) continue
					val r = buf.get(off).toInt() and 0xFF
					val g = buf.get(off + 1).toInt() and 0xFF
					val b = buf.get(off + 2).toInt() and 0xFF
					if (!isOverlayPixel(r, g, b)) {
						edgeR[bgCount] = r
						edgeG[bgCount] = g
						edgeB[bgCount] = b
						bgCount++
					}
				}
				val bgR = medianInt(edgeR, bgCount)
				val bgG = medianInt(edgeG, bgCount)
				val bgB = medianInt(edgeB, bgCount)
				val bgLuma = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB

				// 2. Sample 9x9 inner grid (0.22..0.78) avoiding outer box border & corner badges.
				var validCount = 0
				var pieceCount = 0
				var darkCount = 0
				var whiteCoreCount = 0

				for (gy in 0 until gridN) {
					val fy = 0.22f + gy * (0.56f / (gridN - 1))
					val py = (sqTop + fy * cellH).toInt().coerceIn(0, h - 1)
					for (gx in 0 until gridN) {
						val fx = 0.22f + gx * (0.56f / (gridN - 1))
						val px = (sqLeft + fx * cellW).toInt().coerceIn(0, w - 1)
						val idx = gy * gridN + gx
						val off = py * rowStride + px * pixelStride
						if (off < 0 || off + 2 >= limit) {
							gridValid[idx] = false
							continue
						}
						val r = buf.get(off).toInt() and 0xFF
						val g = buf.get(off + 1).toInt() and 0xFF
						val b = buf.get(off + 2).toInt() and 0xFF
						if (isEmeraldOverlayPixel(r, g, b)) {
							gridValid[idx] = false
							continue
						}

						val lu = 0.299 * r + 0.587 * g + 0.114 * b
						gridLuma[idx] = lu.toFloat()
						gridValid[idx] = true
						validCount++

						val manhattan = abs(r - bgR) + abs(g - bgG) + abs(b - bgB)
						val maxC = max(r, max(g, b))
						val minC = min(r, min(g, b))
						val sat = maxC - minC

						if (bgCount == 0 || manhattan > 42) {
							pieceLumas[pieceCount] = lu
							pieceCount++
							if (lu < bgLuma - 38.0 && (lu < 118.0 || sat < 35)) {
								darkCount++
							}
							if (lu >= 210.0 && sat <= 32) {
								whiteCoreCount++
							}
						}
					}
				}

				// 3. Measure internal contour edges between adjacent valid samples.
				var edgeHits = 0
				var edgePairs = 0
				for (gy in 0 until gridN) {
					for (gx in 0 until gridN) {
						val i = gy * gridN + gx
						if (!gridValid[i]) continue
						if (gx + 1 < gridN && gridValid[i + 1]) {
							edgePairs++
							if (abs(gridLuma[i] - gridLuma[i + 1]) >= 28f) edgeHits++
						}
						if (gy + 1 < gridN && gridValid[i + gridN]) {
							edgePairs++
							if (abs(gridLuma[i] - gridLuma[i + gridN]) >= 28f) edgeHits++
						}
					}
				}

				val invValid = if (validCount > 0) 1.0 / validCount else 0.0
				val pieceRatio = pieceCount * invValid
				val darkRatio = darkCount * invValid
				val whiteRatio = whiteCoreCount * invValid
				val edgeRatio = if (edgePairs > 0) edgeHits.toDouble() / edgePairs else 0.0

				val occupied = edgeRatio >= 0.17 && (darkRatio >= 0.16 || whiteRatio >= 0.12 || pieceRatio >= 0.30)
				val pMedian = if (occupied) medianDouble(pieceLumas, pieceCount) else 0.0
				val isWhitePiece = occupied && (whiteRatio >= 0.10 || pMedian >= 122.0)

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
		val cell = bw / 8f
		val seamOffset = max(2, (cell * 0.06f).toInt())

		var vHits = 0
		var vTotal = 0
		for (row in 0 until 8) {
			val y = (bounds.top + (row + 0.20f) * cell).toInt()
			for (k in 1..7) {
				val sx = (bounds.left + k * cell).toInt()
				vTotal++
				if (abs(lumaAt(buf, rowStride, pixelStride, sx + seamOffset, y, w, h) -
						lumaAt(buf, rowStride, pixelStride, sx - seamOffset, y, w, h)) >= 18.0
				) {
					vHits++
				}
			}
		}
		if (vHits.toDouble() / vTotal < 0.40) return false

		var hHits = 0
		var hTotal = 0
		for (k in 1..7) {
			val sy = (bounds.top + k * cell).toInt()
			for (col in 0 until 8) {
				val x1 = (bounds.left + (col + 0.18f) * cell).toInt()
				val x2 = (bounds.left + (col + 0.82f) * cell).toInt()
				hTotal += 2
				if (abs(lumaAt(buf, rowStride, pixelStride, x1, sy + seamOffset, w, h) -
						lumaAt(buf, rowStride, pixelStride, x1, sy - seamOffset, w, h)) >= 18.0
				) {
					hHits++
				}
				if (abs(lumaAt(buf, rowStride, pixelStride, x2, sy + seamOffset, w, h) -
						lumaAt(buf, rowStride, pixelStride, x2, sy - seamOffset, w, h)) >= 18.0
				) {
					hHits++
				}
			}
		}
		return hHits.toDouble() / hTotal >= 0.40
	}

	/**
	 * Grid-seam chessboard detector: finds the exact 8x8 square grid even when ranks 1/2/7/8
	 * are completely filled with pieces (where naive center-sampling fails), then snaps the
	 * top edge to horizontal grid seams to within ~1px.
	 */
	private fun detectBoardBounds(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
	): RectF? {
		val minDim = min(w, h).toFloat()
		val scales = if (w <= h) {
			floatArrayOf(1.0f, 0.96f, 0.92f, 0.88f, 0.84f, 0.78f)
		} else {
			floatArrayOf(0.92f, 0.84f, 0.76f, 0.68f)
		}

		var bestCandidate: RectF? = null
		var bestConfidence = 0.0

		for (scale in scales) {
			val size = minDim * scale
			val cell = size / 8f
			val seamOffset = max(2, (cell * 0.06f).toInt())
			val stepY = max(2, (cell / 14f).toInt())
			val rows = h / stepY
			if (rows <= 0) continue

			// Snap horizontal left within +-0.42*cell around center so padded/offset web & canvas boards
			// align within ~2px without ever jumping a full column.
			var left = (w - size) / 2f
			val maxShift = min((w - size) / 2f, cell * 0.42f).toInt()
			if (maxShift >= 3) {
				var bestLeft = left
				var bestLeftScore = -1.0
				val py1 = (h * 0.35f).toInt()
				val py2 = (h * 0.45f).toInt()
				val py3 = (h * 0.55f).toInt()
				val py4 = (h * 0.65f).toInt()
				var dx = -maxShift
				while (dx <= maxShift) {
					val candLeft = ((w - size) / 2f + dx).coerceIn(0f, max(0f, w - size))
					var score = 0.0
					for (py in intArrayOf(py1, py2, py3, py4)) {
						var prevSign = 0
						for (k in 1..7) {
							val sx = (candLeft + k * cell).toInt()
							val diff = lumaAt(buf, rowStride, pixelStride, sx + 2, py, w, h) -
								lumaAt(buf, rowStride, pixelStride, sx - 2, py, w, h)
							val ad = abs(diff)
							if (ad >= 18.0) {
								val s = if (diff > 0) 1 else -1
								if (prevSign == 0 || s != prevSign) score += ad
								prevSign = s
							}
						}
					}
					if (score > bestLeftScore) {
						bestLeftScore = score
						bestLeft = candLeft
					}
					dx += 2
				}
				left = bestLeft
			}
			val right = left + size

			val maxGap = max(2, ((cell * 0.25f) / stepY).toInt())
			var runStart = -1
			var bestStart = -1
			var bestEnd = -1
			var gap = 0
			var runScore = 0.0
			var bestRunScore = 0.0

			for (i in 0 until rows) {
				val y = i * stepY
				var hits = 0
				var altHits = 0
				var prevSign = 0
				var sum = 0.0
				for (k in 1..7) {
					val sx = (left + k * cell).toInt()
					val diff = lumaAt(buf, rowStride, pixelStride, sx + seamOffset, y, w, h) -
						lumaAt(buf, rowStride, pixelStride, sx - seamOffset, y, w, h)
					val ad = abs(diff)
					if (ad >= 18.0) {
						hits++
						sum += ad
						val sign = if (diff > 0) 1 else -1
						if (prevSign == 0 || sign != prevSign) {
							altHits++
							prevSign = sign
						}
					}
				}
				if (hits >= 5 && altHits >= 5) {
					if (runStart < 0) {
						runStart = i
						runScore = 0.0
					}
					gap = 0
					runScore += sum / 7.0
					if (i - runStart > bestEnd - bestStart) {
						bestStart = runStart
						bestEnd = i
						bestRunScore = runScore
					}
				} else if (runStart >= 0) {
					gap++
					if (gap > maxGap) {
						runStart = -1
						gap = 0
					}
				}
			}

			if (bestStart < 0) continue
			val bandTop = bestStart * stepY
			val bandBottom = bestEnd * stepY
			val bandH = (bandBottom - bandTop).toFloat()
			val ratio = bandH / size
			if (ratio < 0.80f || ratio > 1.18f) continue

			val centerY = (bandTop + bandBottom) / 2f
			val baseTop = (centerY - size / 2f).coerceIn(0f, max(0f, h - size))

			// Snap top precisely to the 7 horizontal grid seams (within +-cell/4).
			val searchRange = max(8, (cell * 0.25f).toInt())
			val snapOffset = 2
			var bestTop = baseTop
			var bestTopEnergy = -1.0
			for (dy in -searchRange..searchRange) {
				val candTop = baseTop + dy
				if (candTop < 0f || candTop + size > h) continue
				var e = 0.0
				for (k in 1..7) {
					val sy = (candTop + k * cell).toInt()
					for (col in 0 until 8) {
						val x1 = (left + (col + 0.18f) * cell).toInt()
						val x2 = (left + (col + 0.82f) * cell).toInt()
						e += abs(lumaAt(buf, rowStride, pixelStride, x1, sy + snapOffset, w, h) -
							lumaAt(buf, rowStride, pixelStride, x1, sy - snapOffset, w, h))
						e += abs(lumaAt(buf, rowStride, pixelStride, x2, sy + snapOffset, w, h) -
							lumaAt(buf, rowStride, pixelStride, x2, sy - snapOffset, w, h))
					}
				}
				if (e > bestTopEnergy) {
					bestTopEnergy = e
					bestTop = candTop
				}
			}

			// Verify horizontal seams on snapped candidate.
			var hHits = 0
			var hTotal = 0
			for (k in 1..7) {
				val sy = (bestTop + k * cell).toInt()
				for (col in 0 until 8) {
					for (f in floatArrayOf(0.16f, 0.34f, 0.66f, 0.84f)) {
						val x = (left + (col + f) * cell).toInt()
						hTotal++
						if (abs(lumaAt(buf, rowStride, pixelStride, x, sy + seamOffset, w, h) -
								lumaAt(buf, rowStride, pixelStride, x, sy - seamOffset, w, h)) >= 18.0
						) {
							hHits++
						}
					}
				}
			}
			val hFrac = hHits.toDouble() / hTotal
			val avgRowEnergy = bestRunScore / max(1, bestEnd - bestStart)
			val confidence = hFrac * 100.0 + avgRowEnergy * 0.5 + if (scale == 1.0f) 15.0 else 0.0
			if (hFrac >= 0.45 && confidence > bestConfidence) {
				bestConfidence = confidence
				bestCandidate = RectF(left, bestTop, right, bestTop + size)
			}
		}
		return bestCandidate
	}
}
