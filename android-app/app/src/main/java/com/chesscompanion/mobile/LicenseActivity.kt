package com.chesscompanion.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject

class LicenseActivity : AppCompatActivity() {

	private lateinit var webView: WebView

	@SuppressLint("SetJavaScriptEnabled")
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		val deviceId = LicenseManager.getDeviceId(this)
		val portalBase = LicenseManager.getPortalUrl(this)
		val startUrl = "$portalBase/?activate=1&deviceId=$deviceId"

		val root = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setBackgroundColor(Color.rgb(17, 19, 21))
		}

		val header = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			setBackgroundColor(Color.rgb(26, 29, 33))
			val pad = (12 * resources.displayMetrics.density).toInt()
			setPadding(pad, pad, pad, pad)

			addView(
				TextView(context).apply {
					text = "Activate License Key"
					textSize = 16f
					setTextColor(Color.WHITE)
					layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
				},
			)

			addView(
				Button(context).apply {
					text = "Close"
					isAllCaps = false
					setTextColor(Color.rgb(209, 213, 219))
					setBackgroundColor(Color.rgb(38, 42, 48))
					setOnClickListener { finish() }
				},
			)
		}

		webView = WebView(this).apply {
			settings.javaScriptEnabled = true
			settings.domStorageEnabled = true
			settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
			settings.userAgentString = settings.userAgentString.replace("; wv", "")
			addJavascriptInterface(LicenseBridge(), "ChessCompanionLicense")
			webViewClient = object : WebViewClient() {
				override fun shouldOverrideUrlLoading(
					view: WebView?,
					request: WebResourceRequest?,
				): Boolean {
					val url = request?.url?.toString() ?: return false
					return !url.startsWith("https://")
				}
			}
			loadUrl(startUrl)
		}

		root.addView(header)
		root.addView(
			webView,
			LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				0,
				1f,
			),
		)

		setContentView(root)
	}

	private inner class LicenseBridge {
		@JavascriptInterface
		fun onLicenseActivated(jsonPayload: String) {
			runOnUiThread {
				try {
					val obj = JSONObject(jsonPayload)
					val keyId = obj.optString("keyId", "").trim()
					val uid = obj.optString("uid", "").trim()
					val plan = obj.optString("plan", "").trim()
					val expiresAtMs = obj.optLong("expiresAtMs", 0L)
					val deviceId = obj.optString("deviceId", "").trim()
					val expectedDevice = LicenseManager.getDeviceId(this@LicenseActivity)

					if (keyId.length >= 8 && uid.isNotEmpty() && (plan == "lifetime" || plan == "yearly" || plan == "monthly") && deviceId == expectedDevice) {
						LicenseManager.saveActivatedLicense(
							this@LicenseActivity,
							keyId,
							uid,
							plan,
							expiresAtMs,
						)
						Toast.makeText(
							this@LicenseActivity,
							"License activated ($keyId)!",
							Toast.LENGTH_LONG,
						).show()
						setResult(Activity.RESULT_OK)
						finish()
					}
				} catch (_: Exception) {
					Toast.makeText(
						this@LicenseActivity,
						"Could not verify activation response.",
						Toast.LENGTH_SHORT,
					).show()
				}
			}
		}
	}
}
