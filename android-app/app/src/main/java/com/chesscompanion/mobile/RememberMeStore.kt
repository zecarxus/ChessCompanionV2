package com.chesscompanion.mobile

import android.content.Context
import android.net.Uri
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

data class SavedCredential(
	val host: String,
	val username: String,
	val password: String,
	val updatedAt: Long,
)

/**
 * Persists remembered site logins, active WebView session cookies (including Google OAuth),
 * localStorage tokens, and IndexedDB auth stores (e.g., Firebase Auth / Flutter IDB):
 * 1) Automatically survives Android Auto Backup / device transfers via cc_remember_me SharedPreferences
 *    and auto-hydrates a fresh WebView install before the first page loads.
 * 2) All disk & CookieManager IPC runs off the main UI thread via a dedicated single-thread executor
 *    so repeated matches never trigger SharedPreferences QueuedWork / Binder ANRs.
 * 3) Exports & restores a portable .ccbackup JSON file so sideloaded APK uninstall/reinstall cycles
 *    restore logged-in sessions + Google OAuth tokens + saved credentials in 1 tap.
 */
object RememberMeStore {
	private const val PREFS_NAME = "cc_remember_me"
	private const val KEY_CREDENTIALS = "saved_logins"
	private const val KEY_COOKIES = "saved_cookies"
	private const val KEY_STORAGE = "saved_storage"
	private const val KEY_IDB = "saved_idb"
	private const val KEY_PENDING_STORAGE = "pending_storage_hosts"
	private const val KEY_PENDING_IDB = "pending_idb_hosts"
	private const val FLAG_WEBVIEW_SEEDED = "webview_seeded.flag"

	private val storeExecutor = Executors.newSingleThreadExecutor()

	@Volatile
	private var credentialHostsCache: Set<String>? = null

