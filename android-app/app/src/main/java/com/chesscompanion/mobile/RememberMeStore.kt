package com.chesscompanion.mobile

import android.content.Context
import android.net.Uri
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

data class SavedCredential(
	val host: String,
	val username: String,
	val password: String,
	val updatedAt: Long,
)

/**
 * Persists remembered site logins, active WebView session cookies, and origin localStorage tokens:
 * 1) Automatically survives Android Auto Backup / device transfers via cc_remember_me SharedPreferences
 *    and auto-hydrates a fresh WebView install before the first page loads.
 * 2) Exports & restores a portable .ccbackup JSON file so sideloaded APK uninstall/reinstall cycles
 *    restore logged-in sessions + saved credentials in 1 tap.
 */
object RememberMeStore {
	private const val PREFS_NAME = "cc_remember_me"
	private const val KEY_CREDENTIALS = "saved_logins"
	private const val KEY_COOKIES = "saved_cookies"
	private const val KEY_STORAGE = "saved_storage"
	private const val KEY_PENDING_STORAGE = "pending_storage_hosts"
	private const val FLAG_WEBVIEW_SEEDED = "webview_seeded.flag"

	private val DEFAULT_SESSION_ORIGINS = listOf(
		"https://www.chess.com",
		"https://chess.com",
		"https://lichess.org",
		"https://chesspoint.org",
		"https://www.chesspoint.org",
	)

	private fun prefs(context: Context) =
		context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	fun normalizeHostKey(urlOrHost: String?): String {
		val raw = urlOrHost?.trim()?.lowercase().orEmpty()
		if (raw.isEmpty()) return ""
		val host = if (raw.contains("://")) {
			try {
				Uri.parse(raw).host?.lowercase().orEmpty()
			} catch (_: Exception) {
				""
			}
		} else {
			raw.substringBefore('/').substringBefore(':')
		}
		return host.removePrefix("www.").removePrefix("m.")
	}

	private fun normalizeOrigin(url: String?): String? {
		val raw = url?.trim().orEmpty()
		if (raw.isEmpty()) return null
		return try {
			val u = Uri.parse(raw)
			val scheme = u.scheme?.lowercase() ?: return null
			val host = u.host?.lowercase() ?: return null
			if ((scheme != "http" && scheme != "https") || host.isEmpty()) return null
			"$scheme://$host"
		} catch (_: Exception) {
			null
		}
	}

	private fun readJsonObject(context: Context, key: String): JSONObject {
		val raw = prefs(context).getString(key, null) ?: return JSONObject()
		return try {
			JSONObject(raw)
		} catch (_: Exception) {
			JSONObject()
		}
	}

	fun saveCredential(context: Context, urlOrHost: String, username: String, password: String) {
		val host = normalizeHostKey(urlOrHost)
		val userClean = username.trim()
		if (host.isEmpty() || userClean.isEmpty() || password.isEmpty()) return
		val root = readJsonObject(context, KEY_CREDENTIALS)
		val entry = JSONObject()
			.put("username", userClean)
			.put("password", password)
			.put("updatedAt", System.currentTimeMillis())
		root.put(host, entry)
		prefs(context).edit().putString(KEY_CREDENTIALS, root.toString()).apply()
	}

	fun getCredential(context: Context, urlOrHost: String?): SavedCredential? {
		val host = normalizeHostKey(urlOrHost)
		if (host.isEmpty()) return null
		val root = readJsonObject(context, KEY_CREDENTIALS)
		val obj = root.optJSONObject(host) ?: return null
		val user = obj.optString("username", "")
		val pass = obj.optString("password", "")
		if (user.isEmpty() || pass.isEmpty()) return null
		return SavedCredential(
			host = host,
			username = user,
			password = pass,
			updatedAt = obj.optLong("updatedAt", 0L),
		)
	}

	fun listCredentials(context: Context): List<SavedCredential> {
		val root = readJsonObject(context, KEY_CREDENTIALS)
		val out = mutableListOf<SavedCredential>()
		val keys = root.keys()
		while (keys.hasNext()) {
			val host = keys.next()
			val obj = root.optJSONObject(host) ?: continue
			val user = obj.optString("username", "")
			val pass = obj.optString("password", "")
			if (host.isNotEmpty() && user.isNotEmpty() && pass.isNotEmpty()) {
				out.add(
					SavedCredential(
						host = host,
						username = user,
						password = pass,
						updatedAt = obj.optLong("updatedAt", 0L),
					),
				)
			}
		}
		return out.sortedBy { it.host }
	}

	fun deleteCredential(context: Context, host: String) {
		val norm = normalizeHostKey(host)
		if (norm.isEmpty()) return
		val root = readJsonObject(context, KEY_CREDENTIALS)
		root.remove(norm)
		prefs(context).edit().putString(KEY_CREDENTIALS, root.toString()).apply()
	}

