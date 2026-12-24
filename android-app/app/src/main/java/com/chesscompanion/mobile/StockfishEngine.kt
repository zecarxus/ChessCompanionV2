package com.chesscompanion.mobile

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream

/**
 * Headless Stockfish 10 WASM/ASM engine runner for Android OverlayService.
 * Reuses a persistent Web Worker across moves with proper UCI readyok handshaking,
 * search-ID guards against stale lines, and throttled UI updates so analysis feels
 * instant and stays smooth across rapid moves.
 */
class StockfishEngine(
	private val context: Context,
	private val onUpdate: (EvalResult) -> Unit,
	private val onError: (String) -> Unit,
) {
	private val mainHandler = Handler(Looper.getMainLooper())
	private var webView: WebView? = null
	private var ready = false
	private var pendingCommand: String? = null
	@Volatile private var activeSearchId: Int = 0

	private val engineHostHtml = """
		<!doctype html>
		<html><head><meta charset="utf-8"></head><body>
		<script>
			var worker = null;
			var workerSource = "";
			var workerMultiPv = -1;
			var workerReady = false;
			var pendingSearch = null;
			var currentSearchId = 0;
			var activeSearchId = 0;
			var linesMap = {};
			var currentFen = "";
			var currentTurn = "w";
			var currentMultiPv = 3;
			var currentMaxDepth = -1;
			var maxSeenDepth = 0;
			var lastEmitMs = 0;
			var lastEmitDepth = 0;
			var searchStartMs = 0;

			function formatEval(cp, mate) {
				if (mate !== null) return "M" + mate;
				if (cp === null) return "0.00";
				var p = cp / 100;
				return p > 0 ? "+" + p.toFixed(2) : p.toFixed(2);
			}

			function parseInfo(line) {
				if (!line || !line.startsWith("info ")) return null;
				var tokens = line.trim().split(/\s+/);
				var multipv = 1, depth = 0, cp = null, mate = null, pv = [], bound = false;
				for (var i = 1; i < tokens.length; i++) {
					var t = tokens[i];
					if (t === "depth" && tokens[i+1]) depth = parseInt(tokens[++i], 10) || 0;
					else if (t === "multipv" && tokens[i+1]) multipv = parseInt(tokens[++i], 10) || 1;
					else if (t === "score" && tokens[i+1] && tokens[i+2]) {
						var kind = tokens[++i];
						var val = parseInt(tokens[++i], 10);
						if (!isNaN(val)) {
							if (kind === "cp") cp = val;
							else if (kind === "mate") mate = val;
						}
						if (tokens[i+1] === "lowerbound" || tokens[i+1] === "upperbound") bound = true;
					} else if (t === "pv") {
						pv = tokens.slice(i + 1);
						break;
					}
				}
				if (bound || depth === 0 || pv.length === 0 || (cp === null && mate === null)) return null;
				return { multipv: multipv, depth: depth, cp: cp, mate: mate, pv: pv };
			}

			function emitUpdate(force) {
				var now = Date.now();
				if (!force) {
					if (lastEmitMs === 0 && maxSeenDepth < 5 && (now - searchStartMs) < 85) return;
					if (lastEmitMs !== 0 && (now - lastEmitMs) < 115) return;
				}
				var arr = Object.keys(linesMap)
					.map(function(k) { return linesMap[k]; })
					.sort(function(a, b) { return a.multipv - b.multipv; });
				var top = arr[0];
				if (!top) return;
				lastEmitMs = now;
				lastEmitDepth = maxSeenDepth;
				window.StockfishBridge.onEvalUpdate(JSON.stringify({
					searchId: activeSearchId,
					fen: currentFen,
					depth: maxSeenDepth,
					evaluation: top.evaluation,
					bestMove: top.moves[0] || "N/A",
					source: workerSource,
					lines: arr
				}));
			}

			function launchPendingSearch() {
				if (!worker || !pendingSearch) return;
				var s = pendingSearch;
				pendingSearch = null;
				activeSearchId = s.searchId;
				linesMap = {};
				maxSeenDepth = 0;
				lastEmitMs = 0;
				lastEmitDepth = 0;
				searchStartMs = Date.now();
				currentFen = s.fen;
				currentTurn = s.turn;
				currentMultiPv = s.multiPv;
				currentMaxDepth = s.maxDepth;

				if (workerMultiPv !== s.multiPv) {
					worker.postMessage("setoption name MultiPV value " + s.multiPv);
					workerMultiPv = s.multiPv;
				}
				worker.postMessage("position fen " + s.fen);
				if (s.maxDepth > 0) {
					worker.postMessage("go depth " + s.maxDepth);
				} else {
					worker.postMessage("go infinite");
				}
			}

			function createWorker(desiredSource) {
				if (worker) {
					try { worker.terminate(); } catch (e) {}
					worker = null;
				}
				workerReady = false;
				workerMultiPv = -1;
				var path = desiredSource === "wasm" ? "/__cc_engine__/stockfish.wasm.js" : "/__cc_engine__/stockfish.js";
				workerSource = desiredSource;

				try {
					worker = new Worker(path);
				} catch (err) {
					if (desiredSource === "wasm") {
						createWorker("asm");
						return;
					}
					window.StockfishBridge.onEngineError("Failed to start local Stockfish worker.");
					return;
				}

				worker.onerror = function() {
					if (workerSource === "wasm") {
						createWorker("asm");
						return;
					}
					window.StockfishBridge.onEngineError("Stockfish worker error.");
				};

				worker.onmessage = function(ev) {
					var raw = typeof ev.data === "string" ? ev.data : "";
					if (raw === "uciok") {
						worker.postMessage("isready");
						return;
					}
					if (raw === "readyok") {
						workerReady = true;
						if (pendingSearch) launchPendingSearch();
						return;
					}
					if (raw.startsWith("bestmove ")) {
						if (activeSearchId === currentSearchId) emitUpdate(true);
						return;
					}
					if (!workerReady || activeSearchId !== currentSearchId) return;

					var parsed = parseInfo(raw);
					if (!parsed || parsed.multipv > currentMultiPv) return;

					var sign = currentTurn === "w" ? 1 : -1;
					var wCp = parsed.cp !== null ? parsed.cp * sign : null;
					var wMate = parsed.mate !== null ? parsed.mate * sign : null;

					if (parsed.depth > maxSeenDepth) maxSeenDepth = parsed.depth;
					linesMap[parsed.multipv] = {
						multipv: parsed.multipv,
						moves: parsed.pv,
						cp: wCp,
						mate: wMate,
						evaluation: formatEval(wCp, wMate)
					};

					emitUpdate(false);

					if (currentMaxDepth > 0 && maxSeenDepth >= currentMaxDepth) {
						try { worker.postMessage("stop"); } catch (e) {}
					}
				};

				worker.postMessage("uci");
			}

			window.ccStop = function() {
				currentSearchId++;
				activeSearchId = 0;
				pendingSearch = null;
				if (worker) {
					try { worker.postMessage("stop"); } catch (e) {}
				}
			};

			window.ccDestroy = function() {
				window.ccStop();
				if (worker) {
					try { worker.terminate(); } catch (e) {}
					worker = null;
				}
				workerReady = false;
			};

			window.ccAnalyze = function(searchId, fen, turn, engineMode, multiPv, maxDepth) {
				currentSearchId = searchId;
				pendingSearch = {
					searchId: searchId,
					fen: fen,
					turn: turn,
					multiPv: multiPv,
					maxDepth: maxDepth
				};

				var desiredSource = (engineMode === "Single" && typeof WebAssembly === "object") ? "wasm" : "asm";
				if (!worker || workerSource !== desiredSource) {
					createWorker(desiredSource);
					return;
				}

				// Reuse existing worker cleanly: stop current search and sync on readyok.
				try {
					activeSearchId = 0;
					worker.postMessage("stop");
					worker.postMessage("isready");
				} catch (e) {
					createWorker(desiredSource);
				}
			};

			window.StockfishBridge.onHostReady();
		</script>
		</body></html>
	""".trimIndent()

	@SuppressLint("SetJavaScriptEnabled")
	private fun ensureWebView() {
		if (webView != null) return
		val wv = WebView(context).apply {
			settings.javaScriptEnabled = true
			settings.domStorageEnabled = true
			settings.cacheMode = WebSettings.LOAD_NO_CACHE
			addJavascriptInterface(Bridge(), "StockfishBridge")
			webViewClient = object : WebViewClient() {
				override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
					val url = request?.url ?: return null
					if (url.host == "local.chesscompanion" && url.path?.startsWith("/__cc_engine__/") == true) {
						val fileName = url.lastPathSegment ?: return null
						val mime = when {
							fileName.endsWith(".wasm") -> "application/wasm"
							fileName.endsWith(".js") -> "application/javascript"
							else -> "application/octet-stream"
						}
						return try {
							WebResourceResponse(mime, "UTF-8", context.assets.open("engine/$fileName"))
						} catch (_: Exception) {
							null
						}
					}
					if (url.host == "local.chesscompanion" && url.path == "/engine_host.html") {
						return WebResourceResponse(
							"text/html",
							"UTF-8",
							ByteArrayInputStream(engineHostHtml.toByteArray(Charsets.UTF_8)),
						)
					}
					return null
				}
			}
		}
		webView = wv
		wv.loadUrl("https://local.chesscompanion/engine_host.html")
	}

	fun analyze(
		fen: String,
		engineMode: EngineMode,
		multiLines: Int,
		maxDepth: Int,
	) {
		val searchId = ++activeSearchId
		val turn = fen.split(" ").getOrNull(1) ?: "w"
		val js = "window.ccAnalyze($searchId, ${JSONObject.quote(fen)}, ${JSONObject.quote(turn)}, ${JSONObject.quote(engineMode.label)}, $multiLines, $maxDepth);"
		mainHandler.post {
			ensureWebView()
			if (ready) {
				webView?.evaluateJavascript(js, null)
			} else {
				pendingCommand = js
			}
		}
	}

	fun stop() {
		activeSearchId++
		mainHandler.post {
			pendingCommand = null
			webView?.evaluateJavascript("if (window.ccStop) window.ccStop();", null)
		}
	}

	fun destroy() {
		activeSearchId++
		mainHandler.post {
			pendingCommand = null
			ready = false
			webView?.evaluateJavascript("if (window.ccDestroy) window.ccDestroy();", null)
			webView?.destroy()
			webView = null
		}
	}

	private inner class Bridge {
		@JavascriptInterface
		fun onHostReady() {
			mainHandler.post {
				ready = true
				pendingCommand?.let { cmd ->
					pendingCommand = null
					webView?.evaluateJavascript(cmd, null)
				}
			}
		}

		@JavascriptInterface
		fun onEvalUpdate(jsonStr: String) {
			try {
				val obj = JSONObject(jsonStr)
				val sid = obj.optInt("searchId", -1)
				if (sid != activeSearchId) return
				val linesArr = obj.optJSONArray("lines") ?: JSONArray()
				val lines = mutableListOf<EvalLine>()
				for (i in 0 until linesArr.length()) {
					val l = linesArr.getJSONObject(i)
					val movesArr = l.optJSONArray("moves") ?: JSONArray()
					val moves = mutableListOf<String>()
					for (j in 0 until movesArr.length()) moves.add(movesArr.getString(j))
					val cp = if (l.has("cp") && !l.isNull("cp")) l.getInt("cp") else null
					val mate = if (l.has("mate") && !l.isNull("mate")) l.getInt("mate") else null
					lines.add(
						EvalLine(
							multiPv = l.optInt("multipv", i + 1),
							moves = moves,
							cp = cp,
							mate = mate,
							evaluation = l.optString("evaluation", "0.00"),
						),
					)
				}
				val result = EvalResult(
					fen = obj.optString("fen", ""),
					depth = obj.optInt("depth", 0),
					evaluation = obj.optString("evaluation", "0.00"),
					bestMove = obj.optString("bestMove", "N/A"),
					source = obj.optString("source", "wasm"),
					lines = lines,
				)
				mainHandler.post {
					if (sid == activeSearchId) onUpdate(result)
				}
			} catch (_: Exception) {
				// Ignore malformed transient line
			}
		}

		@JavascriptInterface
		fun onEngineError(msg: String) {
			mainHandler.post { onError(msg) }
		}
	}
}