	private val DEFAULT_SESSION_ORIGINS = listOf(
		"https://www.chess.com",
		"https://chess.com",
		"https://api.chess.com",
		"https://lichess.org",
		"https://chesspoint.org",
		"https://www.chesspoint.org",
		"https://api.chesspoint.org",
		"https://accounts.google.com",
		"https://google.com",
		"https://myaccount.google.com",
		"https://oauth.telegram.org",
		"https://discord.com",
		"https://github.com",
		"https://appleid.apple.com",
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

	private fun extractRootDomain(host: String): String {
		val parts = host.lowercase().split('.').filter { it.isNotEmpty() }
		return if (parts.size >= 2) "${parts[parts.size - 2]}.${parts[parts.size - 1]}" else host.lowercase()
	}

	private fun readJsonObject(context: Context, key: String): JSONObject {
		val raw = prefs(context).getString(key, null) ?: return JSONObject()
		return try {
			JSONObject(raw)
		} catch (_: Exception) {
			JSONObject()
		}
	}

	private fun refreshCredentialHostsCache(root: JSONObject) {
		val next = HashSet<String>()
		val keys = root.keys()
		while (keys.hasNext()) {
			val host = keys.next()
			val obj = root.optJSONObject(host) ?: continue
			if (host.isNotEmpty() &&
				obj.optString("username", "").isNotEmpty() &&
				obj.optString("password", "").isNotEmpty()
			) {
				next.add(host)
			}
		}
		credentialHostsCache = next
	}

	fun hasCredentialFast(context: Context, urlOrHost: String?): Boolean {
		val host = normalizeHostKey(urlOrHost)
		if (host.isEmpty()) return false
		val cached = credentialHostsCache
		if (cached != null) return cached.contains(host)
		val root = readJsonObject(context, KEY_CREDENTIALS)
		refreshCredentialHostsCache(root)
		return credentialHostsCache?.contains(host) == true
	}

	fun saveCredential(context: Context, urlOrHost: String, username: String, password: String) {
		val appCtx = context.applicationContext
		val host = normalizeHostKey(urlOrHost)
		val userClean = username.trim()
		if (host.isEmpty() || userClean.isEmpty() || password.isEmpty()) return
		val nextCache = HashSet(credentialHostsCache ?: emptySet())
		nextCache.add(host)
		credentialHostsCache = nextCache

		storeExecutor.execute {
			val root = readJsonObject(appCtx, KEY_CREDENTIALS)
			val entry = JSONObject()
				.put("username", userClean)
				.put("password", password)
				.put("updatedAt", System.currentTimeMillis())
			root.put(host, entry)
			refreshCredentialHostsCache(root)
			prefs(appCtx).edit().putString(KEY_CREDENTIALS, root.toString()).commit()
		}
	}

	fun getCredential(context: Context, urlOrHost: String?): SavedCredential? {
		val host = normalizeHostKey(urlOrHost)
		if (host.isEmpty()) return null
		val root = readJsonObject(context, KEY_CREDENTIALS)
		refreshCredentialHostsCache(root)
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
		refreshCredentialHostsCache(root)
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
		val appCtx = context.applicationContext
		val norm = normalizeHostKey(host)
		if (norm.isEmpty()) return
		val nextCache = HashSet(credentialHostsCache ?: emptySet())
		nextCache.remove(norm)
		credentialHostsCache = nextCache

		storeExecutor.execute {
			val root = readJsonObject(appCtx, KEY_CREDENTIALS)
			root.remove(norm)
			refreshCredentialHostsCache(root)
			prefs(appCtx).edit().putString(KEY_CREDENTIALS, root.toString()).commit()
		}
	}

	fun snapshotCookiesFromWebViewAsync(
		context: Context,
		extraUrl: String? = null,
		flushCookieManager: Boolean = false,
	) {
		val appCtx = context.applicationContext
		storeExecutor.execute {
			snapshotCookiesSync(appCtx, extraUrl, flushCookieManager)
		}
	}

	fun snapshotCookiesFromWebView(context: Context, extraUrl: String? = null) {
		snapshotCookiesSync(context.applicationContext, extraUrl, flushCookieManager = true)
	}

	private fun snapshotCookiesSync(
		appCtx: Context,
		extraUrl: String?,
		flushCookieManager: Boolean,
	) {
		try {
			val cm = CookieManager.getInstance()
			cm.setAcceptCookie(true)
			if (flushCookieManager) {
				cm.flush()
			}
			val existing = readJsonObject(appCtx, KEY_COOKIES)
			val origins = LinkedHashSet<String>(DEFAULT_SESSION_ORIGINS)
			val prevKeys = existing.keys()
			while (prevKeys.hasNext()) {
				normalizeOrigin(prevKeys.next())?.let { origins.add(it) }
			}
			normalizeOrigin(extraUrl)?.let { origin ->
				origins.add(origin)
				val u = Uri.parse(origin)
				val scheme = u.scheme ?: "https"
				val host = u.host?.lowercase().orEmpty()
				val root = extractRootDomain(host)
				if (root.isNotEmpty() && root != host) {
					origins.add("$scheme://$root")
				}
			}

			var updated = false
			for (origin in origins) {
				val cookieStr = cm.getCookie(origin)?.trim().orEmpty()
				if (cookieStr.isNotEmpty() && existing.optString(origin, "") != cookieStr) {
					existing.put(origin, cookieStr)
					updated = true
				}
			}
			if (updated) {
				prefs(appCtx).edit().putString(KEY_COOKIES, existing.toString()).commit()
			}
			markWebViewSeeded(appCtx)
		} catch (_: Throwable) {
			// Ignore WebView initialization timing errors on devices without WebView provider
		}
	}

	fun saveLocalStorageSnapshot(context: Context, hostOrUrl: String?, jsonEntries: String) {
		val appCtx = context.applicationContext
		val host = normalizeHostKey(hostOrUrl)
		if (host.isEmpty()) return
		storeExecutor.execute {
			val incoming = try {
				JSONObject(jsonEntries)
			} catch (_: Exception) {
				return@execute
			}
			val filtered = JSONObject()
			var totalChars = 0
			val keys = incoming.keys()
			while (keys.hasNext()) {
				val k = keys.next()
				val v = incoming.optString(k, "")
				// Skip huge engine/vision caches; keep auth tokens, preferences, and user session keys
				if (k.startsWith("cc-canvas-tpl-v1:") || v.length > 24_000) continue
				if (totalChars + k.length + v.length > 64_000) continue
				filtered.put(k, v)
				totalChars += k.length + v.length
			}
			if (filtered.length() > 0) {
				val root = readJsonObject(appCtx, KEY_STORAGE)
				if (root.optJSONObject(host)?.toString() != filtered.toString()) {
					root.put(host, filtered)
					prefs(appCtx).edit().putString(KEY_STORAGE, root.toString()).commit()
				}
			}
		}
	}

	fun saveIndexedDbSnapshot(context: Context, hostOrUrl: String?, jsonPayload: String) {
		val appCtx = context.applicationContext
		val host = normalizeHostKey(hostOrUrl)
		if (host.isEmpty()) return
		storeExecutor.execute {
			val incoming = try {
				JSONObject(jsonPayload)
			} catch (_: Exception) {
				return@execute
			}
			val filtered = JSONObject()
			var totalChars = 0
			val dbNames = incoming.keys()
			while (dbNames.hasNext()) {
				val dbName = dbNames.next()
				val dbObj = incoming.optJSONObject(dbName) ?: continue
				val rawDb = dbObj.toString()
				if (rawDb.length > 64_000) continue
				if (totalChars + rawDb.length > 128_000) continue
				filtered.put(dbName, dbObj)
				totalChars += rawDb.length
			}
			if (filtered.length() > 0) {
				val root = readJsonObject(appCtx, KEY_IDB)
				if (root.optJSONObject(host)?.toString() != filtered.toString()) {
					root.put(host, filtered)
					prefs(appCtx).edit().putString(KEY_IDB, root.toString()).commit()
				}
			}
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
		val appCtx = context.applicationContext
		val host = normalizeHostKey(url)
		if (host.isEmpty()) return
		storeExecutor.execute {
			val p = prefs(appCtx)
			val pendingSet = p.getStringSet(KEY_PENDING_STORAGE, null) ?: return@execute
			if (!pendingSet.contains(host)) return@execute
			val nextPending = HashSet(pendingSet)
			nextPending.remove(host)
			p.edit().putStringSet(KEY_PENDING_STORAGE, nextPending).commit()
		}
	}

	fun getPendingIndexedDbJson(context: Context, url: String?): String? {
		val host = normalizeHostKey(url)
		if (host.isEmpty()) return null
		val p = prefs(context)
		val pendingSet = p.getStringSet(KEY_PENDING_IDB, null) ?: return null
		if (!pendingSet.contains(host)) return null

		val idbRoot = readJsonObject(context, KEY_IDB)
		val hostObj = idbRoot.optJSONObject(host)
		if (hostObj == null || hostObj.length() == 0) {
			markPendingIndexedDbConsumed(context, url)
			return null
		}
		return hostObj.toString()
	}

	fun markPendingIndexedDbConsumed(context: Context, url: String?) {
		val appCtx = context.applicationContext
		val host = normalizeHostKey(url)
		if (host.isEmpty()) return
		storeExecutor.execute {
			val p = prefs(appCtx)
			val pendingSet = p.getStringSet(KEY_PENDING_IDB, null) ?: return@execute
			if (!pendingSet.contains(host)) return@execute
			val nextPending = HashSet(pendingSet)
			nextPending.remove(host)
			p.edit().putStringSet(KEY_PENDING_IDB, nextPending).commit()
		}
	}

	private fun queueAllSavedStorageForHydration(context: Context) {
		val storageRoot = readJsonObject(context, KEY_STORAGE)
		val storageHosts = HashSet<String>()
		val sKeys = storageRoot.keys()
		while (sKeys.hasNext()) {
			val h = sKeys.next()
			if (h.isNotEmpty()) storageHosts.add(h)
		}

		val idbRoot = readJsonObject(context, KEY_IDB)
		val idbHosts = HashSet<String>()
		val iKeys = idbRoot.keys()
		while (iKeys.hasNext()) {
			val h = iKeys.next()
			if (h.isNotEmpty()) idbHosts.add(h)
		}

		val editor = prefs(context).edit()
		if (storageHosts.isNotEmpty()) {
			editor.putStringSet(KEY_PENDING_STORAGE, storageHosts)
		}
		if (idbHosts.isNotEmpty()) {
			editor.putStringSet(KEY_PENDING_IDB, idbHosts)
		}
		if (storageHosts.isNotEmpty() || idbHosts.isNotEmpty()) {
			editor.commit()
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
				val host = try {
					Uri.parse(origin).host?.lowercase().orEmpty()
				} catch (_: Exception) {
					""
				}
				val rootDomain = extractRootDomain(host)
				val isRootHost = host.isNotEmpty() && host == rootDomain
				val pairs = raw.split(';')
				for (pair in pairs) {
					val clean = pair.trim()
					val eq = clean.indexOf('=')
					if (eq <= 0) continue
					val cookieName = clean.substring(0, eq).trim()
					val hostLine = buildString {
						append(clean)
						append("; Path=/; Max-Age=2592000")
						if (isHttps) append("; Secure")
					}
					cm.setCookie(origin, hostLine)

					// Preserve domain-scoped OAuth/SSO cookies (e.g. .google.com, .chess.com, .chesspoint.org)
					if (isRootHost && !cookieName.startsWith("__Host-", ignoreCase = true)) {
						val domainLine = buildString {
							append(clean)
							append("; Domain=.")
							append(rootDomain)
							append("; Path=/; Max-Age=2592000")
							if (isHttps) append("; Secure")
						}
						cm.setCookie(origin, domainLine)
					}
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
	 * (where noBackupFilesDir does NOT yet contain webview_seeded.flag) and asynchronously pushes
	 * backed-up cookies + localStorage + IndexedDB tokens into WebView off the main thread.
	 */
	fun hydrateIfRestored(context: Context) {
		val appCtx = context.applicationContext
		storeExecutor.execute {
			val flag = try {
				File(appCtx.noBackupFilesDir, FLAG_WEBVIEW_SEEDED)
			} catch (_: Exception) {
				null
			}
			if (flag != null && flag.exists()) return@execute

			val hasCookies = readJsonObject(appCtx, KEY_COOKIES).length() > 0
			val hasStorage = readJsonObject(appCtx, KEY_STORAGE).length() > 0
			val hasIdb = readJsonObject(appCtx, KEY_IDB).length() > 0
			if (hasCookies) {
				applySavedCookiesToWebView(appCtx)
			}
			if (hasStorage || hasIdb) {
				queueAllSavedStorageForHydration(appCtx)
			}
			if (hasCookies || hasStorage || hasIdb || listCredentials(appCtx).isNotEmpty()) {
				markWebViewSeeded(appCtx)
			}
		}
	}

	fun exportBackupJson(context: Context): String {
		snapshotCookiesSync(context.applicationContext, null, flushCookieManager = true)
		val root = JSONObject()
			.put("version", 2)
			.put("exportedAt", System.currentTimeMillis())
			.put("credentials", readJsonObject(context, KEY_CREDENTIALS))
			.put("cookies", readJsonObject(context, KEY_COOKIES))
			.put("storage", readJsonObject(context, KEY_STORAGE))
			.put("indexedDb", readJsonObject(context, KEY_IDB))
		return root.toString(2)
	}

	data class RestoreSummary(
		val credentialCount: Int,
		val cookieOriginCount: Int,
		val storageHostCount: Int,
		val indexedDbHostCount: Int,
	)

	fun importBackupJson(context: Context, rawJson: String): RestoreSummary? {
		val appCtx = context.applicationContext
		val root = try {
			JSONObject(rawJson)
		} catch (_: Exception) {
			return null
		}
		if (!root.has("credentials") && !root.has("cookies") && !root.has("storage") && !root.has("indexedDb")) {
			return null
		}

		val mergedCreds = readJsonObject(appCtx, KEY_CREDENTIALS)
		val inCreds = root.optJSONObject("credentials")
		if (inCreds != null) {
			val keys = inCreds.keys()
			while (keys.hasNext()) {
				val k = keys.next()
				val entry = inCreds.optJSONObject(k) ?: continue
				mergedCreds.put(k, entry)
			}
		}

		val mergedCookies = readJsonObject(appCtx, KEY_COOKIES)
		val inCookies = root.optJSONObject("cookies")
		if (inCookies != null) {
			val keys = inCookies.keys()
			while (keys.hasNext()) {
				val origin = keys.next()
				val valStr = inCookies.optString(origin, "")
				if (valStr.isNotEmpty()) mergedCookies.put(origin, valStr)
			}
		}

		val mergedStorage = readJsonObject(appCtx, KEY_STORAGE)
		val inStorage = root.optJSONObject("storage")
		if (inStorage != null) {
			val keys = inStorage.keys()
			while (keys.hasNext()) {
				val host = keys.next()
				val obj = inStorage.optJSONObject(host) ?: continue
				mergedStorage.put(host, obj)
			}
		}

		val mergedIdb = readJsonObject(appCtx, KEY_IDB)
		val inIdb = root.optJSONObject("indexedDb")
		if (inIdb != null) {
			val keys = inIdb.keys()
			while (keys.hasNext()) {
				val host = keys.next()
				val obj = inIdb.optJSONObject(host) ?: continue
				mergedIdb.put(host, obj)
			}
		}

		prefs(appCtx).edit()
			.putString(KEY_CREDENTIALS, mergedCreds.toString())
			.putString(KEY_COOKIES, mergedCookies.toString())
			.putString(KEY_STORAGE, mergedStorage.toString())
			.putString(KEY_IDB, mergedIdb.toString())
			.commit()

		refreshCredentialHostsCache(mergedCreds)
		applySavedCookiesToWebView(appCtx)
		queueAllSavedStorageForHydration(appCtx)
		markWebViewSeeded(appCtx)

		return RestoreSummary(
			credentialCount = inCreds?.length() ?: 0,
			cookieOriginCount = inCookies?.length() ?: 0,
			storageHostCount = inStorage?.length() ?: 0,
			indexedDbHostCount = inIdb?.length() ?: 0,
		)
	}

	fun clearAll(context: Context) {
		val appCtx = context.applicationContext
		credentialHostsCache = emptySet()
		storeExecutor.execute {
			prefs(appCtx).edit().clear().commit()
			try {
				File(appCtx.noBackupFilesDir, FLAG_WEBVIEW_SEEDED).delete()
			} catch (_: Exception) {
				// ignore
			}
		}
	}

	fun getSummaryText(context: Context): String {
		val creds = listCredentials(context)
		val cookies = readJsonObject(context, KEY_COOKIES)
		val storage = readJsonObject(context, KEY_STORAGE)
		val idb = readJsonObject(context, KEY_IDB)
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
		val ik = idb.keys()
		while (ik.hasNext()) {
			val h = normalizeHostKey(ik.next())
			if (h.isNotEmpty()) sites.add(h)
		}
		val siteList = if (sites.isEmpty()) "none yet" else sites.joinToString(", ")
		val tokenHosts = storage.length() + idb.length()
		return "Remembered logins: ${creds.size} • Cookie origins: ${cookies.length()} • Token stores: $tokenHosts ($siteList)"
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
