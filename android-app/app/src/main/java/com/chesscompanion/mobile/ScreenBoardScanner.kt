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
	private val onProjectionStopped: () -> Unit = {},
) {
	private var virtualDisplay: VirtualDisplay? = null
	private var imageReader: ImageReader? = null
	private var currentProjection: MediaProjection? = null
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

	data class ArrowSegment(
		val sx: Float,
		val sy: Float,
		val bx: Float,
		val by: Float,
		val ex: Float,
		val ey: Float,
		val halfStroke: Float,
		val h1x: Float,
		val h1y: Float,
		val h2x: Float,
		val h2y: Float,
	)

	private var activeBoundsCache: RectF? = null
	private var boardVisible: Boolean = false
	private var missingFrames: Int = 0
	private var lastAutoSide: SideColor? = null
	@Volatile private var manualOrientationLocked: Boolean = false
	@Volatile private var drawnArrows: List<ArrowSegment> = emptyList()
	@Volatile private var forceNextEmit: Boolean = false
	private var lastBoardFrameHash: Long = 0L
	private var hasLastBoardHash: Boolean = false
	private val occBuffer = BooleanArray(64)
	private val whiteBuffer = BooleanArray(64)
	private val ignoreBuffer = BooleanArray(64)
	private val sigBuilder = StringBuilder(130)

	private val scanRunnable = object : Runnable {
		override fun run() {
			if (!scanning || released) return
			processLatestFrame()
			// 75ms polling with 2-frame stability (~150ms settle) plus raw-hash fast-skip cuts 90/120Hz CPU overhead dramatically.
			val nextDelay = if (boardVisible) 75L else 550L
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
		hasLastBoardHash = false
	}

	fun setOrientation(color: SideColor) {
		sideColor = color
		lastSentSignature = ""
		hasLastBoardHash = false
	}

	fun forceEmitNextFrame() {
		forceNextEmit = true
		lastSentSignature = ""
		pendingSignature = ""
		pendingStableCount = 0
		hasLastBoardHash = false
	}

	fun setManualOrientationLock(locked: Boolean) {
		manualOrientationLocked = locked
	}

	fun resetAutoOrientation(unlock: Boolean = true) {
		if (unlock) manualOrientationLocked = false
		lastAutoSide = null
	}

	fun setDrawnArrows(arrows: List<ArrowSegment>) {
		drawnArrows = arrows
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
		if (currentProjection !== projection) {
			currentProjection = projection
			val oldVd = virtualDisplay
			virtualDisplay = null
			val oldIr = imageReader
			imageReader = null
			try { oldVd?.release() } catch (_: Exception) {}
			try { oldIr?.close() } catch (_: Exception) {}
			projectionAttached = true
			projection.registerCallback(
				object : MediaProjection.Callback() {
					override fun onStop() {
						if (currentProjection === projection) {
							release()
							mainHandler.post { onProjectionStopped() }
						}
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
			val nextReader = ImageReader.newInstance(nextW, nextH, PixelFormat.RGBA_8888, 3)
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
		hasLastBoardHash = false
		workerHandler?.removeCallbacks(scanRunnable)
		workerHandler?.postDelayed(scanRunnable, 150L)
	}

	fun pause() {
		scanning = false
		workerHandler?.removeCallbacks(scanRunnable)
		lastSentSignature = ""
		pendingSignature = ""
		pendingStableCount = 0
		forceNextEmit = false
		hasLastBoardHash = false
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
		hasLastBoardHash = false
		currentProjection = null
		projectionAttached = false
	}

	private fun createDisplay(projection: MediaProjection) {
		val w = max(360, screenWidth / 2)
		val h = max(360, screenHeight / 2)
		val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3)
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
				hasLastBoardHash = false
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
			var boundsUpdated = false
			if (newlyDetected) {
				boardVisible = true
				activeBoundsCache = RectF(activeBounds)
				lastSentSignature = ""
				hasLastBoardHash = false
				boundsUpdated = true
				val report = RectF(activeBounds)
				mainHandler.post { onBoardDetected(report) }
			} else if (prevBounds == null || boundsDiffer(prevBounds, activeBounds, 8f)) {
				activeBoundsCache = RectF(activeBounds)
				lastSentSignature = ""
				hasLastBoardHash = false
				boundsUpdated = true
				val report = RectF(activeBounds)
				mainHandler.post { onBoundsChanged(report) }
			}

			val imgBounds = RectF(
				activeBounds.left / scaleX,
				activeBounds.top / scaleY,
				activeBounds.right / scaleX,
				activeBounds.bottom / scaleY,
			)

			// Fast raw RGB hash across all 64 squares: if the visual board hasn't changed at all on 90/120Hz displays,
			// skip the full 64x81 occupancy scan and arrow geometry checks completely (< 0.04ms).
			val rawHash = computeFastBoardHash(buffer, rowStride, pixelStride, w, h, imgBounds)
			if (!newlyDetected && !boundsUpdated && pendingStableCount >= 2 && lastSentSignature.isNotEmpty() && !forceNextEmit && hasLastBoardHash && rawHash == lastBoardFrameHash) {
				return
			}
			lastBoardFrameHash = rawHash
			hasLastBoardHash = true

			val imgBubble = bubbleScreenRect?.let {
				RectF(it.left / scaleX, it.top / scaleY, it.right / scaleX, it.bottom / scaleY)
			}
			val invScale = 1f / max(scaleX, scaleY)
			val imgArrows = drawnArrows.map { a ->
				ArrowSegment(
					sx = a.sx / scaleX,
					sy = a.sy / scaleY,
					bx = a.bx / scaleX,
					by = a.by / scaleY,
					ex = a.ex / scaleX,
					ey = a.ey / scaleY,
					halfStroke = a.halfStroke * invScale,
					h1x = a.h1x / scaleX,
					h1y = a.h1y / scaleY,
					h2x = a.h2x / scaleX,
					h2y = a.h2y / scaleY,
				)
			}
			sampleBoardOccupancy(
				buf = buffer,
				rowStride = rowStride,
				pixelStride = pixelStride,
				w = w,
				h = h,
				bounds = imgBounds,
				bubbleRect = imgBubble,
				imgArrows = imgArrows,
				outOcc = occBuffer,
				outWhite = whiteBuffer,
				outIgnore = ignoreBuffer,
			)

			// Auto-detect White vs Black at the bottom in opening/start positions unless user locked a side manually.
			if (!manualOrientationLocked) {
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
						botWhiteFrac >= 0.68 && topWhiteFrac <= 0.32 -> SideColor.WHITE
						botWhiteFrac <= 0.32 && topWhiteFrac >= 0.68 -> SideColor.BLACK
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
			// Require 2 identical consecutive frames (~150ms settle) before emitting occupancy changes so sliding
			// animations settle cleanly while staying responsive at 90/120Hz.
			val isStable = pendingStableCount >= 2
			if ((newlyDetected && isStable) || (isStable && (forceNextEmit || sig != lastSentSignature))) {
				forceNextEmit = false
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

	private fun isOverlayAccentPixel(r: Int, g: Int, b: Int): Boolean {
		val isEmerald = r <= 55 && g in 155..215 && b in 100..158
		val isSkyBlue = r <= 52 && g in 140..190 && b in 202..255
		return isEmerald || isSkyBlue
	}

	private fun isOverlayPixel(r: Int, g: Int, b: Int): Boolean {
		// Tight match for our emerald/sky-blue arrows (#10b981 / #0ea5e9) or red source box (#ef4444)
		// without falsely matching pure red (#ff0000) Lichess check halos or board theme greens.
		val isRedBox = r >= 210 && g in 40..95 && b in 40..95
		return isOverlayAccentPixel(r, g, b) || isRedBox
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
	private val coreLumas = DoubleArray(25)

	private fun distSqToSegment(px: Float, py: Float, x1: Float, y1: Float, x2: Float, y2: Float): Float {
		val vx = x2 - x1
		val vy = y2 - y1
		val lenSq = vx * vx + vy * vy
		if (lenSq < 1e-4f) {
			val dx = px - x1
			val dy = py - y1
			return dx * dx + dy * dy
		}
		val t = (((px - x1) * vx + (py - y1) * vy) / lenSq).coerceIn(0f, 1f)
		val dx = px - (x1 + t * vx)
		val dy = py - (y1 + t * vy)
		return dx * dx + dy * dy
	}

	private fun pointInTriangle(
		px: Float,
		py: Float,
		ax: Float,
		ay: Float,
		bx: Float,
		by: Float,
		cx: Float,
		cy: Float,
	): Boolean {
		val d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by)
		val d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy)
		val d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay)
		val hasNeg = d1 < 0f || d2 < 0f || d3 < 0f
		val hasPos = d1 > 0f || d2 > 0f || d3 > 0f
		return !(hasNeg && hasPos)
	}

	private fun isInsideDrawnArrow(px: Float, py: Float, arrows: List<ArrowSegment>): Boolean {
		if (arrows.isEmpty()) return false
		val pad = 3.5f
		val padSq = pad * pad
		for (i in arrows.indices) {
			val a = arrows[i]
			val r = a.halfStroke + pad
			if (distSqToSegment(px, py, a.sx, a.sy, a.bx, a.by) <= r * r) return true
			if (pointInTriangle(px, py, a.ex, a.ey, a.h1x, a.h1y, a.h2x, a.h2y)) return true
			if (distSqToSegment(px, py, a.ex, a.ey, a.h1x, a.h1y) <= padSq) return true
			if (distSqToSegment(px, py, a.ex, a.ey, a.h2x, a.h2y) <= padSq) return true
			if (distSqToSegment(px, py, a.h1x, a.h1y, a.h2x, a.h2y) <= padSq) return true
		}
		return false
	}

	private val bgEdgeFracsX = floatArrayOf(0.20f, 0.80f, 0.20f, 0.74f, 0.50f, 0.14f, 0.86f)
	private val bgEdgeFracsY = floatArrayOf(0.13f, 0.13f, 0.87f, 0.86f, 0.12f, 0.50f, 0.50f)

	private data class ImgArrowBox(
		val seg: ArrowSegment,
		val minX: Float,
		val minY: Float,
		val maxX: Float,
		val maxY: Float,
	)

	private val sqArrowsScratch = ArrayList<ArrowSegment>(4)

	private fun computeFastBoardHash(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		bounds: RectF,
	): Long {
		val cellW = bounds.width() / 8f
		val cellH = bounds.height() / 8f
		val limit = buf.limit()
		var hash = -0x340d631b7bdddcdbL
		for (row in 0 until 8) {
			val sqTop = bounds.top + row * cellH
			val py1 = (sqTop + cellH * 0.35f).toInt().coerceIn(0, h - 1)
			val py2 = (sqTop + cellH * 0.52f).toInt().coerceIn(0, h - 1)
			val py3 = (sqTop + cellH * 0.68f).toInt().coerceIn(0, h - 1)
			for (col in 0 until 8) {
				val sqLeft = bounds.left + col * cellW
				val px1 = (sqLeft + cellW * 0.35f).toInt().coerceIn(0, w - 1)
				val px2 = (sqLeft + cellW * 0.50f).toInt().coerceIn(0, w - 1)
				val px3 = (sqLeft + cellW * 0.66f).toInt().coerceIn(0, w - 1)

				val o1 = py1 * rowStride + px1 * pixelStride
				if (o1 >= 0 && o1 + 2 < limit) {
					val r = (buf.get(o1).toInt() and 0xFC)
					val g = (buf.get(o1 + 1).toInt() and 0xFC)
					val b = (buf.get(o1 + 2).toInt() and 0xFC)
					hash = (hash xor ((r shl 16) or (g shl 8) or b).toLong()) * 0x100000001b3L
				}
				val o2 = py2 * rowStride + px2 * pixelStride
				if (o2 >= 0 && o2 + 2 < limit) {
					val r = (buf.get(o2).toInt() and 0xFC)
					val g = (buf.get(o2 + 1).toInt() and 0xFC)
					val b = (buf.get(o2 + 2).toInt() and 0xFC)
					hash = (hash xor ((r shl 16) or (g shl 8) or b).toLong()) * 0x100000001b3L
				}
				val o3 = py3 * rowStride + px3 * pixelStride
				if (o3 >= 0 && o3 + 2 < limit) {
					val r = (buf.get(o3).toInt() and 0xFC)
					val g = (buf.get(o3 + 1).toInt() and 0xFC)
					val b = (buf.get(o3 + 2).toInt() and 0xFC)
					hash = (hash xor ((r shl 16) or (g shl 8) or b).toLong()) * 0x100000001b3L
				}
			}
		}
		return hash
	}

	/**
	 * Outputs occupancy & piece color in FEN square order (index 0 = a8, 63 = h1),
	 * independent of White/Black board orientation.
	 *
	 * Uses:
	 * - Per-arrow AABB pruning + exact geometric masking of our own drawn arrows (emerald, sky-blue & gray alt arrows)
	 * - Median of 7 inner-perimeter pixels for background RGB (immune to opening-book badges & coord labels)
	 * - 9x9 inner-grid contour edge ratio + proportional central core bright/dark ratio (handles cream White pieces on
	 *   light squares even when partially occluded by an arrow, solid Black pieces, and Lichess red check halos)
	 */
	private fun sampleBoardOccupancy(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		w: Int,
		h: Int,
		bounds: RectF,
		bubbleRect: RectF?,
		imgArrows: List<ArrowSegment>,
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
		val arrowBoxes = if (imgArrows.isEmpty()) {
			emptyList()
		} else {
			imgArrows.map { a ->
				val margin = a.halfStroke + 4.5f
				val minX = min(min(a.sx, a.bx), min(a.ex, min(a.h1x, a.h2x))) - margin
				val minY = min(min(a.sy, a.by), min(a.ey, min(a.h1y, a.h2y))) - margin
				val maxX = max(max(a.sx, a.bx), max(a.ex, max(a.h1x, a.h2x))) + margin
				val maxY = max(max(a.sy, a.by), max(a.ey, max(a.h1y, a.h2y))) + margin
				ImgArrowBox(a, minX, minY, maxX, maxY)
			}
		}

		for (visRow in 0 until 8) {
			val sqTop = bounds.top + visRow * cellH
			val sqBottom = sqTop + cellH
			for (visCol in 0 until 8) {
				val sqLeft = bounds.left + visCol * cellW
				val sqRight = sqLeft + cellW
				val fenRow = if (whitePerspective) visRow else 7 - visRow
				val fenCol = if (whitePerspective) visCol else 7 - visCol
				val fenIdx = fenRow * 8 + fenCol

				// Skip any square overlapped by the floating CC bubble so dragging CC over the board never corrupts tracking.
				if (bubbleRect != null) {
					sqRect.set(sqLeft, sqTop, sqRight, sqBottom)
					if (RectF.intersects(sqRect, bubbleRect)) {
						outIgnore[fenIdx] = true
						outOcc[fenIdx] = false
						outWhite[fenIdx] = false
						continue
					}
				}
				outIgnore[fenIdx] = false

				// Filter arrows that actually intersect this square's bounding box (~90% of squares skip geometry checks!)
				sqArrowsScratch.clear()
				for (bIdx in arrowBoxes.indices) {
					val box = arrowBoxes[bIdx]
					if (sqRight >= box.minX && sqLeft <= box.maxX && sqBottom >= box.minY && sqTop <= box.maxY) {
						sqArrowsScratch.add(box.seg)
					}
				}

				// 1. Median background RGB from 7 inner-perimeter samples.
				var bgCount = 0
				for (k in 0 until 7) {
					val py = (sqTop + bgEdgeFracsY[k] * cellH).toInt().coerceIn(0, h - 1)
					val px = (sqLeft + bgEdgeFracsX[k] * cellW).toInt().coerceIn(0, w - 1)
					if (sqArrowsScratch.isNotEmpty() && isInsideDrawnArrow(px.toFloat(), py.toFloat(), sqArrowsScratch)) continue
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

				// 2. Sample 9x9 inner grid (0.22..0.78) avoiding outer box border, drawn arrows & corner badges.
				var validCount = 0
				var pieceCount = 0
				var darkCount = 0
				var whiteCoreCount = 0
				var cyanDotCount = 0
				var centerValid = 0
				var centerSolidDark = 0
				var centerBrightWhite = 0
				var centerBrightAboveBg = 0

				for (gy in 0 until gridN) {
					val fy = 0.22f + gy * (0.56f / (gridN - 1))
					val py = (sqTop + fy * cellH).toInt().coerceIn(0, h - 1)
					val inCenterY = gy in 2..6
					for (gx in 0 until gridN) {
						val fx = 0.22f + gx * (0.56f / (gridN - 1))
						val px = (sqLeft + fx * cellW).toInt().coerceIn(0, w - 1)
						val idx = gy * gridN + gx
						if (sqArrowsScratch.isNotEmpty() && isInsideDrawnArrow(px.toFloat(), py.toFloat(), sqArrowsScratch)) {
							gridValid[idx] = false
							continue
						}
						val off = py * rowStride + px * pixelStride
						if (off < 0 || off + 2 >= limit) {
							gridValid[idx] = false
							continue
						}
						val r = buf.get(off).toInt() and 0xFF
						val g = buf.get(off + 1).toInt() and 0xFF
						val b = buf.get(off + 2).toInt() and 0xFF
						if (sqArrowsScratch.isNotEmpty() && isOverlayAccentPixel(r, g, b)) {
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
						val isDarkPx = (lu < bgLuma - 34.0 && (lu < 122.0 || sat < 42)) || (bgLuma < 90.0 && lu < 45.0)
						val isCyanTint = g >= 155 && b >= 155 && r <= g - 35 && r <= b - 35 && sat >= 42
						val isBrightCore = lu >= 166.0 && !isCyanTint && (sat <= 92 || maxC >= 200)

						if (inCenterY && gx in 2..6 && centerValid < 25) {
							coreLumas[centerValid] = lu
							centerValid++
							if (lu < 108.0 || (isDarkPx && lu < 125.0)) {
								centerSolidDark++
							}
							if (isBrightCore) {
								centerBrightWhite++
								if (lu > bgLuma + 16.0) {
									centerBrightAboveBg++
								}
							}
						}

						if (bgCount == 0 || manhattan > 38) {
							pieceLumas[pieceCount] = lu
							pieceCount++
							if (isDarkPx) darkCount++
							if (isCyanTint) cyanDotCount++
							if (isBrightCore && !isDarkPx) {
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
							if (abs(gridLuma[i] - gridLuma[i + 1]) >= 26f) edgeHits++
						}
						if (gy + 1 < gridN && gridValid[i + gridN]) {
							edgePairs++
							if (abs(gridLuma[i] - gridLuma[i + gridN]) >= 26f) edgeHits++
						}
					}
				}

				val invValid = if (validCount > 0) 1.0 / validCount else 0.0
				val pieceRatio = pieceCount * invValid
				val darkRatio = darkCount * invValid
				val whiteRatio = whiteCoreCount * invValid
				val edgeRatio = if (edgePairs > 0) edgeHits.toDouble() / edgePairs else 0.0
				val isCyanMoveDotOnly = cyanDotCount >= 3 && darkCount <= 1 && whiteCoreCount <= 2 && pieceRatio < 0.24

				val occupied = !isCyanMoveDotOnly &&
					(edgeRatio >= 0.14 || (edgeRatio >= 0.10 && pieceRatio >= 0.30)) &&
					(darkRatio >= 0.10 || whiteRatio >= 0.08 || pieceRatio >= 0.22)

				val isWhitePiece = if (!occupied) {
					false
				} else {
					val pMedian = medianDouble(pieceLumas, pieceCount)
					var coreMedian = 0.0
					var coreP80 = 0.0
					if (centerValid > 0) {
						coreLumas.sort(0, centerValid)
						coreMedian = coreLumas[centerValid / 2]
						val idx80 = ((centerValid - 1) * 4) / 5
						coreP80 = coreLumas[idx80]
					}
					val minCenterBright = max(2, (centerValid * 28) / 100)
					val minCenterAboveBg = max(2, (centerValid * 18) / 100)
					val maxCenterDark = max(2, (centerValid * 40) / 100)
					val hasStrongOuterWhite = whiteRatio >= 0.12 && whiteCoreCount * 2 >= darkCount
					if (bgLuma >= 175.0) {
						// Light/pale-cream or mint highlight square (ChessPoint pale cream / Lichess highlight):
						// Proportional to centerValid so an arrow masking the center (e.g. Kg1 during e1->g1) never flips White -> Black.
						(centerValid >= 6 &&
							(coreMedian >= 155.0 ||
								(centerBrightWhite >= minCenterBright && centerSolidDark <= maxCenterDark && centerBrightWhite * 10 >= centerSolidDark * 7) ||
								(coreP80 >= 188.0 && centerSolidDark <= maxCenterDark))) ||
							hasStrongOuterWhite
					} else {
						// Dark square: White pieces expose bright white core fill exceeding any outline strokes,
						// whereas Black pieces (even with thin white inner detail lines) stay predominantly dark.
						(centerValid >= 6 &&
							(coreMedian >= 140.0 ||
								(centerBrightAboveBg >= minCenterAboveBg && centerSolidDark <= maxCenterDark && centerBrightWhite >= centerSolidDark) ||
								(coreP80 >= 180.0 && centerSolidDark <= maxCenterDark && centerBrightAboveBg >= minCenterAboveBg))) ||
							pMedian >= 132.0 ||
							(whiteRatio >= 0.12 && darkRatio < 0.35) ||
							hasStrongOuterWhite
					}
				}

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

	private fun seamEnergy(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		x1: Int,
		y1: Int,
		x2: Int,
		y2: Int,
		w: Int,
		h: Int,
	): Double {
		val cx1 = x1.coerceIn(0, w - 1)
		val cy1 = y1.coerceIn(0, h - 1)
		val cx2 = x2.coerceIn(0, w - 1)
		val cy2 = y2.coerceIn(0, h - 1)
		val o1 = cy1 * rowStride + cx1 * pixelStride
		val o2 = cy2 * rowStride + cx2 * pixelStride
		val limit = buf.limit()
		if (o1 < 0 || o1 + 2 >= limit || o2 < 0 || o2 + 2 >= limit) return 0.0
		val r1 = buf.get(o1).toInt() and 0xFF
		val g1 = buf.get(o1 + 1).toInt() and 0xFF
		val b1 = buf.get(o1 + 2).toInt() and 0xFF
		val r2 = buf.get(o2).toInt() and 0xFF
		val g2 = buf.get(o2 + 1).toInt() and 0xFF
		val b2 = buf.get(o2 + 2).toInt() and 0xFF
		val l1 = 0.299 * r1 + 0.587 * g1 + 0.114 * b1
		val l2 = 0.299 * r2 + 0.587 * g2 + 0.114 * b2
		val dl = abs(l1 - l2)
		val dc = (abs(r1 - r2) + abs(g1 - g2) + abs(b1 - b2)) * 0.45
		return max(dl, dc)
	}

	private fun signedSeamDiff(
		buf: ByteBuffer,
		rowStride: Int,
		pixelStride: Int,
		x1: Int,
		y1: Int,
		x2: Int,
		y2: Int,
		w: Int,
		h: Int,
	): Double {
		val cx1 = x1.coerceIn(0, w - 1)
		val cy1 = y1.coerceIn(0, h - 1)
		val cx2 = x2.coerceIn(0, w - 1)
		val cy2 = y2.coerceIn(0, h - 1)
		val o1 = cy1 * rowStride + cx1 * pixelStride
		val o2 = cy2 * rowStride + cx2 * pixelStride
		val limit = buf.limit()
		if (o1 < 0 || o1 + 2 >= limit || o2 < 0 || o2 + 2 >= limit) return 0.0
		val r1 = buf.get(o1).toInt() and 0xFF
		val g1 = buf.get(o1 + 1).toInt() and 0xFF
		val b1 = buf.get(o1 + 2).toInt() and 0xFF
		val r2 = buf.get(o2).toInt() and 0xFF
		val g2 = buf.get(o2 + 1).toInt() and 0xFF
		val b2 = buf.get(o2 + 2).toInt() and 0xFF
		val l1 = 0.299 * r1 + 0.587 * g1 + 0.114 * b1
		val l2 = 0.299 * r2 + 0.587 * g2 + 0.114 * b2
		val dl = l1 - l2
		if (abs(dl) >= 14.0) return dl
		val dr = r1 - r2
		val dg = g1 - g2
		val db = b1 - b2
		val dom = when {
			abs(dr) >= abs(dg) && abs(dr) >= abs(db) -> dr
			abs(dg) >= abs(db) -> dg
			else -> db
		}
		val mag = (abs(dr) + abs(dg) + abs(db)) * 0.45
		return if (mag >= 14.0) (if (dom >= 0) mag else -mag) else 0.0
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
		val seamOffset = max(2, (cell * 0.07f).toInt())

		var vHits = 0
		var vTotal = 0
		for (row in 0 until 8) {
			val y = (bounds.top + (row + 0.20f) * cell).toInt()
			for (k in 1..7) {
				val sx = (bounds.left + k * cell).toInt()
				vTotal++
				if (seamEnergy(buf, rowStride, pixelStride, sx + seamOffset, y, sx - seamOffset, y, w, h) >= 14.0) {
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
				if (seamEnergy(buf, rowStride, pixelStride, x1, sy + seamOffset, x1, sy - seamOffset, w, h) >= 14.0) {
					hHits++
				}
				if (seamEnergy(buf, rowStride, pixelStride, x2, sy + seamOffset, x2, sy - seamOffset, w, h) >= 14.0) {
					hHits++
				}
			}
		}
		return hHits.toDouble() / hTotal >= 0.40
	}

	/**
	 * Universal 8x8 grid-seam detector across 50%-100% board scales (both centered apps and
	 * off-size canvas boards anywhere vertically or horizontally), with 2-stage 1px seam refinement.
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
			floatArrayOf(
				1.00f, 0.975f, 0.95f, 0.925f, 0.90f, 0.875f, 0.85f,
				0.825f, 0.80f, 0.775f, 0.75f, 0.725f, 0.70f, 0.675f,
				0.65f, 0.625f, 0.60f, 0.56f, 0.52f, 0.48f, 0.44f,
			)
		} else {
			floatArrayOf(0.96f, 0.92f, 0.88f, 0.84f, 0.80f, 0.76f, 0.72f, 0.68f, 0.64f, 0.60f, 0.55f, 0.50f, 0.46f)
		}

		var bestLeft = 0f
		var bestTop = 0f
		var bestSize = 0f
		var bestConfidence = 0.0
		val probeFracs = floatArrayOf(0.16f, 0.28f, 0.40f, 0.52f, 0.64f, 0.76f, 0.86f)

		for (scale in scales) {
			val size = minDim * scale
			val cell = size / 8f
			val seamOffset = max(3, (cell * 0.11f).toInt())
			val stepY = max(3, (cell / 10f).toInt())
			val rows = h / stepY
			if (rows <= 0) continue

			var left = (w - size) / 2f
			if (w <= h) {
				val maxShift = min((w - size) / 2f, cell * 0.45f).toInt()
				if (maxShift >= 2) {
					var bestL = left
					var bestLeftScore = -1.0
					var dx = -maxShift
					while (dx <= maxShift) {
						val candLeft = ((w - size) / 2f + dx).coerceIn(0f, max(0f, w - size))
						var sc = 0.0
						for (pf in probeFracs) {
							val py = (h * pf).toInt()
							var prevSign = 0
							for (k in 1..7) {
								val sx = (candLeft + k * cell).toInt()
								val d = signedSeamDiff(buf, rowStride, pixelStride, sx + seamOffset, py, sx - seamOffset, py, w, h)
								val ad = abs(d)
								if (ad >= 14.0) {
									val s = if (d > 0) 1 else -1
									if (prevSign == 0 || s != prevSign) sc += ad
									prevSign = s
								}
							}
						}
						if (sc > bestLeftScore) {
							bestLeftScore = sc
							bestL = candLeft
						}
						dx += 2
					}
					left = bestL
				}
			} else {
				var bestL = left
				var bestLeftScore = -1.0
				var candL = 0f
				val maxL = max(0f, w - size)
				while (candL <= maxL) {
					var sc = 0.0
					for (pf in probeFracs) {
						val py = (h * pf).toInt()
						var prevSign = 0
						var alt = 0
						for (k in 1..7) {
							val sx = (candL + k * cell).toInt()
							val d = signedSeamDiff(buf, rowStride, pixelStride, sx + seamOffset, py, sx - seamOffset, py, w, h)
							val ad = abs(d)
							if (ad >= 14.0) {
								val s = if (d > 0) 1 else -1
								if (prevSign == 0 || s != prevSign) {
									sc += ad
									alt++
								}
								prevSign = s
							}
						}
						if (alt >= 5) sc += alt * 25.0
					}
					if (sc > bestLeftScore) {
						bestLeftScore = sc
						bestL = candL
					}
					candL += 4f
				}
				left = bestL
			}

			val maxGap = max(2, ((cell * 0.28f) / stepY).toInt())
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
					val d = signedSeamDiff(buf, rowStride, pixelStride, sx + seamOffset, y, sx - seamOffset, y, w, h)
					val ad = abs(d)
					if (ad >= 14.0) {
						hits++
						sum += ad
						val sign = if (d > 0) 1 else -1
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
			if (ratio < 0.78f || ratio > 1.22f) continue

			// Re-snap horizontal left strictly inside the detected vertical board rows so boards in top/bottom halves align tightly.
			if (w <= h) {
				val maxShift = min((w - size) / 2f, cell * 0.45f).toInt()
				if (maxShift >= 2) {
					var bestL = left
					var bestLS = -1.0
					var dx = -maxShift
					while (dx <= maxShift) {
						val cl = ((w - size) / 2f + dx).coerceIn(0f, max(0f, w - size))
						var sc = 0.0
						for (f in floatArrayOf(0.22f, 0.38f, 0.54f, 0.70f, 0.84f)) {
							val py = (bandTop + bandH * f).toInt()
							var prevSign = 0
							for (k in 1..7) {
								val sx = (cl + k * cell).toInt()
								val d = signedSeamDiff(buf, rowStride, pixelStride, sx + 2, py, sx - 2, py, w, h)
								val ad = abs(d)
								if (ad >= 14.0) {
									val s = if (d > 0) 1 else -1
									if (prevSign == 0 || s != prevSign) sc += ad
									prevSign = s
								}
							}
						}
						if (sc > bestLS) {
							bestLS = sc
							bestL = cl
						}
						dx += 2
					}
					left = bestL
				}
			}

			val centerY = (bandTop + bandBottom) / 2f
			val baseTop = (centerY - size / 2f).coerceIn(0f, max(0f, h - size))
			val searchRange = max(8, (cell * 0.25f).toInt())
			var candBestTop = baseTop
			var bestTopEnergy = -1.0
			var dy = -searchRange
			while (dy <= searchRange) {
				val candTop = baseTop + dy
				if (candTop >= 0f && candTop + size <= h) {
					var e = 0.0
					for (k in 1..7) {
						val sy = (candTop + k * cell).toInt()
						for (col in 0 until 8) {
							val x1 = (left + (col + 0.18f) * cell).toInt()
							val x2 = (left + (col + 0.82f) * cell).toInt()
							e += seamEnergy(buf, rowStride, pixelStride, x1, sy + seamOffset, x1, sy - seamOffset, w, h)
							e += seamEnergy(buf, rowStride, pixelStride, x2, sy + seamOffset, x2, sy - seamOffset, w, h)
						}
					}
					if (e > bestTopEnergy) {
						bestTopEnergy = e
						candBestTop = candTop
					}
				}
				dy += 2
			}

			var hHits = 0
			var hTotal = 0
			for (k in 1..7) {
				val sy = (candBestTop + k * cell).toInt()
				for (col in 0 until 8) {
					for (f in floatArrayOf(0.16f, 0.34f, 0.66f, 0.84f)) {
						val x = (left + (col + f) * cell).toInt()
						hTotal++
						if (seamEnergy(buf, rowStride, pixelStride, x, sy + seamOffset, x, sy - seamOffset, w, h) >= 14.0) {
							hHits++
						}
					}
				}
			}
			val hFrac = hHits.toDouble() / hTotal
			val avgRowEnergy = bestRunScore / max(1, bestEnd - bestStart)
			val confidence = hFrac * 100.0 + avgRowEnergy * 0.5 + if (scale == 1.0f) 8.0 else 0.0
			if (hFrac >= 0.44 && confidence > bestConfidence) {
				bestConfidence = confidence
				bestLeft = left
				bestTop = candBestTop
				bestSize = size
			}
		}

		if (bestSize <= 0f) return null

		// Stage 2: Fine-tune size, left, and top to within 1px for non-preset canvas/web board scales.
		fun scoreGridSeams(cl: Float, ct: Float, cs: Float): Double {
			val c = cs / 8f
			val fineOff = max(2, (c * 0.045f).toInt())
			var e = 0.0
			for (k in 1..7) {
				val sy = (ct + k * c).toInt()
				val sx = (cl + k * c).toInt()
				for (i in 0 until 8) {
					val px1 = (cl + (i + 0.18f) * c).toInt()
					val px2 = (cl + (i + 0.82f) * c).toInt()
					val py1 = (ct + (i + 0.18f) * c).toInt()
					val py2 = (ct + (i + 0.82f) * c).toInt()
					e += seamEnergy(buf, rowStride, pixelStride, px1, sy + fineOff, px1, sy - fineOff, w, h)
					e += seamEnergy(buf, rowStride, pixelStride, px2, sy + fineOff, px2, sy - fineOff, w, h)
					e += seamEnergy(buf, rowStride, pixelStride, sx + fineOff, py1, sx - fineOff, py1, w, h)
					e += seamEnergy(buf, rowStride, pixelStride, sx + fineOff, py2, sx - fineOff, py2, w, h)
				}
			}
			return e
		}

		val origEnergy = scoreGridSeams(bestLeft, bestTop, bestSize)
		var bestFineE = origEnergy
		var fineSize = bestSize
		var fineLeft = bestLeft
		var fineTop = bestTop
		val maxD = max(8, (minDim * 0.03f).toInt())
		val cx = bestLeft + bestSize / 2f
		val cy = bestTop + bestSize / 2f
		var ds = -maxD
		while (ds <= maxD) {
			if (ds != 0) {
				val cs = bestSize + ds
				if (cs in 80f..minDim) {
					val cl = (cx - cs / 2f).coerceIn(0f, max(0f, w - cs))
					val ct = (cy - cs / 2f).coerceIn(0f, max(0f, h - cs))
					val e = scoreGridSeams(cl, ct, cs)
					if (e > bestFineE && e > origEnergy * 1.04) {
						bestFineE = e
						fineSize = cs
						fineLeft = cl
						fineTop = ct
					}
				}
			}
			ds += 2
		}

		val cell = fineSize / 8f
		val fineOff = max(2, (cell * 0.045f).toInt())
		var bLE = -1.0
		var finalLeft = fineLeft
		for (dx in -6..6) {
			val cl = fineLeft + dx
			if (cl < 0f || cl + fineSize > w) continue
			var e = 0.0
			for (k in 1..7) {
				val sx = (cl + k * cell).toInt()
				for (r in 0 until 8) {
					val y1 = (fineTop + (r + 0.18f) * cell).toInt()
					val y2 = (fineTop + (r + 0.82f) * cell).toInt()
					e += seamEnergy(buf, rowStride, pixelStride, sx + fineOff, y1, sx - fineOff, y1, w, h)
					e += seamEnergy(buf, rowStride, pixelStride, sx + fineOff, y2, sx - fineOff, y2, w, h)
				}
			}
			if (e > bLE) {
				bLE = e
				finalLeft = cl
			}
		}

		var bTE = -1.0
		var finalTop = fineTop
		for (dy in -6..6) {
			val ct = fineTop + dy
			if (ct < 0f || ct + fineSize > h) continue
			var e = 0.0
			for (k in 1..7) {
				val sy = (ct + k * cell).toInt()
				for (col in 0 until 8) {
					val x1 = (finalLeft + (col + 0.18f) * cell).toInt()
					val x2 = (finalLeft + (col + 0.82f) * cell).toInt()
					e += seamEnergy(buf, rowStride, pixelStride, x1, sy + fineOff, x1, sy - fineOff, w, h)
					e += seamEnergy(buf, rowStride, pixelStride, x2, sy + fineOff, x2, sy - fineOff, w, h)
				}
			}
			if (e > bTE) {
				bTE = e
				finalTop = ct
			}
		}

		return RectF(finalLeft, finalTop, finalLeft + fineSize, finalTop + fineSize)
	}
}
