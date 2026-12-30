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
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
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
		const val EXTRA_SITE_MODE = "site_mode"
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
	private var hideNamesBtn: TextView? = null
	private var fillLoginBtn: TextView? = null
	private var fpsBtn: TextView? = null
	private var turboFps: Boolean = true
	private var lastPromptedLoginKey: String = ""
	private var lastCookieSnapshotMs: Long = 0L
	private var lastStorageCaptureMs: Long = 0L
	private var lastKnownUrl: String = DEFAULT_URL
	private val idbReloadedHosts = HashSet<String>()
	private var nativeEngine: StockfishEngine? = null
	@Volatile private var nativeSearchId: Int = 0
	private var popupDialog: AlertDialog? = null
	private var popupWebView: WebView? = null
	private var pendingOverlayColor: String? = null
	private var siteMode: String = ""

	private fun maybeSnapshotCookiesAsync(url: String?, force: Boolean = false) {
		val now = System.currentTimeMillis()
		if (!force && now - lastCookieSnapshotMs < 3_000L) return
		lastCookieSnapshotMs = now
		RememberMeStore.snapshotCookiesFromWebViewAsync(this, url, flushCookieManager = force)
	}

	private val overlayProjectionLauncher =
		registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
			if (result.resultCode == Activity.RESULT_OK && result.data != null) {
				val serviceIntent = Intent(this, OverlayService::class.java).apply {
					action = OverlayService.ACTION_START
					putExtra(OverlayService.EXTRA_RESULT_CODE, result.resultCode)
					putExtra(OverlayService.EXTRA_RESULT_DATA, result.data)
					pendingOverlayColor?.let { putExtra(OverlayService.EXTRA_INITIAL_COLOR, it) }
				}
				pendingOverlayColor = null
				ContextCompat.startForegroundService(this, serviceIntent)
				Toast.makeText(this, "Screen Overlay active over this site.", Toast.LENGTH_SHORT).show()
			} else {
				pendingOverlayColor = null
				Toast.makeText(this, "Screen capture permission denied.", Toast.LENGTH_SHORT).show()
			}
		}

	private val overlayNotifLauncher =
		registerForActivityResult(ActivityResultContracts.RequestPermission()) {
			val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
			overlayProjectionLauncher.launch(mgr.createScreenCaptureIntent())
		}

	private fun startScreenOverlayInPlace(initialColor: String? = null) {
		pendingOverlayColor = initialColor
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
		RememberMeStore.hydrateIfRestored(this)
		turboFps = getSharedPreferences("cc_overlay_prefs", Context.MODE_PRIVATE)
			.getBoolean("chesspoint_turbo_fps", true)

		extensionBundleJs = readAsset("content.bundle.min.js") ?: ""
		localManifestJson = readAsset("manifest.json") ?: localManifestJson
		siteMode = intent?.getStringExtra(EXTRA_SITE_MODE)?.lowercase().orEmpty()

		nativeEngine = StockfishEngine(
			context = this,
			onUpdate = { result ->
				val sid = if (result.tag != 0) result.tag else nativeSearchId
				if (sid != nativeSearchId) return@StockfishEngine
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
					.put("fen", result.fen)
					.put("depth", result.depth)
					.put("evaluation", result.evaluation)
					.put("lines", linesArr)
					.toString()
				if (!isFinishing && !isDestroyed) {
					try {
						webView.evaluateJavascript("if (window.__ccOnNativeEval) window.__ccOnNativeEval($payload);", null)
					} catch (_: Throwable) {}
				}
			},
			onError = {},
		)

		val root = FrameLayout(this).apply {
			setBackgroundColor(Color.rgb(17, 19, 21))
		}
		nativeEngine?.attachToContainer(root)

		fun sanitizeUa(raw: String): String =
			raw.replace("; wv)", ")").replace("Version/4.0 ", "")

		fun handleExternalScheme(uri: Uri): Boolean {
			val scheme = uri.scheme?.lowercase() ?: return true
			if (scheme == "http" || scheme == "https") return false
			if (scheme == "javascript" || scheme == "about" || scheme == "blob" || scheme == "data") return true
			try {
				val intent = if (scheme == "intent") {
					Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
				} else {
					Intent(Intent.ACTION_VIEW, uri)
				}
				intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
				startActivity(intent)
			} catch (_: Exception) {
				Toast.makeText(this, "Could not open $scheme link on this device.", Toast.LENGTH_SHORT).show()
			}
			return true
		}

		fun isAuthOrCaptchaHost(url: String?): Boolean {
			val host = try { Uri.parse(url ?: "").host?.lowercase().orEmpty() } catch (_: Exception) { "" }
			return host.contains("accounts.google.") ||
				host.contains("oauth.telegram.") ||
				host.contains("appleid.apple.") ||
				host.contains("challenges.cloudflare.") ||
				host.contains("facebook.com") ||
				host.contains("discord.com") ||
				host.contains("github.com")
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
			settings.setSupportMultipleWindows(true)
			defaultUserAgent = sanitizeUa(settings.userAgentString)
			settings.userAgentString = defaultUserAgent
			if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
				importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_YES
			}
			CookieManager.getInstance().setAcceptCookie(true)
			CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
			addJavascriptInterface(NativeBridge(), "ChessCompanionNative")
			webChromeClient = object : WebChromeClient() {
				override fun onCreateWindow(
					view: WebView?,
					isDialog: Boolean,
					isUserGesture: Boolean,
					resultMsg: Message?,
				): Boolean {
					val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
					popupDialog?.dismiss()
					popupWebView?.destroy()

					val child = WebView(this@ChessWebViewActivity).apply {
						settings.javaScriptEnabled = true
						settings.domStorageEnabled = true
						settings.databaseEnabled = true
						settings.cacheMode = WebSettings.LOAD_DEFAULT
						settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
						settings.useWideViewPort = true
						settings.loadWithOverviewMode = true
						settings.javaScriptCanOpenWindowsAutomatically = true
						settings.setSupportMultipleWindows(true)
						settings.userAgentString = this@ChessWebViewActivity.webView.settings.userAgentString
						isFocusable = true
						isFocusableInTouchMode = true
						if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
							importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_YES
						}
						CookieManager.getInstance().setAcceptCookie(true)
						CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
						layoutParams = FrameLayout.LayoutParams(
							ViewGroup.LayoutParams.MATCH_PARENT,
							(resources.displayMetrics.heightPixels * 0.72f).toInt(),
						)
						webChromeClient = object : WebChromeClient() {
							override fun onCloseWindow(window: WebView?) {
								maybeSnapshotCookiesAsync(window?.url, force = true)
								popupDialog?.dismiss()
								popupDialog = null
								popupWebView?.destroy()
								popupWebView = null
							}
						}
						webViewClient = object : WebViewClient() {
							override fun shouldOverrideUrlLoading(v: WebView?, req: WebResourceRequest?): Boolean {
								val u = req?.url ?: return false
								return handleExternalScheme(u)
							}

							override fun onPageFinished(v: WebView?, url: String?) {
								super.onPageFinished(v, url)
								maybeSnapshotCookiesAsync(url, force = true)
							}

							override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
								popupDialog?.dismiss()
								popupDialog = null
								popupWebView?.destroy()
								popupWebView = null
								return true
							}
						}
					}

					val dialog = AlertDialog.Builder(this@ChessWebViewActivity)
						.setView(child)
						.setNegativeButton("Close") { d, _ ->
							d.dismiss()
							maybeSnapshotCookiesAsync(popupWebView?.url, force = true)
							popupWebView?.destroy()
							popupWebView = null
							popupDialog = null
						}
						.setOnDismissListener {
							maybeSnapshotCookiesAsync(popupWebView?.url, force = true)
							popupWebView?.destroy()
							popupWebView = null
							popupDialog = null
						}
						.create()
					popupWebView = child
					popupDialog = dialog
					dialog.show()
					// AlertDialog sets FLAG_NOT_FOCUSABLE / FLAG_ALT_FOCUSABLE_IM when there is no EditText;
					// clearing them lets users type emails/passwords inside OAuth login popups.
					dialog.window?.clearFlags(
						android.view.WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
							android.view.WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM,
					)
					child.requestFocus()

					transport.webView = child
					resultMsg.sendToTarget()
					return true
				}

				override fun onCloseWindow(window: WebView?) {
					maybeSnapshotCookiesAsync(window?.url, force = true)
					popupDialog?.dismiss()
					popupDialog = null
					popupWebView?.destroy()
					popupWebView = null
				}
			}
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
						val isWasm = fileName.endsWith(".wasm")
						val mime = when {
							isWasm -> "application/wasm"
							fileName.endsWith(".js") -> "application/javascript"
							else -> "application/octet-stream"
						}
						val headers = mapOf(
							"Access-Control-Allow-Origin" to "*",
							"Cache-Control" to "public, max-age=86400",
						)
						return try {
							WebResourceResponse(
								mime,
								if (isWasm) null else "UTF-8",
								200,
								"OK",
								headers,
								assets.open("engine/$fileName"),
							)
						} catch (_: Exception) {
							null
						}
					}
					return super.shouldInterceptRequest(view, request)
				}

				private val webglPreserveHookJs = """
					(function() {
						if (window.__ccWebglHooked) return;
						window.__ccWebglHooked = true;
						function needsCanvasPreserve() {
							try {
								return window.localStorage.getItem("cc-chesspoint-mode") === "canvas";
							} catch (e) {
								return false;
							}
						}
						function wrapProto(Proto) {
							if (!Proto || !Proto.prototype || !Proto.prototype.getContext) return;
							var orig = Proto.prototype.getContext;
							Proto.prototype.getContext = function(type, attrs) {
								if ((type === "webgl2" || type === "webgl" || type === "experimental-webgl") && needsCanvasPreserve()) {
									var next = {};
									if (attrs && typeof attrs === "object") {
										for (var k in attrs) next[k] = attrs[k];
									}
									next.preserveDrawingBuffer = true;
									return orig.call(this, type, next);
								}
								return orig.call(this, type, attrs);
							};
						}
						if (typeof HTMLCanvasElement !== "undefined") wrapProto(HTMLCanvasElement);
						if (typeof OffscreenCanvas !== "undefined") wrapProto(OffscreenCanvas);
					})();
				""".trimIndent()

				private fun buildDprPerfHookJs(enableTurbo: Boolean): String {
					val flag = if (enableTurbo) "true" else "false"
					return """
						(function() {
							window.__ccTurboDpr = $flag;
							if (window.__ccDprHooked) return;
							window.__ccDprHooked = true;
							var nativeDpr = Number(window.devicePixelRatio) || 1;
							window.__ccNativeDpr = nativeDpr;
							if (nativeDpr > 1.75) {
								var capped = Math.min(1.6, nativeDpr);
								try {
									Object.defineProperty(window, "devicePixelRatio", {
										configurable: true,
										get: function() { return window.__ccTurboDpr ? capped : nativeDpr; }
									});
								} catch (e) {}
							}
						})();
					""".trimIndent()
				}

				private fun buildStorageRestoreScript(pendingStorageJson: String): String {
					return """
						(function() {
							try {
								if (!window.location || !window.location.hostname) return "NO_ORIGIN";
								var data = $pendingStorageJson;
								var added = 0;
								for (var k in data) {
									if (Object.prototype.hasOwnProperty.call(data, k) && !window.localStorage.getItem(k)) {
										window.localStorage.setItem(k, String(data[k]));
										added++;
									}
								}
								return added > 0 ? "APPLIED_NEW" : "APPLIED";
							} catch (e) {
								return "ERR";
							}
						})();
					""".trimIndent()
				}

				private fun buildIndexedDbRestoreScript(pendingIdbJson: String): String {
					return """
						(function() {
							try {
								if (!window.indexedDB || !window.location || !window.location.hostname) return;
								if (window.__ccIdbRestoreRunning) return;
								window.__ccIdbRestoreRunning = true;
								var payload = $pendingIdbJson;
								var dbNames = Object.keys(payload || {});
								if (!dbNames.length) {
									window.__ccIdbRestoreRunning = false;
									return;
								}
								var pendingDbs = dbNames.length;
								var totalAdded = 0;
								function finishOne() {
									pendingDbs--;
									if (pendingDbs <= 0) {
										window.__ccIdbRestoreRunning = false;
										if (window.ChessCompanionNative && window.ChessCompanionNative.onIndexedDbRestored) {
											window.ChessCompanionNative.onIndexedDbRestored(window.location.hostname || "", totalAdded > 0);
										}
									}
								}
								dbNames.forEach(function(dbName) {
									var spec = payload[dbName];
									var stores = (spec && spec.stores) || [];
									if (!stores.length) { finishOne(); return; }
									try {
										var probeReq = window.indexedDB.open(dbName);
										probeReq.onerror = function() { finishOne(); };
										probeReq.onsuccess = function() {
											var db = probeReq.result;
											var missingStores = stores.filter(function(st) {
												return !db.objectStoreNames.contains(st.name);
											});
											var nextVersion = Math.max(1, (db.version || 0) + 1);
											db.close();
											function writeEntries(targetDb) {
												try {
													var writeNames = stores.map(function(s) { return s.name; }).filter(function(n) {
														return targetDb.objectStoreNames.contains(n);
													});
													if (!writeNames.length) { targetDb.close(); finishOne(); return; }
													var tx = targetDb.transaction(writeNames, "readwrite");
													stores.forEach(function(st) {
														if (!targetDb.objectStoreNames.contains(st.name)) return;
														var os = tx.objectStore(st.name);
														var entries = st.entries || [];
														entries.forEach(function(item) {
															try {
																var existingReq = os.get(item.key);
																existingReq.onsuccess = function() {
																	if (existingReq.result === undefined) {
																		try {
																			if (st.keyPath !== null && st.keyPath !== undefined) {
																				os.put(item.val);
																			} else {
																				os.put(item.val, item.key);
																			}
																			totalAdded++;
																		} catch (ePut) {}
																	}
																};
															} catch (eGet) {}
														});
													});
													tx.oncomplete = function() { targetDb.close(); finishOne(); };
													tx.onerror = function() { targetDb.close(); finishOne(); };
												} catch (eTx) {
													try { targetDb.close(); } catch (eC) {}
													finishOne();
												}
											}
											if (missingStores.length > 0) {
												var upgReq = window.indexedDB.open(dbName, nextVersion);
												upgReq.onupgradeneeded = function(ev) {
													var udb = ev.target.result;
													missingStores.forEach(function(st) {
														try {
															var opts = {};
															if (st.keyPath !== null && st.keyPath !== undefined) opts.keyPath = st.keyPath;
															if (st.autoIncrement) opts.autoIncrement = true;
															udb.createObjectStore(st.name, opts);
														} catch (eCs) {}
													});
												};
												upgReq.onsuccess = function() { writeEntries(upgReq.result); };
												upgReq.onerror = function() { finishOne(); };
											} else {
												var openReq = window.indexedDB.open(dbName);
												openReq.onsuccess = function() { writeEntries(openReq.result); };
												openReq.onerror = function() { finishOne(); };
											}
										};
									} catch (eDb) {
										finishOne();
									}
								});
							} catch (e) {
								window.__ccIdbRestoreRunning = false;
							}
						})();
					""".trimIndent()
				}

				override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
					super.onPageStarted(view, url, favicon)
					if (!url.isNullOrBlank()) lastKnownUrl = url
					val lower = url?.lowercase().orEmpty()
					val pendingStorageJson = RememberMeStore.getPendingLocalStorageJson(this@ChessWebViewActivity, url)
					if (!pendingStorageJson.isNullOrEmpty()) {
						view?.evaluateJavascript(buildStorageRestoreScript(pendingStorageJson)) { res ->
							if (res?.contains("APPLIED") == true) {
								RememberMeStore.markPendingLocalStorageConsumed(this@ChessWebViewActivity, url)
							}
						}
					}
					val pendingIdbJson = RememberMeStore.getPendingIndexedDbJson(this@ChessWebViewActivity, url)
					if (!pendingIdbJson.isNullOrEmpty()) {
						view?.evaluateJavascript(buildIndexedDbRestoreScript(pendingIdbJson), null)
					}
					if ((lower.startsWith("http://") || lower.startsWith("https://")) && !isAuthOrCaptchaHost(url)) {
						val resolvedMode = if (siteMode == "chesspoint" || lower.contains("chesspoint")) "chesspoint" else siteMode
						val quotedMode = JSONObject.quote(resolvedMode)
						val dprHook = if (resolvedMode == "chesspoint") buildDprPerfHookJs(turboFps) else ""
						view?.evaluateJavascript("window.__ccSiteMode = $quotedMode;\n$dprHook\n$webglPreserveHookJs", null)
					}
				}

				override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
					val uri = request?.url ?: return false
					return handleExternalScheme(uri)
				}

				override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
					super.doUpdateVisitedHistory(view, url, isReload)
					if (!url.isNullOrBlank()) lastKnownUrl = url
					if ((url?.startsWith("http://") == true || url?.startsWith("https://") == true) && !isAuthOrCaptchaHost(url)) {
						val lower = url.lowercase()
						val resolvedMode = if (siteMode == "chesspoint" || lower.contains("chesspoint")) "chesspoint" else siteMode
						val quotedMode = JSONObject.quote(resolvedMode)
						webView.evaluateJavascript(
							"window.__ccSiteMode = $quotedMode; if (!window.__ccInitialized) { 'NEED_INJECT'; } else { if (window.__ccOnRouteChange) window.__ccOnRouteChange(); 'OK'; }",
						) { res ->
							if (res?.contains("NEED_INJECT") == true) {
								injectExtension()
							}
						}
					}
					updateFillButtonVisibility(url)
					updateFpsButtonVisibility(url)
				}

				override fun onPageFinished(view: WebView?, url: String?) {
					super.onPageFinished(view, url)
					if (!url.isNullOrBlank()) lastKnownUrl = url
					maybeSnapshotCookiesAsync(url, force = false)
					updateFillButtonVisibility(url)
					updateFpsButtonVisibility(url)
					val pendingStorageJson = RememberMeStore.getPendingLocalStorageJson(this@ChessWebViewActivity, url)
					if (!pendingStorageJson.isNullOrEmpty()) {
						view?.evaluateJavascript(buildStorageRestoreScript(pendingStorageJson)) { res ->
							if (res?.contains("APPLIED") == true) {
								RememberMeStore.markPendingLocalStorageConsumed(this@ChessWebViewActivity, url)
								if (res.contains("APPLIED_NEW")) {
									view.reload()
								}
							}
						}
					}
					val pendingIdbJson = RememberMeStore.getPendingIndexedDbJson(this@ChessWebViewActivity, url)
					if (!pendingIdbJson.isNullOrEmpty()) {
						view?.evaluateJavascript(buildIndexedDbRestoreScript(pendingIdbJson), null)
					}
					if ((url?.startsWith("http://") == true || url?.startsWith("https://") == true) && !isAuthOrCaptchaHost(url)) {
						injectExtension()
						injectRememberMeHelper()
					}
				}

				override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
					if (view !== this@ChessWebViewActivity.webView) return false
					runOnUiThread {
						if (isFinishing || isDestroyed) return@runOnUiThread
						Toast.makeText(
							this@ChessWebViewActivity,
							"Refreshing page after WebView memory reset…",
							Toast.LENGTH_SHORT,
						).show()
						intent.putExtra(EXTRA_START_URL, lastKnownUrl)
						recreate()
					}
					return true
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

		val blurBtn = TextView(this).apply {
			text = "Blur"
			textSize = 11f
			gravity = Gravity.CENTER
			setTextColor(Color.WHITE)
			background = GradientDrawable().apply {
				shape = GradientDrawable.OVAL
				setColor(Color.argb(235, 38, 42, 48))
				setStroke(dp(1.2f), Color.argb(120, 255, 255, 255))
			}
			elevation = dp(4f).toFloat()
			setOnClickListener {
				webView.evaluateJavascript("if (window.ccToggleHideNames) window.ccToggleHideNames();", null)
			}
		}
		hideNamesBtn = blurBtn

		val keyFillBtn = TextView(this).apply {
			text = "Fill"
			textSize = 11f
			gravity = Gravity.CENTER
			setTextColor(Color.rgb(11, 13, 16))
			background = GradientDrawable().apply {
				shape = GradientDrawable.OVAL
				setColor(Color.rgb(250, 204, 21))
				setStroke(dp(1.2f), Color.argb(140, 0, 0, 0))
			}
			elevation = dp(4f).toFloat()
			visibility = View.GONE
			setOnClickListener {
				val cred = RememberMeStore.getCredential(this@ChessWebViewActivity, webView.url)
				if (cred != null) {
					val uJson = JSONObject.quote(cred.username)
					val pJson = JSONObject.quote(cred.password)
					webView.evaluateJavascript(
						"if (window.__ccAutoFillLogin) { window.__ccAutoFillLogin($uJson, $pJson); }",
					) { res ->
						if (res?.contains("FILLED") == true) {
							Toast.makeText(this@ChessWebViewActivity, "Filled saved login for ${cred.host}.", Toast.LENGTH_SHORT).show()
						} else {
							Toast.makeText(this@ChessWebViewActivity, "Open the site's Sign In form first, then tap Fill.", Toast.LENGTH_SHORT).show()
						}
					}
				}
			}
		}
		fillLoginBtn = keyFillBtn

		val perfBtn = TextView(this).apply {
			text = if (turboFps) "60F" else "HD"
			textSize = 10.5f
			gravity = Gravity.CENTER
			setTextColor(if (turboFps) Color.rgb(11, 13, 16) else Color.WHITE)
			background = GradientDrawable().apply {
				shape = GradientDrawable.OVAL
				setColor(if (turboFps) Color.rgb(16, 185, 129) else Color.argb(235, 38, 42, 48))
				setStroke(dp(1.2f), if (turboFps) Color.argb(140, 0, 0, 0) else Color.argb(120, 255, 255, 255))
			}
			elevation = dp(4f).toFloat()
			visibility = View.GONE
			setOnClickListener {
				turboFps = !turboFps
				getSharedPreferences("cc_overlay_prefs", Context.MODE_PRIVATE)
					.edit()
					.putBoolean("chesspoint_turbo_fps", turboFps)
					.apply()
				updateFpsButtonVisibility(webView.url)
				Toast.makeText(
					this@ChessWebViewActivity,
					if (turboFps) "60FPS Mobile Boost ON (1.6x DPI)" else "Native HD DPI ON (heavier GPU load)",
					Toast.LENGTH_SHORT,
				).show()
				webView.reload()
			}
		}
		fpsBtn = perfBtn

		controls.addView(
			keyFillBtn,
			LinearLayout.LayoutParams(dp(38f), dp(38f)).apply { rightMargin = dp(5f) },
		)
		controls.addView(
			perfBtn,
			LinearLayout.LayoutParams(dp(38f), dp(38f)).apply { rightMargin = dp(5f) },
		)
		controls.addView(
			quickColorBtn,
			LinearLayout.LayoutParams(dp(38f), dp(38f)).apply { rightMargin = dp(5f) },
		)
		controls.addView(
			blurBtn,
			LinearLayout.LayoutParams(dp(38f), dp(38f)).apply { rightMargin = dp(5f) },
		)
		controls.addView(
			urlBtn,
			LinearLayout.LayoutParams(dp(38f), dp(38f)).apply { rightMargin = dp(5f) },
		)
		controls.addView(
			pcBtn,
			LinearLayout.LayoutParams(dp(38f), dp(38f)).apply { rightMargin = dp(5f) },
		)
		controls.addView(toggleBtn, LinearLayout.LayoutParams(dp(42f), dp(42f)))

		val btnParams = FrameLayout.LayoutParams(
			FrameLayout.LayoutParams.WRAP_CONTENT,
			FrameLayout.LayoutParams.WRAP_CONTENT,
		).apply {
			gravity = Gravity.BOTTOM or Gravity.END
			setMargins(0, 0, dp(10f), dp(18f))
		}
		root.addView(controls, btnParams)

		setContentView(root)
		val startUrl = normalizeUrl(intent?.getStringExtra(EXTRA_START_URL)) ?: DEFAULT_URL
		lastKnownUrl = startUrl
		updateFpsButtonVisibility(startUrl)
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
			.setMessage("Supports Chess.com, Lichess, ChessPoint (<canvas>), and universal DOM chessboards natively.")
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
		val currentUrl = webView.url?.lowercase().orEmpty()
		val resolvedMode = if (siteMode == "chesspoint" || currentUrl.contains("chesspoint")) "chesspoint" else siteMode
		val quotedMode = JSONObject.quote(resolvedMode)
		val shim = """
			(function() {
				window.__ccSiteMode = $quotedMode;
				if (window.__ccInitialized) return "ALREADY";
				if (!window.__ccShimReady) {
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
				}
				return "READY";
			})();
		""".trimIndent()

		webView.evaluateJavascript(shim) { res ->
			if (res?.contains("ALREADY") != true) {
				webView.evaluateJavascript(extensionBundleJs, null)
			}
		}
	}

	private fun updateFillButtonVisibility(url: String?) {
		val hasCred = RememberMeStore.hasCredentialFast(this, url)
		runOnUiThread {
			fillLoginBtn?.visibility = if (hasCred) View.VISIBLE else View.GONE
		}
	}

	private fun updateFpsButtonVisibility(url: String?) {
		val lower = url?.lowercase().orEmpty()
		val show = siteMode == "chesspoint" || lower.contains("chesspoint")
		val density = resources.displayMetrics.density
		val strokeW = (1.2f * density).toInt()
		runOnUiThread {
			fpsBtn?.visibility = if (show) View.VISIBLE else View.GONE
			if (show) {
				fpsBtn?.text = if (turboFps) "60F" else "HD"
				fpsBtn?.setTextColor(if (turboFps) Color.rgb(11, 13, 16) else Color.WHITE)
				fpsBtn?.background = GradientDrawable().apply {
					shape = GradientDrawable.OVAL
					setColor(if (turboFps) Color.rgb(16, 185, 129) else Color.argb(235, 38, 42, 48))
					setStroke(strokeW, if (turboFps) Color.argb(140, 0, 0, 0) else Color.argb(120, 255, 255, 255))
				}
			}
		}
	}

	private val captureStorageAndIdbJs = """
		(function() {
			try {
				var host = window.location.hostname || "";
				if (!host) return;
				if (window.ChessCompanionNative && window.ChessCompanionNative.captureSiteStorage) {
					var snap = {};
					for (var i = 0; i < window.localStorage.length; i++) {
						var k = window.localStorage.key(i);
						if (k) snap[k] = window.localStorage.getItem(k) || "";
					}
					window.ChessCompanionNative.captureSiteStorage(host, JSON.stringify(snap));
				}
				if (window.indexedDB && typeof window.indexedDB.databases === "function" &&
					window.ChessCompanionNative && window.ChessCompanionNative.captureSiteIndexedDb &&
					!window.__ccIdbCapturing) {
					window.__ccIdbCapturing = true;
					window.indexedDB.databases().then(function(dbs) {
						var out = {};
						var list = (dbs || []).filter(function(d) {
							var n = String(d && d.name || "");
							var nl = n.toLowerCase();
							return n && nl.indexOf("workbox") === -1 && nl.indexOf("canvaskit") === -1 && nl.indexOf("flutter-asset") === -1;
						}).slice(0, 6);
						if (!list.length) { window.__ccIdbCapturing = false; return; }
						var left = list.length;
						function doneOne() {
							left--;
							if (left <= 0) {
								window.__ccIdbCapturing = false;
								try {
									if (Object.keys(out).length > 0) {
										window.ChessCompanionNative.captureSiteIndexedDb(host, JSON.stringify(out));
									}
								} catch (eSend) {}
							}
						}
						list.forEach(function(info) {
							try {
								var req = window.indexedDB.open(info.name);
								req.onerror = function() { doneOne(); };
								req.onsuccess = function() {
									var db = req.result;
									try {
										var storeNames = Array.prototype.slice.call(db.objectStoreNames || []);
										if (!storeNames.length) { db.close(); doneOne(); return; }
										var tx = db.transaction(storeNames, "readonly");
										var dbEntry = { version: db.version || 1, stores: [] };
										storeNames.forEach(function(sn) {
											try {
												var st = tx.objectStore(sn);
												var stSpec = { name: sn, keyPath: st.keyPath, autoIncrement: !!st.autoIncrement, entries: [] };
												dbEntry.stores.push(stSpec);
												var curReq = st.openCursor();
												var count = 0;
												curReq.onsuccess = function(ev) {
													var cursor = ev.target.result;
													if (!cursor || count >= 120) return;
													count++;
													try {
														var sVal = JSON.stringify(cursor.value);
														if (sVal && sVal.length <= 24000) {
															stSpec.entries.push({ key: cursor.key, val: JSON.parse(sVal) });
														}
													} catch (eSer) {}
													cursor.continue();
												};
											} catch (eSt) {}
										});
										tx.oncomplete = function() {
											var hasData = dbEntry.stores.some(function(s) { return s.entries.length > 0; });
											if (hasData) out[info.name] = dbEntry;
											db.close();
											doneOne();
										};
										tx.onerror = function() { db.close(); doneOne(); };
									} catch (eInner) {
										try { db.close(); } catch (eC) {}
										doneOne();
									}
								};
							} catch (eOpen) { doneOne(); }
						});
					}).catch(function() { window.__ccIdbCapturing = false; });
				}
			} catch (e) {
				window.__ccIdbCapturing = false;
			}
		})();
	""".trimIndent()

	private fun injectRememberMeHelper() {
		val now = System.currentTimeMillis()
		if (now - lastStorageCaptureMs >= 3_500L) {
			lastStorageCaptureMs = now
			webView.evaluateJavascript(captureStorageAndIdbJs, null)
		}
		val helperJs = """
			(function() {
				if (window.__ccRememberHooked) return;
				window.__ccRememberHooked = true;

				function collectVisibleInputs(root) {
					var out = [];
					if (!root) return out;
					var list = root.querySelectorAll("input");
					for (var i = 0; i < list.length; i++) out.push(list[i]);
					var all = root.querySelectorAll("*");
					for (var j = 0; j < all.length; j++) {
						if (all[j].shadowRoot) {
							var sub = collectVisibleInputs(all[j].shadowRoot);
							for (var s = 0; s < sub.length; s++) out.push(sub[s]);
						}
					}
					return out;
				}

				function findCredPair() {
					var inputs = collectVisibleInputs(document);
					var passEl = null;
					var passIdx = -1;
					for (var i = 0; i < inputs.length; i++) {
						var inp = inputs[i];
						if (inp.type === "password" && !inp.disabled) {
							passEl = inp;
							passIdx = i;
							break;
						}
					}
					if (!passEl) return null;
					var userEl = null;
					for (var j = passIdx - 1; j >= 0; j--) {
						var c = inputs[j];
						if (c.disabled || c.type === "hidden" || c.type === "checkbox" || c.type === "radio" || c.type === "submit" || c.type === "button") continue;
						if (c.type === "email" || c.type === "text" || c.type === "tel" || !c.type) {
							userEl = c;
							break;
						}
					}
					if (!userEl) {
						for (var k = 0; k < inputs.length; k++) {
							var u = inputs[k];
							if (u !== passEl && !u.disabled && (u.type === "email" || u.type === "text")) {
								userEl = u;
								break;
							}
						}
					}
					return { userEl: userEl, passEl: passEl };
				}

				function setNativeValue(el, val) {
					if (!el) return;
					var proto = Object.getPrototypeOf(el);
					var desc = Object.getOwnPropertyDescriptor(proto, "value") || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
					if (desc && desc.set) desc.set.call(el, val);
					else el.value = val;
					el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
					el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
				}

				window.__ccAutoFillLogin = function(user, pass) {
					var pair = findCredPair();
					if (!pair || !pair.passEl) return "NO_FORM";
					if (pair.userEl && user) {
						pair.userEl.focus();
						setNativeValue(pair.userEl, user);
					}
					pair.passEl.focus();
					setNativeValue(pair.passEl, pass || "");
					return "FILLED";
				};

				var lastSubmittedSig = "";
				function tryCaptureSubmission() {
					var pair = findCredPair();
					if (!pair || !pair.passEl) return;
					var u = pair.userEl ? String(pair.userEl.value || "").trim() : "";
					var p = String(pair.passEl.value || "");
					if (!u || !p) return;
					var sig = u + "\n" + p;
					if (sig === lastSubmittedSig) return;
					lastSubmittedSig = sig;
					if (window.ChessCompanionNative && window.ChessCompanionNative.onLoginSubmitted) {
						window.ChessCompanionNative.onLoginSubmitted(window.location.hostname || "", u, p);
					}
				}

				document.addEventListener("submit", tryCaptureSubmission, true);
				document.addEventListener("click", function(ev) {
					var t = ev.target;
					if (!t || !t.closest) return;
					if (t.closest("button, [type='submit'], [role='button']")) {
						tryCaptureSubmission();
					}
				}, true);
				document.addEventListener("keydown", function(ev) {
					if (ev.key === "Enter") tryCaptureSubmission();
				}, true);
			})();
		""".trimIndent()
		webView.evaluateJavascript(helperJs, null)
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
					if (!isFinishing && !isDestroyed) {
						try {
							webView.evaluateJavascript("window.__ccResolveCb($escapedId, $payloadJson);", null)
						} catch (_: Throwable) {}
					}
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
		fun onHideNamesUpdated(hidden: Boolean) {
			val density = resources.displayMetrics.density
			val strokeW = (1.2f * density).toInt()
			runOnUiThread {
				hideNamesBtn?.text = if (hidden) "Show" else "Blur"
				hideNamesBtn?.setTextColor(if (hidden) Color.rgb(11, 13, 16) else Color.WHITE)
				hideNamesBtn?.background = GradientDrawable().apply {
					shape = GradientDrawable.OVAL
					setColor(if (hidden) Color.rgb(16, 185, 129) else Color.argb(235, 38, 42, 48))
					setStroke(strokeW, if (hidden) Color.argb(140, 0, 0, 0) else Color.argb(120, 255, 255, 255))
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
				clientTag = searchId,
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
				startScreenOverlayInPlace(null)
			}
		}

		@JavascriptInterface
		fun launchScreenOverlayWithColor(color: String) {
			runOnUiThread {
				startScreenOverlayInPlace(color)
			}
		}

		@JavascriptInterface
		fun captureSiteStorage(host: String, jsonEntries: String) {
			RememberMeStore.saveLocalStorageSnapshot(this@ChessWebViewActivity, host, jsonEntries)
		}

		@JavascriptInterface
		fun captureSiteIndexedDb(host: String, jsonPayload: String) {
			RememberMeStore.saveIndexedDbSnapshot(this@ChessWebViewActivity, host, jsonPayload)
		}

		@JavascriptInterface
		fun onIndexedDbRestored(host: String, didWriteNew: Boolean) {
			val norm = RememberMeStore.normalizeHostKey(host)
			RememberMeStore.markPendingIndexedDbConsumed(this@ChessWebViewActivity, norm)
			if (didWriteNew && norm.isNotEmpty() && idbReloadedHosts.add(norm)) {
				runOnUiThread {
					if (!isFinishing && !isDestroyed) {
						webView.reload()
					}
				}
			}
		}

		@JavascriptInterface
		fun onLoginSubmitted(host: String, username: String, password: String) {
			val normHost = RememberMeStore.normalizeHostKey(host)
			val cleanUser = username.trim()
			if (normHost.isEmpty() || cleanUser.isEmpty() || password.isEmpty()) return
			val existing = RememberMeStore.getCredential(this@ChessWebViewActivity, normHost)
			if (existing != null && existing.username == cleanUser && existing.password == password) {
				return
			}
			val promptKey = "$normHost|$cleanUser|$password"
			if (promptKey == lastPromptedLoginKey) return
			lastPromptedLoginKey = promptKey
			runOnUiThread {
				if (isFinishing || isDestroyed) return@runOnUiThread
				AlertDialog.Builder(this@ChessWebViewActivity)
					.setTitle("Remember Login?")
					.setMessage("Save login for $normHost ($cleanUser) so ChessCompanion remembers you across restarts & backups?")
					.setPositiveButton("Remember") { _, _ ->
						RememberMeStore.saveCredential(this@ChessWebViewActivity, normHost, cleanUser, password)
						updateFillButtonVisibility(webView.url)
						Toast.makeText(this@ChessWebViewActivity, "Saved login for $normHost!", Toast.LENGTH_SHORT).show()
					}
					.setNegativeButton("Not now", null)
					.show()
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

	override fun onResume() {
		super.onResume()
		webView.onResume()
		webView.resumeTimers()
		nativeEngine?.onResume()
	}

	override fun onPause() {
		super.onPause()
		maybeSnapshotCookiesAsync(webView.url, force = true)
		try {
			webView.evaluateJavascript(captureStorageAndIdbJs, null)
		} catch (_: Throwable) {}
		nativeEngine?.stop()
	}

	@Deprecated("Deprecated in Java")
	override fun onBackPressed() {
		if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
	}

	override fun onDestroy() {
		super.onDestroy()
		popupDialog?.dismiss()
		popupWebView?.let { pv ->
			(pv.parent as? ViewGroup)?.removeView(pv)
			pv.destroy()
		}
		popupWebView = null
		scope.cancel()
		nativeEngine?.destroy()
		(webView.parent as? ViewGroup)?.removeView(webView)
		webView.destroy()
	}
}
