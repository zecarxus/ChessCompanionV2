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
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.RectF
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.util.DisplayMetrics
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Mode 2 foreground overlay service with full feature parity:
 * - Transparent click-through multi-PV arrow overlay over ANY chess app
 * - Draggable floating bubble & draggable control panel
 * - SharedPreferences persistence (mirrors PC localStorage)
 * - MediaProjection 8x8 board delta tracking + ChessState (FEN/PGN/castling/en passant/undo/reset)
 * - Lichess cloud eval with automatic fallback to local headless Stockfish 10 WASM/ASM
 */
class OverlayService : Service() {

	companion object {
		const val ACTION_START = "com.chesscompanion.mobile.ACTION_START_OVERLAY"
		const val ACTION_STOP = "com.chesscompanion.mobile.ACTION_STOP_OVERLAY"
		const val EXTRA_RESULT_CODE = "result_code"
		const val EXTRA_RESULT_DATA = "result_data"
		private const val CHANNEL_ID = "cc_overlay_channel"
		private const val NOTIFICATION_ID = 1001
		private const val PREFS_NAME = "cc_overlay_prefs"
	}

	private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
	private lateinit var windowManager: WindowManager
	private var mediaProjection: MediaProjection? = null
	private var scanner: ScreenBoardScanner? = null
	private var stockfish: StockfishEngine? = null
	private val chessState = ChessState()

	private var arrowOverlay: ArrowOverlayView? = null
	private var calibrationView: CalibrationOverlayView? = null
	private var bubbleView: TextView? = null
	private var panelView: LinearLayout? = null
	private lateinit var bubbleParams: WindowManager.LayoutParams
	private lateinit var panelParams: WindowManager.LayoutParams

	private val settings = OverlaySettings()
	private var lastEval: EvalResult? = null
	private var isScanning: Boolean = false
	private var isStopping: Boolean = false
	private var evalJobToken: Int = 0

	private var statusText: TextView? = null
	private var bestMoveText: TextView? = null
	private var evalText: TextView? = null
	private var depthText: TextView? = null
	private var modeText: TextView? = null
	private var engineText: TextView? = null
	private var colorText: TextView? = null
	private var multiLineText: TextView? = null
	private var maxDepthText: TextView? = null
	private var startBtn: Button? = null
	private var fenInputView: EditText? = null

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
		if (intent?.action == ACTION_STOP) {
			stopSelf()
			return START_NOT_STICKY
		}

