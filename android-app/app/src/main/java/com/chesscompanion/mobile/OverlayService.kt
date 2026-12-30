package com.chesscompanion.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.DisplayMetrics
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.Executors
import kotlin.math.abs

/**
 * Mode 2 foreground overlay service with full feature parity:
 * - Full-screen cutout-safe click-through red/green target boxes + multi-PV arrows over ANY app
 * - Background 2D checkerboard detector with live bounds tracking & self-overlay suppression
 * - Draggable circular floating bubble & rounded control panel (density-scaled)
 * - SharedPreferences persistence, ChessState validation (normal/capture/en passant/castling)
 * - Cached Lichess cloud eval with fast fallback to persistent local Stockfish 10 WASM/ASM
 */
class OverlayService : Service() {

	companion object {
		const val ACTION_START = "com.chesscompanion.mobile.ACTION_START_OVERLAY"
		const val ACTION_STOP = "com.chesscompanion.mobile.ACTION_STOP_OVERLAY"
		const val EXTRA_RESULT_CODE = "result_code"
		const val EXTRA_RESULT_DATA = "result_data"
		const val EXTRA_INITIAL_COLOR = "initial_color"
		private const val CHANNEL_ID = "cc_overlay_channel"
		private const val NOTIFICATION_ID = 1001
		private const val PREFS_NAME = "cc_overlay_prefs"
	}

	private val syncExecutor = Executors.newSingleThreadExecutor()
	private val syncDispatcher = syncExecutor.asCoroutineDispatcher()
	private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
	private lateinit var windowManager: WindowManager
	private var mediaProjection: MediaProjection? = null
	private var scanner: ScreenBoardScanner? = null
	private var stockfish: StockfishEngine? = null
	private val chessState = ChessState()
	@Volatile private var occupancySeq: Long = 0L
	private var lastBoundsSaveMs: Long = 0L

	private var arrowOverlay: ArrowOverlayView? = null
	private var calibrationView: CalibrationOverlayView? = null
	private var bubbleView: TextView? = null
	private var quickColorView: TextView? = null
	private var panelView: LinearLayout? = null
	private lateinit var bubbleParams: WindowManager.LayoutParams
	private lateinit var quickColorParams: WindowManager.LayoutParams
	private lateinit var panelParams: WindowManager.LayoutParams

	private val settings = OverlaySettings()
	private var orientationManuallyLocked: Boolean = false
	private var lastEval: EvalResult? = null
	private var lastDrawnBestMove: String? = null
	private var analyzingFen: String? = null
	private var lastScreenOcc: BooleanArray? = null
	private var lastScreenWhite: BooleanArray? = null
	private var lastScreenIgnore: BooleanArray? = null
	private var isOutOfSync: Boolean = false
	private var consecutiveMismatchFrames: Int = 0
	private var isScanning: Boolean = false
	private var isStopping: Boolean = false
	private var evalJobToken: Int = 0
	private val mainHandler = Handler(Looper.getMainLooper())
	private val mismatchRecheckRunnable = Runnable {
		if (isScanning && !isStopping) {
			scanner?.forceEmitNextFrame()
		}
	}

	private var statusText: TextView? = null
	private var bestMoveText: TextView? = null
	private var evalText: TextView? = null
	private var depthText: TextView? = null
	private var modeText: TextView? = null
	private var engineText: TextView? = null
	private var colorText: TextView? = null
	private var turnFilterText: TextView? = null
	private var multiLineText: TextView? = null
	private var maxDepthText: TextView? = null
	private var startBtn: Button? = null
	private var hideArrowsBtn: Button? = null
	private var fenDisplayView: TextView? = null
	private var whiteBtn: Button? = null
	private var blackBtn: Button? = null
	private var turnsBothBtn: Button? = null
	private var turnsMineBtn: Button? = null

	private fun dp(v: Float): Int = (v * resources.displayMetrics.density).toInt()

	private fun roundedBg(color: Int, radiusDp: Float, strokeColor: Int = 0, strokeDp: Float = 0f) =
		GradientDrawable().apply {
			setColor(color)
			cornerRadius = dp(radiusDp).toFloat()
			if (strokeColor != 0 && strokeDp > 0f) {
				setStroke(dp(strokeDp), strokeColor)
			}
		}

	private fun circleBg(color: Int) = GradientDrawable().apply {
		shape = GradientDrawable.OVAL
		setColor(color)
		setStroke(dp(1.5f), Color.argb(140, 0, 0, 0))
	}

	override fun onCreate() {
		super.onCreate()
		windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
		loadPrefs()
		createNotificationChannel()
		stockfish = StockfishEngine(
			context = this,
			onUpdate = { result ->
				if (!isScanning) return@StockfishEngine
				lastEval = result
				updateReadouts(result)
				redrawArrows()
			},
			onError = { msg ->
				statusText?.text = msg
			},
		)
	}

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		if (intent?.action == ACTION_STOP || (intent == null && mediaProjection == null)) {
			stopSelf()
			return START_NOT_STICKY
		}