	fun snapshotCookiesFromWebView(context: Context, extraUrl: String? = null) {
		try {
			val cm = CookieManager.getInstance()
			cm.setAcceptCookie(true)
			val existing = readJsonObject(context, KEY_COOKIES)
			val origins = LinkedHashSet<String>(DEFAULT_SESSION_ORIGINS)
			val prevKeys = existing.keys()
			while (prevKeys.hasNext()) {
				normalizeOrigin(prevKeys.next())?.let { origins.add(it) }
			}
			normalizeOrigin(extraUrl)?.let { origins.add(it) }

			var updated = false
			for (origin in origins) {
				val cookieStr = cm.getCookie(origin)?.trim().orEmpty()
				if (cookieStr.isNotEmpty() && existing.optString(origin, "") != cookieStr) {
					existing.put(origin, cookieStr)
					updated = true
				}
			}
			if (updated) {
				prefs(context).edit().putString(KEY_COOKIES, existing.toString()).apply()
			}
			markWebViewSeeded(context)
		} catch (_: Throwable) {
			// Ignore WebView initialization timing errors on devices without WebView provider
		}
	}

	fun saveLocalStorageSnapshot(context: Context, hostOrUrl: String?, jsonEntries: String) {
		val host = normalizeHostKey(hostOrUrl)
		if (host.isEmpty()) return
		val incoming = try {
			JSONObject(jsonEntries)
		} catch (_: Exception) {
			return
		}
		val filtered = JSONObject()
		var totalChars = 0
		val keys = incoming.keys()
		while (keys.hasNext()) {
			val k = keys.next()
			val v = incoming.optString(k, "")
			// Skip huge engine/vision caches; keep auth tokens, preferences, and user session keys
			if (k.startsWith("cc-canvas-tpl-v1:") || v.length > 24_000) continue
			if (totalChars + k.length + v.length > 48_000) continue
			filtered.put(k, v)
			totalChars += k.length + v.length
		}
		val root = readJsonObject(context, KEY_STORAGE)
		if (filtered.length() > 0) {
			root.put(host, filtered)
			prefs(context).edit().putString(KEY_STORAGE, root.toString()).apply()
		}
	}

	fun getPendingLocalStorageJson(context: Context, url: String?): String? {
		val host = normalizeHostKey(url)
		if (host.isEmpty()) return null
		val p = prefs(context)
		val pendingSet = p.getStringSet(KEY_PENDING_STORAGE, null) ?: return null
		if (!pendingSet.contains(host)) return null

		val storageRoot = readJsonObject(context, KEY_STORAGE)
		val hostObj = storageRoot.optJSONObject(host)
		if (hostObj == null || hostObj.length() == 0) {
			markPendingLocalStorageConsumed(context, url)
			return null
		}
		return hostObj.toString()
	}

	fun markPendingLocalStorageConsumed(context: Context, url: String?) {
		val host = normalizeHostKey(url)
		if (host.isEmpty()) return
		val p = prefs(context)
		val pendingSet = p.getStringSet(KEY_PENDING_STORAGE, null) ?: return
		if (!pendingSet.contains(host)) return
		val nextPending = HashSet(pendingSet)
		nextPending.remove(host)
		p.edit().putStringSet(KEY_PENDING_STORAGE, nextPending).apply()
	}

	private fun queueAllSavedStorageForHydration(context: Context) {
		val storageRoot = readJsonObject(context, KEY_STORAGE)
		if (storageRoot.length() == 0) return
		val hosts = HashSet<String>()
		val keys = storageRoot.keys()
		while (keys.hasNext()) {
			val h = keys.next()
			if (h.isNotEmpty()) hosts.add(h)
		}
		if (hosts.isNotEmpty()) {
			prefs(context).edit().putStringSet(KEY_PENDING_STORAGE, hosts).apply()
		}
	}

	private fun applySavedCookiesToWebView(context: Context) {
		val cookiesObj = readJsonObject(context, KEY_COOKIES)
		if (cookiesObj.length() == 0) return
		try {
			val cm = CookieManager.getInstance()
			cm.setAcceptCookie(true)
			val origins = cookiesObj.keys()
			while (origins.hasNext()) {
				val origin = origins.next()
				val raw = cookiesObj.optString(origin, "").trim()
				if (raw.isEmpty()) continue
				val isHttps = origin.startsWith("https://", ignoreCase = true)
				val pairs = raw.split(';')
				for (pair in pairs) {
					val clean = pair.trim()
					val eq = clean.indexOf('=')
					if (eq <= 0) continue
					val cookieLine = buildString {
						append(clean)
						append("; Path=/; Max-Age=2592000")
						if (isHttps) append("; Secure")
					}
					cm.setCookie(origin, cookieLine)
				}
			}
			cm.flush()
		} catch (_: Throwable) {
			// Ignore if WebView provider isn't initialized yet
		}
	}

	private fun markWebViewSeeded(context: Context) {
		try {
			val flag = File(context.applicationContext.noBackupFilesDir, FLAG_WEBVIEW_SEEDED)
			if (!flag.exists()) {
				flag.writeText("1")
			}
		} catch (_: Exception) {
			// ignore
		}
	}