		val notification = buildNotification()
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
			startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
		} else {
			startForeground(NOTIFICATION_ID, notification)
		}

		val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED) ?: Activity.RESULT_CANCELED
		val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
			intent?.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
		} else {
			@Suppress("DEPRECATION")
			intent?.getParcelableExtra(EXTRA_RESULT_DATA)
		}

		if (resultCode == Activity.RESULT_OK && resultData != null) {
			val projMgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
			mediaProjection = projMgr.getMediaProjection(resultCode, resultData)
		}

		setupOverlays()
		return START_STICKY
	}

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onDestroy() {
		super.onDestroy()
		scanner?.stop()
		stockfish?.destroy()
		mediaProjection?.stop()
		serviceScope.cancel()
		removeSafely(arrowOverlay)
		removeSafely(calibrationView)
		removeSafely(bubbleView)
		removeSafely(panelView)
	}

	private fun prefs() = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	private fun loadPrefs() {
		val p = prefs()
		settings.gameMode = if (p.getString("mode", "Standard") == "FEN") GameMode.FEN else GameMode.STANDARD
		settings.engineMode = if (p.getString("engine", "Single") == "ASM") EngineMode.ASM else EngineMode.SINGLE
		settings.sideColor = if (p.getString("color", "White") == "Black") SideColor.BLACK else SideColor.WHITE
		settings.multiLines = p.getInt("multilines", 3).coerceIn(1, 5)
		settings.maxDepth = p.getInt("maxdepth", -1)
		settings.arrowsHidden = p.getBoolean("hidden", false)
		val bLeft = p.getFloat("b_left", -1f)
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
			putInt("multilines", settings.multiLines)
			putInt("maxdepth", settings.maxDepth)
			putBoolean("hidden", settings.arrowsHidden)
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

	private fun getScreenMetrics(): DisplayMetrics {
		val metrics = DisplayMetrics()
		@Suppress("DEPRECATION")
		windowManager.defaultDisplay.getRealMetrics(metrics)
		return metrics
	}

	private fun setupOverlays() {
		if (bubbleView != null) return
		val metrics = getScreenMetrics()
		if (settings.boardBounds == null) {
			val defaultSize = metrics.widthPixels.toFloat()
			val defaultTop = (metrics.heightPixels - defaultSize) / 2f
			settings.boardBounds = RectF(0f, defaultTop, defaultSize, defaultTop + defaultSize)
		}

		// 1. Click-through arrow layer
		arrowOverlay = ArrowOverlayView(this)
		val arrowParams = WindowManager.LayoutParams(
			WindowManager.LayoutParams.MATCH_PARENT,
			WindowManager.LayoutParams.MATCH_PARENT,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
				WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
				WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
			PixelFormat.TRANSLUCENT,
		)
		windowManager.addView(arrowOverlay, arrowParams)

		// 2. Draggable floating toggle bubble
		val bubble = TextView(this).apply {
			text = "CC"
			textSize = 14f
			gravity = Gravity.CENTER
			setTextColor(Color.rgb(11, 13, 16))
			setBackgroundColor(Color.rgb(16, 185, 129))
			setPadding(24, 24, 24, 24)
			alpha = 0.92f
		}
		bubbleParams = WindowManager.LayoutParams(
			114,
			114,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
			PixelFormat.TRANSLUCENT,
		).apply {
			gravity = Gravity.TOP or Gravity.START
			x = 24
			y = 240
		}
		attachDragAndClick(bubble, bubbleParams) { togglePanel() }
		bubbleView = bubble
		windowManager.addView(bubble, bubbleParams)

		// 3. Draggable expandable control panel preserving all original features
		panelView = buildControlPanel()
		panelView?.visibility = View.GONE
		panelParams = WindowManager.LayoutParams(
			(metrics.widthPixels * 0.88f).toInt().coerceAtMost(840),
			WindowManager.LayoutParams.WRAP_CONTENT,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
			PixelFormat.TRANSLUCENT,
		).apply {
			gravity = Gravity.TOP or Gravity.START
			x = ((metrics.widthPixels - (metrics.widthPixels * 0.88f).toInt().coerceAtMost(840)) / 2).coerceAtLeast(0)
			y = 120
		}
		windowManager.addView(panelView, panelParams)

		// 4. Screen scanner wired to ChessState move tracker & auto-start on chessboard detection
		scanner = ScreenBoardScanner(
			screenWidth = metrics.widthPixels,
			screenHeight = metrics.heightPixels,
			densityDpi = metrics.densityDpi,
			onDeltaDetected = { changed ->
				serviceScope.launch {
					val moveUci = when (changed.size) {
						2 -> {
							val pair = changed.toList()
							chessState.applyDeltaPair(pair[0], pair[1])
						}
						4 -> chessState.applyCastlingDelta(changed)
						else -> null
					}
					if (moveUci != null) {
						val fen = chessState.toFen()
						fenInputView?.setText(fen)
						statusText?.text = "Tracked move: $moveUci"
						evaluatePosition(fen)
					} else {
						statusText?.text = "Delta ${changed.joinToString("/")} — tap Undo or enter FEN if out of sync."
					}
				}
			},
			onBoardDetected = { bounds ->
				serviceScope.launch {
					settings.boardBounds = bounds
					savePrefs()
					isScanning = true
					bubbleView?.setBackgroundColor(Color.rgb(16, 185, 129))
					bubbleView?.setTextColor(Color.rgb(11, 13, 16))
					startBtn?.text = "Stop hack"
					startBtn?.setBackgroundColor(Color.rgb(210, 0, 26))
					startBtn?.setTextColor(Color.WHITE)
					statusText?.text = "Chessboard detected — engine started."
					evaluatePosition(chessState.toFen())
				}
			},
			onBoardLost = {
				serviceScope.launch {
					evalJobToken++
					stockfish?.stop()
					isScanning = false
					lastEval = null
					redrawArrows()
					bubbleView?.setBackgroundColor(Color.rgb(46, 51, 58))
					bubbleView?.setTextColor(Color.WHITE)
					startBtn?.text = "Start hack"
					startBtn?.setBackgroundColor(Color.rgb(16, 185, 129))
					startBtn?.setTextColor(Color.rgb(11, 13, 16))
					statusText?.text = "Watching screen for a chessboard..."
				}
			},
		).also {
			it.setOrientation(settings.sideColor)
			// Auto-arm screen watcher immediately once Start Screen Overlay is tapped
			mediaProjection?.let { proj ->
				bubbleView?.setBackgroundColor(Color.rgb(46, 51, 58))
				bubbleView?.setTextColor(Color.WHITE)
				statusText?.text = "Watching screen for a chessboard..."
				it.setBounds(settings.boardBounds)
				it.start(proj)
			}
		}
	}

	private fun buildControlPanel(): LinearLayout {
		val root = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setBackgroundColor(Color.argb(244, 26, 29, 33))
			setPadding(24, 18, 24, 22)
		}

		// Draggable header bar (replaces PC #cc-dragger)
		val dragBar = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
			setBackgroundColor(Color.rgb(38, 42, 48))
			setPadding(20, 12, 12, 12)
		}
		val title = TextView(this).apply {
			text = "ChessCompanion (drag bar)"
			textSize = 13f
			setTextColor(Color.WHITE)
			layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
		}
		val hideBtn = smallButton("Hide") { togglePanel() }
		val closeBtn = smallButton("Exit") { stopSelf() }
		dragBar.addView(title)
		dragBar.addView(hideBtn)
		dragBar.addView(closeBtn)
		attachDragAndClick(dragBar, panelParams) {}
		root.addView(dragBar)

		statusText = label("Calibrate grid over board, then tap Start hack.")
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
					if (isScanning) evaluatePosition(chessState.toFen())
				},
				smallButton("ASM") {
					settings.engineMode = EngineMode.ASM
					engineText?.text = "Current engine: ${settings.engineMode.label}"
					savePrefs()
					if (isScanning) evaluatePosition(chessState.toFen())
				},
			),
		)

		// Perspective color
		colorText = label("Current color: ${settings.sideColor.label}")
		root.addView(colorText)
		root.addView(
			row(
				smallButton("White") {
					settings.sideColor = SideColor.WHITE
					colorText?.text = "Current color: ${settings.sideColor.label}"
					scanner?.setOrientation(settings.sideColor)
					savePrefs()
					redrawArrows()
				},
				smallButton("Black") {
					settings.sideColor = SideColor.BLACK
					colorText?.text = "Current color: ${settings.sideColor.label}"
					scanner?.setOrientation(settings.sideColor)
					savePrefs()
					redrawArrows()
				},
			),
		)

		// Multi lines stepper + Arrow overlay toggle
		multiLineText = label("Multi lines: ${settings.multiLines}")
		root.addView(multiLineText)
		root.addView(
			row(
				smallButton("-") {
					settings.multiLines = (settings.multiLines - 1).coerceAtLeast(1)
					multiLineText?.text = "Multi lines: ${settings.multiLines}"
					savePrefs()
					redrawArrows()
					if (isScanning) evaluatePosition(chessState.toFen())
				},
				smallButton("+") {
					settings.multiLines = (settings.multiLines + 1).coerceAtMost(5)
					multiLineText?.text = "Multi lines: ${settings.multiLines}"
					savePrefs()
					redrawArrows()
					if (isScanning) evaluatePosition(chessState.toFen())
				},
				smallButton(if (settings.arrowsHidden) "Show" else "Hide Arrows") {
					settings.arrowsHidden = !settings.arrowsHidden
					savePrefs()
					redrawArrows()
				},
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
					if (isScanning) evaluatePosition(chessState.toFen())
				}
			})
		}
		root.addView(slider)

		// Optional FEN sync box
		val fenInput = EditText(this).apply {
			hint = "Position FEN (auto-tracked or paste)"
			setTextColor(Color.WHITE)
			setHintTextColor(Color.GRAY)
			textSize = 10.5f
			setText(chessState.toFen())
		}
		fenInputView = fenInput
		root.addView(fenInput)

		// Primary Start / Stop button with Stopping... state
		startBtn = smallButton("Start hack") {
			if (isStopping) return@smallButton
			val entered = fenInput.text.toString().trim()
			if (entered.isNotEmpty() && entered != chessState.toFen()) {
				chessState.loadFen(entered)
			}
			if (isScanning) {
				isStopping = true
				startBtn?.text = "Stopping..."
				evalJobToken++
				scanner?.stop()
				stockfish?.stop()
				serviceScope.launch {
					isScanning = false
					isStopping = false
					startBtn?.text = "Start hack"
					startBtn?.setBackgroundColor(Color.rgb(16, 185, 129))
					startBtn?.setTextColor(Color.rgb(11, 13, 16))
					lastEval = null
					redrawArrows()
					statusText?.text = "Stopped."
				}
			} else {
				isScanning = true
				startBtn?.text = "Stop hack"
				startBtn?.setBackgroundColor(Color.rgb(210, 0, 26))
				startBtn?.setTextColor(Color.WHITE)
				mediaProjection?.let { proj ->
					scanner?.setBounds(settings.boardBounds)
					scanner?.setOrientation(settings.sideColor)
					scanner?.start(proj)
				}
				evaluatePosition(chessState.toFen())
			}
		}.apply {
			setBackgroundColor(Color.rgb(16, 185, 129))
			setTextColor(Color.rgb(11, 13, 16))
		}
		root.addView(startBtn)

		root.addView(
			row(
				smallButton("Calibrate") { openCalibration() },
				smallButton("Undo") {
					if (chessState.undo()) {
						fenInput.setText(chessState.toFen())
						statusText?.text = "Reverted last move."
						if (isScanning) evaluatePosition(chessState.toFen())
					}
				},
				smallButton("Reset") {
					chessState.reset()
					fenInput.setText(chessState.toFen())
					statusText?.text = "Reset to start position."
					if (isScanning) evaluatePosition(chessState.toFen())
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

		// Copy FEN / Copy PGN / Open in Lichess
		root.addView(
			row(
				smallButton("Copy FEN") {
					copyToClipboard("FEN", chessState.toFen())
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
		val initial = settings.boardBounds ?: RectF(0f, 300f, 1000f, 1300f)
		val view = CalibrationOverlayView(
			context = this,
			initialBounds = initial,
			onConfirm = { newBounds ->
				settings.boardBounds = newBounds
				scanner?.setBounds(newBounds)
				savePrefs()
				removeSafely(calibrationView)
				calibrationView = null
				panelView?.visibility = View.VISIBLE
				redrawArrows()
				statusText?.text = "Board grid calibrated."
			},
			onCancel = {
				removeSafely(calibrationView)
				calibrationView = null
				panelView?.visibility = View.VISIBLE
			},
		)
		val params = WindowManager.LayoutParams(
			WindowManager.LayoutParams.MATCH_PARENT,
			WindowManager.LayoutParams.MATCH_PARENT,
			overlayWindowType(),
			WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
			PixelFormat.TRANSLUCENT,
		)
		calibrationView = view
		windowManager.addView(view, params)
	}

	private fun evaluatePosition(fen: String) {
		val token = ++evalJobToken
		stockfish?.stop()
		statusText?.text = "Checking cloud eval..."

		serviceScope.launch {
			val cloud = withContext(Dispatchers.IO) {
				LichessClient.fetchCloudEval(fen, settings.multiLines)
			}
			if (token != evalJobToken) return@launch

			if (cloud != null && (settings.maxDepth == -1 || cloud.depth <= settings.maxDepth)) {
				lastEval = cloud
				updateReadouts(cloud)
				statusText?.text = "Cloud evaluation ready."
				redrawArrows()
				return@launch
			}

			// Fallback to local Stockfish 10 WASM/ASM engine inside OverlayService!
			statusText?.text = "Running local Stockfish (${settings.engineMode.label})..."
			stockfish?.analyze(
				fen = fen,
				engineMode = settings.engineMode,
				multiLines = settings.multiLines,
				maxDepth = settings.maxDepth,
			)
		}
	}

	private fun updateReadouts(result: EvalResult) {
		bestMoveText?.text = "Best move: ${result.bestMove}"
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
		arrowOverlay?.update(
			bounds = settings.boardBounds,
			evalLines = lastEval?.lines ?: emptyList(),
			maxArrows = settings.multiLines,
			perspective = settings.sideColor,
			isHidden = settings.arrowsHidden,
			showGuide = !settings.arrowsHidden && isScanning,
		)
	}

	private fun togglePanel() {
		val p = panelView ?: return
		p.visibility = if (p.visibility == View.VISIBLE) View.GONE else View.VISIBLE
	}

	private fun label(text: String) = TextView(this).apply {
		this.text = text
		textSize = 11.5f
		setTextColor(Color.rgb(229, 231, 235))
		setPadding(0, 6, 0, 2)
	}

	private fun smallButton(text: String, onClick: () -> Unit) = Button(this).apply {
		this.text = text
		isAllCaps = false
		textSize = 11.5f
		setTextColor(Color.WHITE)
		setBackgroundColor(Color.rgb(46, 51, 58))
		layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
			setMargins(4, 3, 4, 3)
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
					if (kotlin.math.abs(dx) > 10 || kotlin.math.abs(dy) > 10) moved = true
					params.x = startX + dx
					params.y = startY + dy
					val targetView = if (view === bubbleView) bubbleView else panelView
					targetView?.let { windowManager.updateViewLayout(it, params) }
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
