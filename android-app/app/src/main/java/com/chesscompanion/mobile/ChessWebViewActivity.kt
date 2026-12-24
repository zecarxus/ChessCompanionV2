package com.chesscompanion.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * Mode 1: Direct 1:1 port of zecarxus/ChessCompanionV1 inside an Android WebView.
 * - Loads Chess.com by default, or any http/https chess link passed via EXTRA_START_URL
 * - Serves bundled Stockfish 10 WASM/ASM same-origin at /__cc_engine__/ via shouldInterceptRequest
 * - Bridges chrome.runtime fetchData calls natively (zero CORS)
 * - Injects compiled content.bundle.min.js with touch dragging & native ClipboardManager
 * - Includes floating URL switcher, PC/Mob toggle (desktop UA), and CC toggle (replaces Shift+A)
 */
class ChessWebViewActivity : AppCompatActivity() {

	companion object {
		const val EXTRA_START_URL = "start_url"
		const val DEFAULT_URL = "https://www.chess.com/play/computer"

		fun normalizeUrl(raw: String?): String? {
			val trimmed = raw?.trim().orEmpty()
			if (trimmed.isEmpty()) return null
			val lower = trimmed.lowercase()
			if (lower.startsWith("javascript:") ||
				lower.startsWith("file:") ||
				lower.startsWith("content:") ||
				lower.startsWith("data:") ||
				lower.startsWith("intent:")
			) {
				return null
			}
			val withScheme = if (lower.startsWith("http://") || lower.startsWith("https://")) {
				trimmed
			} else {
				"https://$trimmed"
			}
			val uri = try {
				Uri.parse(withScheme)
			} catch (_: Exception) {
				return null
			}
			val scheme = uri.scheme?.lowercase() ?: return null
			val host = uri.host?.lowercase() ?: return null
			if (scheme != "http" && scheme != "https") return null
			if (!host.contains(".") && host != "localhost") return null
			return uri.toString()
		}
	}

	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
	private lateinit var webView: WebView
	private var extensionBundleJs: String = ""
	private var localManifestJson: String = """{"version":"1.62"}"""
	private var defaultUserAgent: String = ""
	private var desktopMode: Boolean = false
	private var colorBtn: TextView? = null
	private var nativeEngine: StockfishEngine? = null
	@Volatile private var nativeSearchId: Int = 0