		val notification = buildNotification()
		try {
			if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
				startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
			} else {
				startForeground(NOTIFICATION_ID, notification)
			}
		} catch (e: Exception) {
			Toast.makeText(this, "Overlay notification failed: ${e.message}", Toast.LENGTH_LONG).show()
			stopSelf()
			return START_NOT_STICKY
		}

		val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED) ?: Activity.RESULT_CANCELED
		val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
			intent?.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
		} else {
			@Suppress("DEPRECATION")
			intent?.getParcelableExtra(EXTRA_RESULT_DATA)
		}

		if (resultCode == Activity.RESULT_OK && resultData != null) {
			try {
				mediaProjection?.stop()
				val projMgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
				mediaProjection = projMgr.getMediaProjection(resultCode, resultData)
			} catch (e: Exception) {
				Toast.makeText(this, "Screen capture unavailable: ${e.message}", Toast.LENGTH_LONG).show()
			}
		}

		val initialColor = intent?.getStringExtra(EXTRA_INITIAL_COLOR)
		if (initialColor == "Black" || initialColor == "White") {
			settings.sideColor = if (initialColor == "Black") SideColor.BLACK else SideColor.WHITE
			orientationManuallyLocked = true
			savePrefs()
		}

		try {
			val alreadyRunning = bubbleView != null
			setupOverlays()
			if (initialColor == "Black" || initialColor == "White") {
				applySideColorSelection(settings.sideColor, fromAuto = false)
			}
			if (mediaProjection != null && resultCode == Activity.RESULT_OK && resultData != null) {
				if (alreadyRunning) {
					isOutOfSync = false
					consecutiveMismatchFrames = 0
					analyzingFen = null
					lastEval = null
					lastDrawnBestMove = null
					chessState.reset()
					if (initialColor == null) {
						orientationManuallyLocked = false
						scanner?.resetAutoOrientation(unlock = true)
					}
					scanner?.forceEmitNextFrame()
					updateBubbleState(active = isScanning, outOfSync = false)
					redrawArrows()
				}
				scanner?.attachAndStart(mediaProjection!!)
			}
		} catch (e: Exception) {
			Toast.makeText(this, "Could not show overlay: ${e.message}", Toast.LENGTH_LONG).show()
			stopSelf()
			return START_NOT_STICKY
		}
		return START_NOT_STICKY
	}

	override fun onConfigurationChanged(newConfig: Configuration) {
		super.onConfigurationChanged(newConfig)
		val metrics = getScreenMetrics()
		scanner?.updateDisplaySize(metrics.widthPixels, metrics.heightPixels, metrics.densityDpi)
		val defaultSize = minOf(metrics.widthPixels, metrics.heightPixels).toFloat()
		val defaultLeft = (metrics.widthPixels - defaultSize) / 2f
		val defaultTop = (metrics.heightPixels - defaultSize) / 2f
		settings.hasManualBounds = false
		settings.boardBounds = RectF(defaultLeft, defaultTop, defaultLeft + defaultSize, defaultTop + defaultSize)
		lastDrawnBestMove = null
		redrawArrows()

		panelView?.let { panel ->
			panelParams.width = (metrics.widthPixels * 0.88f).toInt().coerceAtMost(dp(340f))
			panelParams.x = panelParams.x.coerceIn(0, (metrics.widthPixels - panelParams.width).coerceAtLeast(0))
			panelParams.y = panelParams.y.coerceIn(0, (metrics.heightPixels - dp(80f)).coerceAtLeast(0))
			try {
				windowManager.updateViewLayout(panel, panelParams)
			} catch (_: Exception) {}
		}
		bubbleView?.let { bubble ->
			bubbleParams.x = bubbleParams.x.coerceIn(0, (metrics.widthPixels - bubbleParams.width).coerceAtLeast(0))
			bubbleParams.y = bubbleParams.y.coerceIn(0, (metrics.heightPixels - bubbleParams.height).coerceAtLeast(0))
			try {
				windowManager.updateViewLayout(bubble, bubbleParams)
			} catch (_: Exception) {}
		}
		quickColorView?.let { qc ->
			quickColorParams.x = (bubbleParams.x + dp(56f)).coerceIn(0, (metrics.widthPixels - qc.width).coerceAtLeast(0))
			quickColorParams.y = bubbleParams.y + dp(4f)
			try {
				windowManager.updateViewLayout(qc, quickColorParams)
			} catch (_: Exception) {}
		}
	}

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onDestroy() {
		super.onDestroy()
		mainHandler.removeCallbacks(mismatchRecheckRunnable)
		scanner?.release()
		stockfish?.destroy()
		mediaProjection?.stop()
		serviceScope.cancel()
		syncExecutor.shutdownNow()
		removeSafely(arrowOverlay)
		removeSafely(calibrationView)
		removeSafely(bubbleView)
		removeSafely(quickColorView)
		removeSafely(panelView)
	}

	private fun prefs() = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	private fun loadPrefs() {
		val p = prefs()
		settings.gameMode = if (p.getString("mode", "Standard") == "FEN") GameMode.FEN else GameMode.STANDARD
		settings.engineMode = if (p.getString("engine", "Single") == "ASM") EngineMode.ASM else EngineMode.SINGLE
		settings.sideColor = if (p.getString("color", "White") == "Black") SideColor.BLACK else SideColor.WHITE
		settings.turnFilter = if (p.getString("turn_filter", "Both") == "Mine") TurnFilter.MINE else TurnFilter.BOTH
		settings.multiLines = p.getInt("multilines", 3).coerceIn(1, 5)
		settings.maxDepth = p.getInt("maxdepth", -1)
		settings.arrowsHidden = p.getBoolean("hidden", false)
		val bLeft = p.getFloat("b_left", -1f)
		settings.hasManualBounds = p.getBoolean("has_manual_bounds", false)
		if (bLeft >= 0f) {
			settings.boardBounds = RectF(
				bLeft,
				p.getFloat("b_top", 0f),
				p.getFloat("b_right", 0f),
				p.getFloat("b_bottom", 0f),
			)
		}
	}

	private fun savePrefs() {
		prefs().edit().apply {
			putString("mode", settings.gameMode.label)
			putString("engine", settings.engineMode.label)
			putString("color", settings.sideColor.label)
			putString("turn_filter", settings.turnFilter.label)
			putInt("multilines", settings.multiLines)
			putInt("maxdepth", settings.maxDepth)
			putBoolean("hidden", settings.arrowsHidden)
			putBoolean("has_manual_bounds", settings.hasManualBounds)
			settings.boardBounds?.let { b ->
				putFloat("b_left", b.left)
				putFloat("b_top", b.top)
				putFloat("b_right", b.right)
				putFloat("b_bottom", b.bottom)
			}
			apply()
		}
	}

	private fun overlayWindowType(): Int =
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
			WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
		} else {
			@Suppress("DEPRECATION")
			WindowManager.LayoutParams.TYPE_PHONE
		}

	private fun applyFullscreenCutoutFlags(params: WindowManager.LayoutParams) {
		params.flags = params.flags or
			WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
			WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
			params.layoutInDisplayCutoutMode =
				WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
		}
	}

	private fun getScreenMetrics(): DisplayMetrics {
		val metrics = DisplayMetrics()
		@Suppress("DEPRECATION")
		windowManager.defaultDisplay.getRealMetrics(metrics)
		return metrics
	}

	private fun setupOverlays() {
		if (bubbleView != null) return
		stockfish?.attachOverlay(windowManager)
		val metrics = getScreenMetrics()
		if (settings.boardBounds == null) {
			val defaultSize = minOf(metrics.widthPixels, metrics.heightPixels).toFloat()
			val defaultLeft = (metrics.widthPixels - defaultSize) / 2f
			val defaultTop = (metrics.heightPixels - defaultSize) / 2f
			settings.boardBounds = RectF(defaultLeft, defaultTop, defaultLeft + defaultSize, defaultTop + defaultSize)
		}

		// 1. Full-screen click-through red/green box + arrow layer
		arrowOverlay = ArrowOverlayView(this)
		val arrowParams = WindowManager.LayoutParams(
			WindowManager.LayoutParams.MATCH_PARENT,
			WindowManager.LayoutParams.MATCH_PARENT,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
				WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
			PixelFormat.TRANSLUCENT,
		).apply {
			gravity = Gravity.TOP or Gravity.START
			x = 0
			y = 0
			applyFullscreenCutoutFlags(this)
		}
		windowManager.addView(arrowOverlay, arrowParams)

		// 2. Draggable circular floating toggle bubble
		val bubbleSize = dp(50f)
		val bubble = TextView(this).apply {
			text = "CC"
			textSize = 13.5f
			gravity = Gravity.CENTER
			setTextColor(Color.WHITE)
			background = circleBg(Color.rgb(46, 51, 58))
			alpha = 0.96f
			elevation = dp(6f).toFloat()
		}
		bubbleParams = WindowManager.LayoutParams(
			bubbleSize,
			bubbleSize,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
			PixelFormat.TRANSLUCENT,
		).apply {
			gravity = Gravity.TOP or Gravity.START
			x = dp(12f)
			y = dp(50f)
		}
		attachDragAndClick(bubble, bubbleParams) { togglePanel() }
		bubbleView = bubble
		windowManager.addView(bubble, bubbleParams)

		// 2b. Floating 1-tap W / B quick-switch chip beside CC bubble (no menu needed in blitz games!)
		val quickColorSize = dp(42f)
		val quickColor = TextView(this).apply {
			textSize = 13f
			gravity = Gravity.CENTER
			elevation = dp(6f).toFloat()
			alpha = 0.96f
		}
		quickColorParams = WindowManager.LayoutParams(
			quickColorSize,
			quickColorSize,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
			PixelFormat.TRANSLUCENT,
		).apply {
			gravity = Gravity.TOP or Gravity.START
			x = dp(68f)
			y = dp(54f)
		}
		attachDragAndClick(quickColor, quickColorParams) {
			val next = if (settings.sideColor == SideColor.WHITE) SideColor.BLACK else SideColor.WHITE
			applySideColorSelection(next, fromAuto = false)
		}
		quickColorView = quickColor
		windowManager.addView(quickColor, quickColorParams)
		updateQuickColorUi()

		// 3. Draggable expandable control panel (always non-focusable so games underneath never lose focus on Android 14!)
		val panelWidth = (metrics.widthPixels * 0.88f).toInt().coerceAtMost(dp(340f))
		panelParams = WindowManager.LayoutParams(
			panelWidth,
			WindowManager.LayoutParams.WRAP_CONTENT,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
				WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
			PixelFormat.TRANSLUCENT,
		).apply {
			gravity = Gravity.TOP or Gravity.START
			x = ((metrics.widthPixels - panelWidth) / 2).coerceAtLeast(0)
			y = dp(76f)
		}
		panelView = buildControlPanel()
		// Start visible so the user immediately sees the floating panel, Minimize, Calibrate & Start controls.
		panelView?.visibility = View.VISIBLE
		windowManager.addView(panelView, panelParams)
		panelView?.post { pushOverlayExclusionRects() }

		// 4. Instant background occupancy scanner wired to ChessState + continuous Both-Sides or Mine tracking
		scanner = ScreenBoardScanner(
			screenWidth = metrics.widthPixels,
			screenHeight = metrics.heightPixels,
			densityDpi = metrics.densityDpi,
			onOccupancyFrame = { occ, isWhite, ignoreMask ->
				val frameId = ++occupancySeq
				serviceScope.launch {
					if (!isScanning || frameId != occupancySeq) return@launch
					lastScreenOcc = occ
					lastScreenWhite = isWhite
					lastScreenIgnore = ignoreMask

					val bestUci = lastEval?.lines?.firstOrNull()?.moves?.firstOrNull()
					val evalTurnColor = lastEval?.fen?.split(" ")?.getOrNull(1)?.let {
						if (it == "b") SideColor.BLACK else SideColor.WHITE
					}
					val outcome = withContext(syncDispatcher) {
						chessState.evaluateOccupancyFrame(occ, isWhite, ignoreMask, bestUci, evalTurnColor)
					}
					if (!isScanning || frameId != occupancySeq) return@launch

					val applied = outcome.applied
					val fen = outcome.fen
					val turnColor = outcome.turnColor
					val shouldAnalyze = settings.turnFilter == TurnFilter.BOTH || turnColor == settings.sideColor
					if (applied.isNotEmpty()) {
						mainHandler.removeCallbacks(mismatchRecheckRunnable)
						consecutiveMismatchFrames = 0
						isOutOfSync = false
						updateBubbleState(active = true, outOfSync = false)
						fenDisplayView?.text = fen
						if (applied.first() == "RESET") {
							statusText?.text = "New game detected — reset."
						} else {
							statusText?.text = "Tracked: ${applied.joinToString(" ")}"
						}
						evaluateIfMyTurn(fen)
					} else {
						val mismatch = outcome.mismatch
						val colorMismatch = outcome.colorMismatch
						val cleanMatch = mismatch == 0 && colorMismatch <= 1
						val evalConsistent = outcome.evalConsistent
						if (!cleanMatch || !evalConsistent) {
							if (!evalConsistent) {
								clearActiveEval()
							}
							consecutiveMismatchFrames++
							val threshold = if (!evalConsistent || mismatch >= 2 || colorMismatch >= 2) 2 else 4
							mainHandler.removeCallbacks(mismatchRecheckRunnable)
							if (consecutiveMismatchFrames >= threshold) {
								isOutOfSync = true
								updateBubbleState(active = true, outOfSync = true)
								clearActiveEval()
								statusText?.text = if (!outcome.hasHistory) {
									"Mid-game board — tap Paste FEN or start new game"
								} else {
									"Out of sync (${mismatch}occ/${colorMismatch}col) — tap W↔B, Paste FEN, or Reset"
								}
								mainHandler.postDelayed(mismatchRecheckRunnable, 700L)
							} else {
								mainHandler.postDelayed(mismatchRecheckRunnable, 180L)
							}
						} else {
							mainHandler.removeCallbacks(mismatchRecheckRunnable)
							consecutiveMismatchFrames = 0
							isOutOfSync = false
							updateBubbleState(active = true, outOfSync = false)
							if (shouldAnalyze && analyzingFen != fen) {
								evaluateIfMyTurn(fen)
							} else if (!shouldAnalyze && analyzingFen != null) {
								evaluateIfMyTurn(fen)
							}
						}
					}
				}
			},
			onBoardDetected = { bounds ->
				serviceScope.launch {
					mainHandler.removeCallbacks(mismatchRecheckRunnable)
					settings.boardBounds = RectF(bounds)
					savePrefs()
					isScanning = true
					isOutOfSync = false
					consecutiveMismatchFrames = 0
					lastScreenOcc = null
					lastScreenWhite = null
					lastScreenIgnore = null
					analyzingFen = null
					scanner?.setDrawnArrows(emptyList())
					updateBubbleState(active = true, outOfSync = false)
					updateStartButton(true)
					statusText?.text = "Board found — syncing position..."
					pushOverlayExclusionRects()
					redrawArrows()
				}
			},
			onBoundsChanged = { bounds ->
				serviceScope.launch {
					settings.boardBounds = RectF(bounds)
					val nowMs = android.os.SystemClock.uptimeMillis()
					if (nowMs - lastBoundsSaveMs >= 1500L) {
						lastBoundsSaveMs = nowMs
						savePrefs()
					}
					pushOverlayExclusionRects()
					redrawArrows()
				}
			},
			onBoardLost = {
				serviceScope.launch {
					mainHandler.removeCallbacks(mismatchRecheckRunnable)
					clearActiveEval()
					isOutOfSync = false
					isScanning = false
					updateBubbleState(active = false, outOfSync = false)
					updateStartButton(false)
					statusText?.text = "Watching screen for a chessboard..."
				}
			},
			onOrientationDetected = { detectedSide ->
				serviceScope.launch {
					applySideColorSelection(detectedSide, fromAuto = true)
				}
			},
			onProjectionStopped = {
				serviceScope.launch {
					mainHandler.removeCallbacks(mismatchRecheckRunnable)
					mediaProjection = null
					isScanning = false
					isOutOfSync = false
					clearActiveEval()
					updateBubbleState(active = false, outOfSync = false)
					updateStartButton(false)
					statusText?.text = "Capture stopped — reopen app & choose 'Entire screen'"
					Toast.makeText(
						this@OverlayService,
						"Screen capture stopped. Re-start Screen Overlay and pick 'Entire screen'.",
						Toast.LENGTH_LONG,
					).show()
				}
			},
		).also {
			it.setOrientation(settings.sideColor)
			it.setManualOrientationLock(orientationManuallyLocked)
			pushOverlayExclusionRects()
			mediaProjection?.let { proj ->
				updateBubbleState(active = false, outOfSync = false)
				statusText?.text = "Watching screen for a chessboard..."
				it.setBounds(if (settings.hasManualBounds) settings.boardBounds else null)
				it.attachAndStart(proj)
			}
		}
	}

	private fun getViewScreenRect(view: View?): RectF? {
		if (view == null || view.visibility != View.VISIBLE || view.width <= 0 || view.height <= 0) return null
		val loc = IntArray(2)
		view.getLocationOnScreen(loc)
		return RectF(
			loc[0].toFloat(),
			loc[1].toFloat(),
			(loc[0] + view.width).toFloat(),
			(loc[1] + view.height).toFloat(),
		)
	}

	private fun RectF.unionOrNull(other: RectF?): RectF? {
		if (other == null) return this
		return RectF(
			minOf(left, other.left),
			minOf(top, other.top),
			maxOf(right, other.right),
			maxOf(bottom, other.bottom),
		)
	}

	private fun pushOverlayExclusionRects(settleDelayMs: Long = 0L) {
		val bubbleRect = getViewScreenRect(bubbleView)?.unionOrNull(getViewScreenRect(quickColorView)) ?: getViewScreenRect(quickColorView)
		val panelRect = getViewScreenRect(panelView)
		scanner?.setOverlayExclusionRects(bubbleRect, panelRect, settleDelayMs)
	}

	private fun updateQuickColorUi() {
		val isBlack = settings.sideColor == SideColor.BLACK
		quickColorView?.text = if (isBlack) "B" else "W"
		quickColorView?.setTextColor(if (isBlack) Color.WHITE else Color.rgb(17, 19, 21))
		quickColorView?.background = circleBg(
			if (isBlack) Color.rgb(31, 36, 43) else Color.rgb(243, 244, 246),
		)
		whiteBtn?.background = roundedBg(if (!isBlack) Color.rgb(16, 185, 129) else Color.rgb(46, 51, 58), 7f)
		whiteBtn?.setTextColor(if (!isBlack) Color.rgb(11, 13, 16) else Color.WHITE)
		blackBtn?.background = roundedBg(if (isBlack) Color.rgb(16, 185, 129) else Color.rgb(46, 51, 58), 7f)
		blackBtn?.setTextColor(if (isBlack) Color.rgb(11, 13, 16) else Color.WHITE)
	}

	private fun updateTurnFilterUi() {
		val isBoth = settings.turnFilter == TurnFilter.BOTH
		turnFilterText?.text = if (isBoth) "Arrows: Both sides (Green=You, Blue=Opp)" else "Arrows: My turn only"
		turnsBothBtn?.background = roundedBg(if (isBoth) Color.rgb(16, 185, 129) else Color.rgb(46, 51, 58), 7f)
		turnsBothBtn?.setTextColor(if (isBoth) Color.rgb(11, 13, 16) else Color.WHITE)
		turnsMineBtn?.background = roundedBg(if (!isBoth) Color.rgb(16, 185, 129) else Color.rgb(46, 51, 58), 7f)
		turnsMineBtn?.setTextColor(if (!isBoth) Color.rgb(11, 13, 16) else Color.WHITE)
	}

	private fun applyTurnFilterSelection(filter: TurnFilter) {
		settings.turnFilter = filter
		savePrefs()
		updateTurnFilterUi()
		analyzingFen = null
		if (isScanning) {
			evaluateIfMyTurn(chessState.toFen())
		} else {
			redrawArrows()
		}
	}

	private fun applySideColorSelection(color: SideColor, fromAuto: Boolean) {
		if (!fromAuto) {
			orientationManuallyLocked = true
			scanner?.setManualOrientationLock(true)
		}
		if (settings.sideColor == color && fromAuto) return
		settings.sideColor = color
		colorText?.text = "Bottom side: ${color.label}"
		lastScreenOcc = null
		lastScreenWhite = null
		lastScreenIgnore = null
		consecutiveMismatchFrames = 0
		isOutOfSync = false
		scanner?.setDrawnArrows(emptyList())
		scanner?.setOrientation(color)
		savePrefs()
		updateQuickColorUi()
		updateBubbleState(active = isScanning, outOfSync = false)
		statusText?.text = if (fromAuto) {
			"Auto-detected ${color.label} at bottom."
		} else {
			"Locked bottom side: ${color.label}."
		}
		analyzingFen = null
		if (isScanning) {
			evaluateIfMyTurn(chessState.toFen())
		} else {
			redrawArrows()
		}
	}

	private fun updateBubbleState(active: Boolean, outOfSync: Boolean = false) {
		val bgColor = when {
			!active -> Color.rgb(46, 51, 58)
			outOfSync -> Color.rgb(245, 158, 11) // Amber: tap CC -> Reset or paste FEN
			else -> Color.rgb(16, 185, 129) // Emerald: active & synced
		}
		bubbleView?.background = circleBg(bgColor)
		bubbleView?.setTextColor(if (active) Color.rgb(11, 13, 16) else Color.WHITE)
	}

	private fun updateBubbleActive(active: Boolean) {
		updateBubbleState(active = active, outOfSync = active && isOutOfSync)
	}

	private fun updateStartButton(active: Boolean) {
		startBtn?.text = if (active) "Stop hack" else "Start hack"
		startBtn?.background = roundedBg(
			if (active) Color.rgb(210, 0, 26) else Color.rgb(16, 185, 129),
			8f,
		)
		startBtn?.setTextColor(if (active) Color.WHITE else Color.rgb(11, 13, 16))
	}

	private fun buildControlPanel(): LinearLayout {
		val root = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			background = roundedBg(
				color = Color.argb(242, 26, 29, 33),
				radiusDp = 14f,
				strokeColor = Color.argb(40, 255, 255, 255),
				strokeDp = 1f,
			)
			setPadding(dp(12f), dp(10f), dp(12f), dp(12f))
		}

		// Draggable header bar (replaces PC #cc-dragger)
		val dragBar = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			background = roundedBg(Color.rgb(38, 42, 48), 9f)
			setPadding(dp(10f), dp(6f), dp(6f), dp(6f))
		}
		val title = TextView(this).apply {
			text = "ChessCompanion (drag)"
			textSize = 12.5f
			setTextColor(Color.WHITE)
			layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
		}
		val hideBtn = smallButton("Hide") { togglePanel() }.apply {
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.WRAP_CONTENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				leftMargin = dp(4f)
			}
		}
		val closeBtn = smallButton("Exit") { stopSelf() }.apply {
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.WRAP_CONTENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				leftMargin = dp(4f)
			}
		}
		dragBar.addView(title)
		dragBar.addView(hideBtn)
		dragBar.addView(closeBtn)
		attachDragAndClick(dragBar, panelParams) {}
		root.addView(dragBar)

		statusText = label("Watching screen for a chessboard...")
		root.addView(statusText)

		// Game mode
		modeText = label("Game mode: ${settings.gameMode.label}")
		root.addView(modeText)
		root.addView(
			row(
				smallButton("Standard") {
					settings.gameMode = GameMode.STANDARD
					modeText?.text = "Game mode: ${settings.gameMode.label}"
					savePrefs()
				},
				smallButton("FEN Mode") {
					settings.gameMode = GameMode.FEN
					modeText?.text = "Game mode: ${settings.gameMode.label}"
					savePrefs()
				},
			),
		)

		// Engine mode (Stockfish 10 Single WASM / ASM JS + Lichess cloud eval)
		engineText = label("Current engine: ${settings.engineMode.label}")
		root.addView(engineText)
		root.addView(
			row(
				smallButton("Single thread") {
					settings.engineMode = EngineMode.SINGLE
					engineText?.text = "Current engine: ${settings.engineMode.label}"
					savePrefs()
					analyzingFen = null
					if (isScanning) evaluateIfMyTurn(chessState.toFen())
				},
				smallButton("ASM") {
					settings.engineMode = EngineMode.ASM
					engineText?.text = "Current engine: ${settings.engineMode.label}"
					savePrefs()
					analyzingFen = null
					if (isScanning) evaluateIfMyTurn(chessState.toFen())
				},
			),
		)

		// Perspective color + Both-sides turn filter
		colorText = label("Bottom side: ${settings.sideColor.label}")
		root.addView(colorText)
		val wBtn = smallButton("White") { applySideColorSelection(SideColor.WHITE, fromAuto = false) }
		val bBtn = smallButton("Black") { applySideColorSelection(SideColor.BLACK, fromAuto = false) }
		whiteBtn = wBtn
		blackBtn = bBtn
		root.addView(row(wBtn, bBtn))
		updateQuickColorUi()

		turnFilterText = label("Arrows: Both sides (Green=You, Blue=Opp)")
		root.addView(turnFilterText)
		val bTurnsBtn = smallButton("Both sides") { applyTurnFilterSelection(TurnFilter.BOTH) }
		val mTurnsBtn = smallButton("My turn only") { applyTurnFilterSelection(TurnFilter.MINE) }
		turnsBothBtn = bTurnsBtn
		turnsMineBtn = mTurnsBtn
		root.addView(row(bTurnsBtn, mTurnsBtn))
		updateTurnFilterUi()

		// Multi lines stepper + Overlay toggle
		multiLineText = label("Multi lines: ${settings.multiLines}")
		root.addView(multiLineText)
		hideArrowsBtn = smallButton(if (settings.arrowsHidden) "Show Boxes" else "Hide Boxes") {
			settings.arrowsHidden = !settings.arrowsHidden
			hideArrowsBtn?.text = if (settings.arrowsHidden) "Show Boxes" else "Hide Boxes"
			savePrefs()
			redrawArrows()
		}
		root.addView(
			row(
				smallButton("-") {
					settings.multiLines = (settings.multiLines - 1).coerceAtLeast(1)
					multiLineText?.text = "Multi lines: ${settings.multiLines}"
					savePrefs()
					redrawArrows()
					analyzingFen = null
					if (isScanning) evaluateIfMyTurn(chessState.toFen())
				},
				smallButton("+") {
					settings.multiLines = (settings.multiLines + 1).coerceAtMost(5)
					multiLineText?.text = "Multi lines: ${settings.multiLines}"
					savePrefs()
					redrawArrows()
					analyzingFen = null
					if (isScanning) evaluateIfMyTurn(chessState.toFen())
				},
				hideArrowsBtn!!,
			),
		)

		// Max depth slider
		maxDepthText = label("Max depth: ${if (settings.maxDepth == -1) "∞" else settings.maxDepth}")
		root.addView(maxDepthText)
		val slider = SeekBar(this).apply {
			max = 30
			progress = if (settings.maxDepth == -1) 30 else (settings.maxDepth - 1).coerceIn(0, 29)
			setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
				override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
					val d = progress + 1
					settings.maxDepth = if (d >= 31) -1 else d
					maxDepthText?.text = "Max depth: ${if (settings.maxDepth == -1) "∞" else settings.maxDepth}"
				}
				override fun onStartTrackingTouch(sb: SeekBar?) {}
				override fun onStopTrackingTouch(sb: SeekBar?) {
					savePrefs()
					analyzingFen = null
					if (isScanning) evaluateIfMyTurn(chessState.toFen())
				}
			})
		}
		root.addView(slider)

		// Focus-safe FEN status readout (tap to copy; Paste FEN button below loads clipboard FEN without stealing game focus)
		val fenDisplay = TextView(this).apply {
			text = chessState.toFen()
			textSize = 10f
			setTextColor(Color.rgb(209, 213, 219))
			background = roundedBg(Color.rgb(17, 19, 21), 6f)
			setPadding(dp(8f), dp(5f), dp(8f), dp(5f))
			maxLines = 2
			setOnClickListener { copyToClipboard("FEN", chessState.toFen()) }
		}
		fenDisplayView = fenDisplay
		root.addView(fenDisplay)

		// Primary Start / Stop button with Stopping... state
		startBtn = smallButton("Start hack") {
			if (isStopping) return@smallButton
			if (isScanning) {
				isStopping = true
				startBtn?.text = "Stopping..."
				mainHandler.removeCallbacks(mismatchRecheckRunnable)
				evalJobToken++
				scanner?.pause()
				stockfish?.stop()
				serviceScope.launch {
					isScanning = false
					isStopping = false
					lastEval = null
					lastDrawnBestMove = null
					redrawArrows()
					updateBubbleActive(false)
					updateStartButton(false)
					statusText?.text = "Paused."
				}
			} else {
				isScanning = true
				updateBubbleActive(true)
				updateStartButton(true)
				analyzingFen = null
				if (mediaProjection != null) {
					scanner?.setBounds(if (settings.hasManualBounds) settings.boardBounds else null)
					scanner?.setOrientation(settings.sideColor)
					scanner?.forceEmitNextFrame()
					scanner?.resume()
					statusText?.text = "Tap Hide / CC to scan the board..."
					pushOverlayExclusionRects()
					redrawArrows()
				} else {
					evaluateIfMyTurn(chessState.toFen())
				}
			}
		}.apply {
			background = roundedBg(Color.rgb(16, 185, 129), 8f)
			setTextColor(Color.rgb(11, 13, 16))
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				topMargin = dp(6f)
				bottomMargin = dp(4f)
			}
		}
		root.addView(startBtn)

		root.addView(
			row(
				smallButton("Calibrate") { openCalibration() },
				smallButton("W↔B") {
					val parts = chessState.toFen().split(" ").toMutableList()
					if (parts.size >= 2) {
						parts[1] = if (parts[1] == "w") "b" else "w"
						chessState.loadFen(parts.joinToString(" "))
						mainHandler.removeCallbacks(mismatchRecheckRunnable)
						isOutOfSync = false
						consecutiveMismatchFrames = 0
						updateBubbleState(active = isScanning, outOfSync = false)
						val nextFen = chessState.toFen()
						fenDisplay.text = nextFen
						statusText?.text = "Turn flipped to ${if (parts[1] == "w") "White" else "Black"}."
						analyzingFen = null
						scanner?.forceEmitNextFrame()
						if (isScanning) evaluateIfMyTurn(nextFen)
					}
				},
				smallButton("Undo") {
					if (chessState.undo()) {
						mainHandler.removeCallbacks(mismatchRecheckRunnable)
						isOutOfSync = false
						consecutiveMismatchFrames = 0
						updateBubbleState(active = isScanning, outOfSync = false)
						fenDisplay.text = chessState.toFen()
						statusText?.text = "Reverted last move."
						scanner?.forceEmitNextFrame()
						if (isScanning) evaluateIfMyTurn(chessState.toFen())
					}
				},
				smallButton("Reset") {
					chessState.reset()
					mainHandler.removeCallbacks(mismatchRecheckRunnable)
					isOutOfSync = false
					consecutiveMismatchFrames = 0
					lastScreenOcc = null
					lastScreenWhite = null
					lastScreenIgnore = null
					orientationManuallyLocked = false
					scanner?.resetAutoOrientation(unlock = true)
					updateBubbleState(active = isScanning, outOfSync = false)
					fenDisplay.text = chessState.toFen()
					statusText?.text = "Reset to start position."
					scanner?.forceEmitNextFrame()
					if (isScanning) evaluateIfMyTurn(chessState.toFen())
				},
			),
		)

		// Readouts matching original popup
		bestMoveText = label("Best move: N/A")
		evalText = label("Eval (for white): 0")
		depthText = label("Depth: 0")
		root.addView(bestMoveText)
		root.addView(evalText)
		root.addView(depthText)

		// Copy FEN / Paste FEN / Copy PGN / Open in Lichess
		root.addView(
			row(
				smallButton("Copy FEN") {
					copyToClipboard("FEN", chessState.toFen())
				},
				smallButton("Paste FEN") {
					val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
					val clipText = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()?.trim().orEmpty()
					if (clipText.isNotEmpty() && chessState.loadFen(clipText)) {
						mainHandler.removeCallbacks(mismatchRecheckRunnable)
						isOutOfSync = false
						consecutiveMismatchFrames = 0
						updateBubbleState(active = isScanning, outOfSync = false)
						val nextFen = chessState.toFen()
						fenDisplay.text = nextFen
						statusText?.text = "Synced from pasted FEN."
						analyzingFen = null
						scanner?.forceEmitNextFrame()
						if (isScanning) evaluateIfMyTurn(nextFen) else redrawArrows()
					} else {
						Toast.makeText(this, "Copy a valid FEN first.", Toast.LENGTH_SHORT).show()
					}
				},
				smallButton("Copy PGN") {
					val pgn = chessState.toMoveListText().ifBlank { chessState.toFen() }
					copyToClipboard("PGN", pgn)
				},
				smallButton("Lichess") {
					val url = "https://lichess.org/analysis/standard/${chessState.toFen().replace(" ", "_")}"
					val i = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
						addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
					}
					startActivity(i)
				},
			),
		)

		return root
	}

	private fun openCalibration() {
		if (calibrationView != null) return
		panelView?.visibility = View.GONE
		// Pause scanning completely while the full-screen calibration frame is visible.
		scanner?.setOverlayExclusionRects(null, RectF(0f, 0f, 99999f, 99999f))
		val metrics = getScreenMetrics()
		val fallbackSize = minOf(metrics.widthPixels, metrics.heightPixels).toFloat()
		val initial = settings.boardBounds ?: RectF(
			(metrics.widthPixels - fallbackSize) / 2f,
			(metrics.heightPixels - fallbackSize) / 2f,
			(metrics.widthPixels + fallbackSize) / 2f,
			(metrics.heightPixels + fallbackSize) / 2f,
		)
		val view = CalibrationOverlayView(
			context = this,
			initialBounds = initial,
			onConfirm = { newBounds ->
				settings.boardBounds = RectF(newBounds)
				settings.hasManualBounds = true
				scanner?.setBounds(newBounds)
				savePrefs()
				removeSafely(calibrationView)
				calibrationView = null
				panelView?.visibility = View.VISIBLE
				panelView?.post { pushOverlayExclusionRects(settleDelayMs = 200L) }
				redrawArrows()
				statusText?.text = "Board grid calibrated (manual)."
			},
			onAuto = {
				settings.hasManualBounds = false
				scanner?.setBounds(null)
				scanner?.forceEmitNextFrame()
				savePrefs()
				removeSafely(calibrationView)
				calibrationView = null
				panelView?.visibility = View.VISIBLE
				panelView?.post { pushOverlayExclusionRects(settleDelayMs = 200L) }
				redrawArrows()
				statusText?.text = "Auto board detection enabled."
			},
			onCancel = {
				removeSafely(calibrationView)
				calibrationView = null
				panelView?.visibility = View.VISIBLE
				panelView?.post { pushOverlayExclusionRects(settleDelayMs = 200L) }
			},
		)
		val params = WindowManager.LayoutParams(
			WindowManager.LayoutParams.MATCH_PARENT,
			WindowManager.LayoutParams.MATCH_PARENT,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
			PixelFormat.TRANSLUCENT,
		).apply {
			gravity = Gravity.TOP or Gravity.START
			x = 0
			y = 0
			applyFullscreenCutoutFlags(this)
		}
		calibrationView = view
		windowManager.addView(view, params)
	}

	private fun clearActiveEval() {
		evalJobToken++
		analyzingFen = null
		stockfish?.stop()
		lastEval = null
		lastDrawnBestMove = null
		redrawArrows()
	}

	private fun evaluateIfMyTurn(fen: String) {
		val isMyTurn = chessState.getTurnColor() == settings.sideColor
		if (settings.turnFilter == TurnFilter.MINE && !isMyTurn) {
			clearActiveEval()
			bestMoveText?.text = "Best move: Waiting..."
			depthText?.text = "Depth: —"
			statusText?.text = "Opponent's turn — waiting..."
			return
		}
		if (analyzingFen == fen) return
		evaluatePosition(fen)
	}

	private fun evaluatePosition(fen: String) {
		val token = ++evalJobToken
		analyzingFen = fen
		stockfish?.stop()
		lastEval = null
		redrawArrows()

		val turnLabel = chessState.getTurnColor().label
		val isOppTurn = chessState.getTurnColor() != settings.sideColor
		val sideTag = if (isOppTurn) "Opp ($turnLabel)" else "Your ($turnLabel)"

		// Run local Stockfish immediately so suggestions appear in milliseconds without waiting on network!
		statusText?.text = "$sideTag — Analyzing (${settings.engineMode.label})..."
		stockfish?.onResume()
		stockfish?.analyze(
			fen = fen,
			engineMode = settings.engineMode,
			multiLines = settings.multiLines,
			maxDepth = settings.maxDepth,
		)

		// Race Lichess cloud eval in parallel for deeper book lines.
		serviceScope.launch {
			val cloud = withContext(Dispatchers.IO) {
				LichessClient.fetchCloudEval(fen, settings.multiLines)
			}
			if (token != evalJobToken || !isScanning) return@launch
			if (settings.turnFilter == TurnFilter.MINE && chessState.getTurnColor() != settings.sideColor) return@launch

			if (cloud != null && (settings.maxDepth == -1 || cloud.depth <= settings.maxDepth)) {
				val currentDepth = lastEval?.depth ?: 0
				if (cloud.depth >= currentDepth) {
					stockfish?.stop()
					lastEval = cloud
					updateReadouts(cloud)
					statusText?.text = "$sideTag — Cloud ready."
					redrawArrows()
				}
			}
		}
	}

	private fun updateReadouts(result: EvalResult) {
		val turnLabel = chessState.getTurnColor().label
		val isOppTurn = chessState.getTurnColor() != settings.sideColor
		bestMoveText?.text = if (isOppTurn) {
			"$turnLabel (Opp) → ${result.bestMove}"
		} else {
			"$turnLabel → ${result.bestMove}"
		}
		evalText?.text = "Eval (for white): ${result.evaluation}"
		depthText?.text = if (result.source == "cloud") {
			"Depth: ${result.depth} (cloud)"
		} else {
			"Depth: ${result.depth} (${result.source})"
		}
	}

	private fun copyToClipboard(label: String, text: String) {
		val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
		cm.setPrimaryClip(ClipData.newPlainText(label, text))
		Toast.makeText(this, "$label copied to clipboard.", Toast.LENGTH_SHORT).show()
	}

	private fun redrawArrows() {
		val isOppTurn = chessState.getTurnColor() != settings.sideColor
		val allowTurn = settings.turnFilter == TurnFilter.BOTH || !isOppTurn
		var linesToDraw = if (isOutOfSync || !allowTurn) emptyList() else (lastEval?.lines ?: emptyList())
		val bestUci = linesToDraw.firstOrNull()?.moves?.firstOrNull()
		if (bestUci == null) {
			linesToDraw = emptyList()
		}
		val visibleLines = if (settings.arrowsHidden) emptyList() else linesToDraw
		scanner?.setDrawnArrows(
			ArrowOverlayView.computeScreenArrows(
				bounds = settings.boardBounds,
				lines = visibleLines,
				maxArrows = settings.multiLines,
				perspective = settings.sideColor,
			),
		)
		lastDrawnBestMove = visibleLines.firstOrNull()?.moves?.firstOrNull()
		arrowOverlay?.update(
			bounds = settings.boardBounds,
			evalLines = linesToDraw,
			maxArrows = settings.multiLines,
			perspective = settings.sideColor,
			isHidden = settings.arrowsHidden,
			showGuide = !settings.arrowsHidden && isScanning,
			isOpponentTurn = isOppTurn,
		)
	}

	private fun togglePanel() {
		val p = panelView ?: return
		val willShow = p.visibility != View.VISIBLE
		p.visibility = if (willShow) View.VISIBLE else View.GONE
		if (willShow) {
			// Post so getLocationOnScreen/width/height reflect the visible panel immediately.
			p.post { pushOverlayExclusionRects() }
		} else {
			// Wait 200ms after hiding panel so MediaProjection compositor stops showing it before scanning again.
			pushOverlayExclusionRects(settleDelayMs = 200L)
			scanner?.forceEmitNextFrame()
		}
	}

	private fun label(text: String) = TextView(this).apply {
		this.text = text
		textSize = 11.5f
		setTextColor(Color.rgb(229, 231, 235))
		setPadding(0, dp(4f), 0, dp(1f))
	}

	private fun smallButton(text: String, onClick: () -> Unit) = Button(this).apply {
		this.text = text
		isAllCaps = false
		textSize = 11.5f
		setTextColor(Color.WHITE)
		background = roundedBg(Color.rgb(46, 51, 58), 7f)
		minWidth = 0
		minimumWidth = 0
		minHeight = dp(34f)
		minimumHeight = dp(34f)
		setPadding(dp(8f), dp(4f), dp(8f), dp(4f))
		layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
			setMargins(dp(2f), dp(2f), dp(2f), dp(2f))
		}
		setOnClickListener { onClick() }
	}

	private fun row(vararg views: View) = LinearLayout(this).apply {
		orientation = LinearLayout.HORIZONTAL
		views.forEach { addView(it) }
	}

	@SuppressLint("ClickableViewAccessibility")
	private fun attachDragAndClick(view: View, params: WindowManager.LayoutParams, onClick: () -> Unit) {
		var startX = 0
		var startY = 0
		var touchX = 0f
		var touchY = 0f
		var moved = false

		view.setOnTouchListener { _, event ->
			when (event.action) {
				MotionEvent.ACTION_DOWN -> {
					startX = params.x
					startY = params.y
					touchX = event.rawX
					touchY = event.rawY
					moved = false
					true
				}
				MotionEvent.ACTION_MOVE -> {
					val dx = (event.rawX - touchX).toInt()
					val dy = (event.rawY - touchY).toInt()
					if (abs(dx) > 10 || abs(dy) > 10) moved = true
					params.x = startX + dx
					params.y = startY + dy
					val targetView = when {
						view === bubbleView -> bubbleView
						view === quickColorView -> quickColorView
						else -> panelView
					}
					targetView?.let {
						try {
							windowManager.updateViewLayout(it, params)
							// Keep CC and W/B chips docked side-by-side when dragging either one.
							if (view === bubbleView) {
								quickColorParams.x = params.x + dp(56f)
								quickColorParams.y = params.y + dp(4f)
								quickColorView?.let { qc -> windowManager.updateViewLayout(qc, quickColorParams) }
							} else if (view === quickColorView) {
								bubbleParams.x = params.x - dp(56f)
								bubbleParams.y = params.y - dp(4f)
								bubbleView?.let { bv -> windowManager.updateViewLayout(bv, bubbleParams) }
							}
							pushOverlayExclusionRects()
						} catch (_: Exception) {
							// Ignore if view was removed during teardown
						}
					}
					true
				}
				MotionEvent.ACTION_UP -> {
					if (!moved) onClick()
					true
				}
				else -> false
			}
		}
	}

	private fun removeSafely(view: View?) {
		if (view != null) {
			try {
				windowManager.removeView(view)
			} catch (_: Exception) {
				// Ignore already removed view
			}
		}
	}

	private fun createNotificationChannel() {
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
			val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
			val channel = NotificationChannel(
				CHANNEL_ID,
				getString(R.string.notification_channel_name),
				NotificationManager.IMPORTANCE_LOW,
			)
			mgr.createNotificationChannel(channel)
		}
	}

	private fun buildNotification(): Notification {
		val stopIntent = Intent(this, OverlayService::class.java).apply { action = ACTION_STOP }
		val stopPending = PendingIntent.getService(
			this,
			0,
			stopIntent,
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
		)
		return NotificationCompat.Builder(this, CHANNEL_ID)
			.setContentTitle(getString(R.string.notification_title))
			.setContentText(getString(R.string.notification_text))
			.setSmallIcon(R.drawable.ic_launcher)
			.addAction(0, "Stop", stopPending)
			.setOngoing(true)
			.build()
	}
}