	/**
	 * Detects when Android Auto Backup restored SharedPreferences onto a fresh reinstall
	 * (where noBackupFilesDir does NOT yet contain webview_seeded.flag) and immediately pushes
	 * backed-up cookies + localStorage tokens into WebView.
	 */
	fun hydrateIfRestored(context: Context) {
		val appCtx = context.applicationContext
		val flag = try {
			File(appCtx.noBackupFilesDir, FLAG_WEBVIEW_SEEDED)
		} catch (_: Exception) {
			null
		}
		if (flag != null && flag.exists()) return

		val hasCookies = readJsonObject(appCtx, KEY_COOKIES).length() > 0
		val hasStorage = readJsonObject(appCtx, KEY_STORAGE).length() > 0
		if (hasCookies) {
			applySavedCookiesToWebView(appCtx)
		}
		if (hasStorage) {
			queueAllSavedStorageForHydration(appCtx)
		}
		if (hasCookies || hasStorage || listCredentials(appCtx).isNotEmpty()) {
			markWebViewSeeded(appCtx)
		}
	}

	fun exportBackupJson(context: Context): String {
		snapshotCookiesFromWebView(context)
		val root = JSONObject()
			.put("version", 1)
			.put("exportedAt", System.currentTimeMillis())
			.put("credentials", readJsonObject(context, KEY_CREDENTIALS))
			.put("cookies", readJsonObject(context, KEY_COOKIES))
			.put("storage", readJsonObject(context, KEY_STORAGE))
		return root.toString(2)
	}

	data class RestoreSummary(
		val credentialCount: Int,
		val cookieOriginCount: Int,
		val storageHostCount: Int,
	)

	fun importBackupJson(context: Context, rawJson: String): RestoreSummary? {
		val root = try {
			JSONObject(rawJson)
		} catch (_: Exception) {
			return null
		}
		if (!root.has("credentials") && !root.has("cookies") && !root.has("storage")) {
			return null
		}

		val mergedCreds = readJsonObject(context, KEY_CREDENTIALS)
		val inCreds = root.optJSONObject("credentials")
		if (inCreds != null) {
			val keys = inCreds.keys()
			while (keys.hasNext()) {
				val k = keys.next()
				val entry = inCreds.optJSONObject(k) ?: continue
				mergedCreds.put(k, entry)
			}
		}

		val mergedCookies = readJsonObject(context, KEY_COOKIES)
		val inCookies = root.optJSONObject("cookies")
		if (inCookies != null) {
			val keys = inCookies.keys()
			while (keys.hasNext()) {
				val origin = keys.next()
				val valStr = inCookies.optString(origin, "")
				if (valStr.isNotEmpty()) mergedCookies.put(origin, valStr)
			}
		}

		val mergedStorage = readJsonObject(context, KEY_STORAGE)
		val inStorage = root.optJSONObject("storage")
		if (inStorage != null) {
			val keys = inStorage.keys()
			while (keys.hasNext()) {
				val host = keys.next()
				val obj = inStorage.optJSONObject(host) ?: continue
				mergedStorage.put(host, obj)
			}
		}

		prefs(context).edit()
			.putString(KEY_CREDENTIALS, mergedCreds.toString())
			.putString(KEY_COOKIES, mergedCookies.toString())
			.putString(KEY_STORAGE, mergedStorage.toString())
			.apply()

		applySavedCookiesToWebView(context)
		queueAllSavedStorageForHydration(context)
		markWebViewSeeded(context)

		return RestoreSummary(
			credentialCount = inCreds?.length() ?: 0,
			cookieOriginCount = inCookies?.length() ?: 0,
			storageHostCount = inStorage?.length() ?: 0,
		)
	}

	fun clearAll(context: Context) {
		prefs(context).edit().clear().apply()
		try {
			File(context.applicationContext.noBackupFilesDir, FLAG_WEBVIEW_SEEDED).delete()
		} catch (_: Exception) {
			// ignore
		}
	}

	fun getSummaryText(context: Context): String {
		val creds = listCredentials(context)
		val cookies = readJsonObject(context, KEY_COOKIES)
		val storage = readJsonObject(context, KEY_STORAGE)
		val sites = LinkedHashSet<String>()
		for (c in creds) sites.add(c.host)
		val ck = cookies.keys()
		while (ck.hasNext()) {
			val h = normalizeHostKey(ck.next())
			if (h.isNotEmpty()) sites.add(h)
		}
		val sk = storage.keys()
		while (sk.hasNext()) {
			val h = normalizeHostKey(sk.next())
			if (h.isNotEmpty()) sites.add(h)
		}
		val siteList = if (sites.isEmpty()) "none yet" else sites.joinToString(", ")
		return "Remembered logins: ${creds.size} • Backed-up sessions: ${cookies.length()} ($siteList)"
	}

	fun buildCredentialListJson(context: Context): String {
		val arr = JSONArray()
		for (c in listCredentials(context)) {
			arr.put(
				JSONObject()
					.put("host", c.host)
					.put("username", c.username)
					.put("updatedAt", c.updatedAt),
			)
		}
		return arr.toString()
	}
}