	private val overlayProjectionLauncher =
		registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
			if (result.resultCode == Activity.RESULT_OK && result.data != null) {
				val serviceIntent = Intent(this, OverlayService::class.java).apply {
					action = OverlayService.ACTION_START
					putExtra(OverlayService.EXTRA_RESULT_CODE, result.resultCode)
					putExtra(OverlayService.EXTRA_RESULT_DATA, result.data)
				}
				ContextCompat.startForegroundService(this, serviceIntent)
				Toast.makeText(this, "Screen Overlay active over this site.", Toast.LENGTH_SHORT).show()
			} else {
				Toast.makeText(this, "Screen capture permission denied.", Toast.LENGTH_SHORT).show()
			}
		}

	private val overlayNotifLauncher =
		registerForActivityResult(ActivityResultContracts.RequestPermission()) {
			val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
			overlayProjectionLauncher.launch(mgr.createScreenCaptureIntent())
		}

	private fun startScreenOverlayInPlace() {
		if (!Settings.canDrawOverlays(this)) {
			Toast.makeText(this, "Allow 'Display over other apps' first.", Toast.LENGTH_LONG).show()
			startActivity(
				Intent(
					Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
					Uri.parse("package:$packageName"),
				),
			)
			return
		}
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
			ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
		) {
			overlayNotifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
			return
		}
		val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
		overlayProjectionLauncher.launch(mgr.createScreenCaptureIntent())
	}

	@SuppressLint("SetJavaScriptEnabled")
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		extensionBundleJs = readAsset("content.bundle.min.js") ?: ""
		localManifestJson = readAsset("manifest.json") ?: localManifestJson

		nativeEngine = StockfishEngine(
			context = this,
			onUpdate = { result ->
				val sid = nativeSearchId
				val linesArr = JSONArray()
				for (line in result.lines) {
					val mArr = JSONArray()
					for (m in line.moves) mArr.put(m)
					linesArr.put(
						JSONObject()
							.put("moves", mArr)
							.put("evaluation", line.evaluation),
					)
				}
				val payload = JSONObject()
					.put("searchId", sid)
					.put("depth", result.depth)
					.put("evaluation", result.evaluation)
					.put("lines", linesArr)
					.toString()
				webView.evaluateJavascript("if (window.__ccOnNativeEval) window.__ccOnNativeEval($payload);", null)
			},
			onError = {},
		)

		val root = FrameLayout(this).apply {
			setBackgroundColor(Color.rgb(17, 19, 21))
		}

		webView = WebView(this).apply {
			settings.javaScriptEnabled = true
			settings.domStorageEnabled = true
			settings.databaseEnabled = true
			settings.cacheMode = WebSettings.LOAD_DEFAULT
			settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
			settings.useWideViewPort = true
			settings.loadWithOverviewMode = true
			settings.mediaPlaybackRequiresUserGesture = false
			settings.javaScriptCanOpenWindowsAutomatically = true
			CookieManager.getInstance().setAcceptCookie(true)
			CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
			defaultUserAgent = settings.userAgentString
			addJavascriptInterface(NativeBridge(), "ChessCompanionNative")
			webChromeClient = WebChromeClient()
			webViewClient = object : WebViewClient() {
				override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
					val url = request?.url ?: return null
					val scheme = url.scheme?.lowercase() ?: return null
					val path = url.path ?: return null
					if ((scheme == "http" || scheme == "https") && path.startsWith("/__cc_engine__/")) {
						val fileName = url.lastPathSegment ?: return null
						if (fileName.contains("..") || fileName.contains('/') || fileName.contains('\\')) {
							return null
						}
						val mime = when {
							fileName.endsWith(".wasm") -> "application/wasm"
							fileName.endsWith(".js") -> "application/javascript"
							else -> "application/octet-stream"
						}
						return try {
							WebResourceResponse(mime, "UTF-8", assets.open("engine/$fileName"))
						} catch (_: Exception) {
							null
						}
					}
					return super.shouldInterceptRequest(view, request)
				}

				override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
					val uri = request?.url ?: return false
					val scheme = uri.scheme?.lowercase() ?: return true
					// Keep http/https chess sites (including Lichess) right inside WebView;
					// explicit "Open in Lichess" button uses window.open -> openExternal().
					return scheme != "http" && scheme != "https"
				}

				override fun onPageFinished(view: WebView?, url: String?) {
					super.onPageFinished(view, url)
					if (url?.startsWith("http://") == true || url?.startsWith("https://") == true) {
						injectExtension()
					}
				}
			}
		}

		root.addView(
			webView,
			FrameLayout.LayoutParams(
				FrameLayout.LayoutParams.MATCH_PARENT,
				FrameLayout.LayoutParams.MATCH_PARENT,
			),
		)

		val density = resources.displayMetrics.density
		fun dp(v: Float) = (v * density).toInt()

		// Floating controls: URL switcher + PC/Mobile layout toggle + CC menu toggle
		val controls = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
		}

		val quickColorBtn = TextView(this).apply {
			text = "W"
			textSize = 12.5f
			gravity = Gravity.CENTER
			setTextColor(Color.rgb(17, 19, 21))
			background = GradientDrawable().apply {
				shape = GradientDrawable.OVAL
				setColor(Color.rgb(243, 244, 246))
				setStroke(dp(1.2f), Color.argb(140, 0, 0, 0))
			}
			elevation = dp(4f).toFloat()
			setOnClickListener {
				webView.evaluateJavascript("if (window.ccToggleColor) window.ccToggleColor();", null)
			}
		}
		colorBtn = quickColorBtn

		val urlBtn = TextView(this).apply {
			text = "URL"
			textSize = 11f
			gravity = Gravity.CENTER
			setTextColor(Color.WHITE)
			background = GradientDrawable().apply {
				shape = GradientDrawable.OVAL
				setColor(Color.argb(235, 38, 42, 48))
				setStroke(dp(1.2f), Color.argb(120, 255, 255, 255))
			}
			elevation = dp(4f).toFloat()
			setOnClickListener { showUrlDialog() }
		}

		val pcBtn = TextView(this).apply {
			text = "PC"
			textSize = 12f
			gravity = Gravity.CENTER
			setTextColor(Color.WHITE)
			background = GradientDrawable().apply {
				shape = GradientDrawable.OVAL
				setColor(Color.argb(235, 38, 42, 48))
				setStroke(dp(1.2f), Color.argb(120, 255, 255, 255))
			}
			elevation = dp(4f).toFloat()
			setOnClickListener {
				desktopMode = !desktopMode
				text = if (desktopMode) "Mob" else "PC"
				webView.settings.userAgentString = if (desktopMode) {
					"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
				} else {
					defaultUserAgent
				}
				webView.reload()
			}
		}

		val toggleBtn = TextView(this).apply {
			text = "CC"
			textSize = 13f
			gravity = Gravity.CENTER
			setTextColor(Color.rgb(11, 13, 16))
			background = GradientDrawable().apply {
				shape = GradientDrawable.OVAL
				setColor(Color.rgb(16, 185, 129))
				setStroke(dp(1.5f), Color.argb(140, 0, 0, 0))
			}
			elevation = dp(5f).toFloat()
			alpha = 0.96f
			setOnClickListener {
				webView.evaluateJavascript("if (window.ccToggleOverlay) window.ccToggleOverlay();", null)
			}
		}

		controls.addView(
			quickColorBtn,
			LinearLayout.LayoutParams(dp(42f), dp(42f)).apply { rightMargin = dp(8f) },
		)
		controls.addView(
			urlBtn,
			LinearLayout.LayoutParams(dp(42f), dp(42f)).apply { rightMargin = dp(8f) },
		)
		controls.addView(
			pcBtn,
			LinearLayout.LayoutParams(dp(42f), dp(42f)).apply { rightMargin = dp(8f) },
		)
		controls.addView(toggleBtn, LinearLayout.LayoutParams(dp(46f), dp(46f)))

		val btnParams = FrameLayout.LayoutParams(
			FrameLayout.LayoutParams.WRAP_CONTENT,
			FrameLayout.LayoutParams.WRAP_CONTENT,
		).apply {
			gravity = Gravity.BOTTOM or Gravity.END
			setMargins(0, 0, dp(12f), dp(18f))
		}
		root.addView(controls, btnParams)

		setContentView(root)
		val startUrl = normalizeUrl(intent?.getStringExtra(EXTRA_START_URL)) ?: DEFAULT_URL
		webView.loadUrl(startUrl)
	}

	private fun showUrlDialog() {
		val density = resources.displayMetrics.density
		val pad = (16f * density).toInt()
		val container = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(pad, pad / 2, pad, pad / 4)
		}
		val input = EditText(this).apply {
			inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
			isSingleLine = true
			hint = "https://lichess.org or https://chesspoint.org"
			setText(webView.url ?: DEFAULT_URL)
			setSelection(text.length)
		}
		val presetsRow = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				bottomMargin = (8f * density).toInt()
			}
		}
		val presets = listOf(
			"Chess.com" to "https://www.chess.com/play/computer",
			"Lichess" to "https://lichess.org",
			"ChessPoint" to "https://chesspoint.org",
		)
		for ((label, targetUrl) in presets) {
			val btn = android.widget.Button(this).apply {
				text = label
				isAllCaps = false
				textSize = 11.5f
				setOnClickListener {
					input.setText(targetUrl)
					input.setSelection(targetUrl.length)
				}
			}
			presetsRow.addView(
				btn,
				LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
			)
		}
		container.addView(presetsRow)
		container.addView(input)

		AlertDialog.Builder(this)
			.setTitle("Open Chess Website")
			.setMessage("Supports Chess.com, Lichess, ChessPoint, and universal DOM chessboards. Canvas-only sites need Screen Overlay mode.")
			.setView(container)
			.setPositiveButton("Go") { _, _ ->
				val target = normalizeUrl(input.text?.toString())
				if (target == null) {
					Toast.makeText(this, "Enter a valid http or https link.", Toast.LENGTH_SHORT).show()
				} else {
					webView.loadUrl(target)
				}
			}
			.setNegativeButton("Cancel", null)
			.show()
	}

	private fun injectExtension() {
		if (extensionBundleJs.isBlank()) return
		val shim = """
			(function() {
				if (window.__ccShimReady) return;
				window.__ccShimReady = true;
				window.__ccLocalEngineReady = true;
				window.__ccCallbacks = {};
				window.__ccCbSeq = 0;
				window.__ccResolveCb = function(id, payload) {
					var cb = window.__ccCallbacks[id];
					if (cb) {
						delete window.__ccCallbacks[id];
						cb(payload);
					}
				};
				window.chrome = window.chrome || {};
				window.chrome.runtime = {
					getURL: function(path) { return "https://local.chesscompanion/" + path; },
					sendMessage: function(msg, callback) {
						var id = "cb_" + (++window.__ccCbSeq);
						window.__ccCallbacks[id] = callback || function() {};
						if (msg && msg.id === "fetchData" && typeof msg.url === "string") {
							window.ChessCompanionNative.fetchData(msg.url, id);
						} else {
							window.__ccResolveCb(id, { error: "Unsupported message", response: null });
						}
					}
				};
			})();
		""".trimIndent()

		webView.evaluateJavascript(shim) {
			webView.evaluateJavascript(extensionBundleJs, null)
		}
	}

	private inner class NativeBridge {
		@JavascriptInterface
		fun fetchData(url: String, callbackId: String) {
			scope.launch {
				val payloadJson = if (url.endsWith("/manifest.json")) {
					val manifestObj = JSONObject(localManifestJson)
					JSONObject().put("error", JSONObject.NULL).put("response", manifestObj).toString()
				} else {
					val raw = LichessClient.fetchRawJson(url)
					if (raw == null) {
						JSONObject().put("error", "Fetch failed").put("response", JSONObject.NULL).toString()
					} else {
						try {
							JSONObject().put("error", JSONObject.NULL).put("response", JSONObject(raw)).toString()
						} catch (_: Exception) {
							JSONObject().put("error", "Invalid JSON").put("response", JSONObject.NULL).toString()
						}
					}
				}
				val escapedId = JSONObject.quote(callbackId)
				runOnUiThread {
					webView.evaluateJavascript("window.__ccResolveCb($escapedId, $payloadJson);", null)
				}
			}
		}

		@JavascriptInterface
		fun copyText(text: String) {
			val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
			cm.setPrimaryClip(ClipData.newPlainText("ChessCompanion", text))
		}

		@JavascriptInterface
		fun openExternal(url: String) {
			val safeUrl = normalizeUrl(url) ?: return
			runOnUiThread {
				startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl)))
			}
		}

		@JavascriptInterface
		fun onColorUpdated(color: String) {
			val isBlack = color == "Black"
			val density = resources.displayMetrics.density
			val strokeW = (1.2f * density).toInt()
			runOnUiThread {
				colorBtn?.text = if (isBlack) "B" else "W"
				colorBtn?.setTextColor(if (isBlack) Color.WHITE else Color.rgb(17, 19, 21))
				colorBtn?.background = GradientDrawable().apply {
					shape = GradientDrawable.OVAL
					setColor(if (isBlack) Color.rgb(31, 36, 43) else Color.rgb(243, 244, 246))
					setStroke(strokeW, if (isBlack) Color.argb(160, 255, 255, 255) else Color.argb(140, 0, 0, 0))
				}
			}
		}

		@JavascriptInterface
		fun startNativeAnalysis(
			searchId: Int,
			fen: String,
			@Suppress("UNUSED_PARAMETER") turn: String,
			engineMode: String,
			multiPv: Int,
			maxDepth: Int,
		) {
			nativeSearchId = searchId
			val mode = if (engineMode == "ASM") EngineMode.ASM else EngineMode.SINGLE
			nativeEngine?.analyze(
				fen = fen,
				engineMode = mode,
				multiLines = multiPv.coerceIn(1, 5),
				maxDepth = maxDepth,
			)
		}

		@JavascriptInterface
		fun stopNativeAnalysis() {
			nativeSearchId++
			nativeEngine?.stop()
		}

		@JavascriptInterface
		fun launchScreenOverlay() {
			runOnUiThread {
				startScreenOverlayInPlace()
			}
		}
	}

	private fun readAsset(name: String): String? {
		return try {
			assets.open(name).bufferedReader().use { it.readText() }
		} catch (_: Exception) {
			null
		}
	}

	@Deprecated("Deprecated in Java")
	override fun onBackPressed() {
		if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
	}

	override fun onDestroy() {
		super.onDestroy()
		scope.cancel()
		nativeEngine?.destroy()
		webView.destroy()
	}
}
