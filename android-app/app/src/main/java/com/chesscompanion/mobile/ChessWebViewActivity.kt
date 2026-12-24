package com.chesscompanion.mobile

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * Mode 1: Direct 1:1 port of zecarxus/ChessCompanionV1 inside an Android WebView.
 * - Loads https://www.chess.com
 * - Serves bundled Stockfish 10 WASM/ASM same-origin at /__cc_engine__/ via shouldInterceptRequest
 * - Bridges chrome.runtime fetchData calls natively (zero CORS)
 * - Injects compiled content.bundle.min.js with touch dragging & native ClipboardManager
 * - Includes floating PC/Mob toggle (desktop UA) and CC toggle (replaces Shift+A)
 */
class ChessWebViewActivity : AppCompatActivity() {

	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
	private lateinit var webView: WebView
	private var extensionBundleJs: String = ""
	private var localManifestJson: String = """{"version":"1.62"}"""
	private var defaultUserAgent: String = ""
	private var desktopMode: Boolean = false

	@SuppressLint("SetJavaScriptEnabled")
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		extensionBundleJs = readAsset("content.bundle.min.js") ?: ""
		localManifestJson = readAsset("manifest.json") ?: localManifestJson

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
			defaultUserAgent = settings.userAgentString
			addJavascriptInterface(NativeBridge(), "ChessCompanionNative")
			webChromeClient = WebChromeClient()
			webViewClient = object : WebViewClient() {
				override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
					val url = request?.url ?: return null
					val host = url.host ?: return null
					val path = url.path ?: return null
					if (host.endsWith("chess.com") && path.startsWith("/__cc_engine__/")) {
						val fileName = url.lastPathSegment ?: return null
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
					if (uri.host?.contains("lichess.org") == true) {
						startActivity(Intent(Intent.ACTION_VIEW, uri))
						return true
					}
					return false
				}

				override fun onPageFinished(view: WebView?, url: String?) {
					super.onPageFinished(view, url)
					if (url?.contains("chess.com") == true) {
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

		// Floating controls: PC/Mobile layout toggle + CC menu minimize/expand toggle (keeps red/green boxes visible!)
		val controls = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.CENTER_VERTICAL
		}

		val pcBtn = TextView(this).apply {
			text = "PC"
			textSize = 12f
			gravity = Gravity.CENTER
			setTextColor(Color.WHITE)
			background = android.graphics.drawable.GradientDrawable().apply {
				shape = android.graphics.drawable.GradientDrawable.OVAL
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
			background = android.graphics.drawable.GradientDrawable().apply {
				shape = android.graphics.drawable.GradientDrawable.OVAL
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
		webView.loadUrl("https://www.chess.com/play/computer")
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
				var origOpen = window.open;
				window.open = function(url) {
					if (url && typeof url === "string") {
						window.ChessCompanionNative.openExternal(url);
						return null;
					}
					return origOpen ? origOpen.apply(window, arguments) : null;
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
			runOnUiThread {
				startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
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
		webView.destroy()
	}
}
