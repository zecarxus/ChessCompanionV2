package com.chesscompanion.mobile

import android.content.Context
import android.provider.Settings

object LicenseManager {
	private const val PREFS_NAME = "cc_license_v1"
	private const val KEY_LICENSE_ID = "key_id"
	private const val KEY_UID = "uid"
	private const val KEY_PLAN = "plan"
	private const val KEY_EXPIRES_AT = "expires_at_ms"
	private const val KEY_PORTAL_URL = "portal_url"

	// Default hosted activation portal URL. Can be updated anytime via the in-app portal setting.
	const val DEFAULT_PORTAL_URL =
		"https://ais-pre-zf3wmo7ecqgu2ylptpddvs-1019997335145.asia-southeast1.run.app"

	private fun prefs(context: Context) =
		context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	fun getDeviceId(context: Context): String {
		val raw = Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID) ?: "unknown"
		val sanitized = raw.replace(Regex("[^a-zA-Z0-9_-]"), "").take(64)
		val combined = "and-$sanitized"
		return if (combined.length >= 8) combined else "and-device01"
	}

	fun getPortalUrl(context: Context): String {
		val saved = prefs(context).getString(KEY_PORTAL_URL, null)?.trim()
		return if (!saved.isNullOrEmpty() && saved.startsWith("https://")) saved else DEFAULT_PORTAL_URL
	}

	fun setPortalUrl(context: Context, url: String) {
		val trimmed = url.trim().trimEnd('/')
		if (trimmed.startsWith("https://")) {
			prefs(context).edit().putString(KEY_PORTAL_URL, trimmed).apply()
		}
	}

	fun saveActivatedLicense(
		context: Context,
		keyId: String,
		uid: String,
		plan: String,
		expiresAtMs: Long,
	) {
		prefs(context).edit()
			.putString(KEY_LICENSE_ID, keyId)
			.putString(KEY_UID, uid)
			.putString(KEY_PLAN, plan)
			.putLong(KEY_EXPIRES_AT, expiresAtMs)
			.apply()
	}

	fun clearLicense(context: Context) {
		prefs(context).edit()
			.remove(KEY_LICENSE_ID)
			.remove(KEY_UID)
			.remove(KEY_PLAN)
			.remove(KEY_EXPIRES_AT)
			.apply()
	}

	fun getActiveKeyId(context: Context): String {
		return prefs(context).getString(KEY_LICENSE_ID, "") ?: ""
	}

	fun getActivePlan(context: Context): String {
		return prefs(context).getString(KEY_PLAN, "") ?: ""
	}

	fun isLicenseActive(context: Context): Boolean {
		val key = getActiveKeyId(context)
		if (key.isBlank()) return false
		val plan = getActivePlan(context)
		val expiresAt = prefs(context).getLong(KEY_EXPIRES_AT, 0L)
		return when (plan) {
			"lifetime" -> expiresAt == 0L
			"monthly", "yearly" -> expiresAt > System.currentTimeMillis()
			else -> false
		}
	}
}
