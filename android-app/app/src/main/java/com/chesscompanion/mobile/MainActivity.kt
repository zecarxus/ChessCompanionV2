package com.chesscompanion.mobile

import android.Manifest
import android.app.Activity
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
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

class MainActivity : AppCompatActivity() {

	private fun dp(v: Float): Int = (v * resources.displayMetrics.density).toInt()

	private val projectionLauncher =
		registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
			if (result.resultCode == Activity.RESULT_OK && result.data != null) {
				val serviceIntent = Intent(this, OverlayService::class.java).apply {
					action = OverlayService.ACTION_START
					putExtra(OverlayService.EXTRA_RESULT_CODE, result.resultCode)
					putExtra(OverlayService.EXTRA_RESULT_DATA, result.data)
				}
				ContextCompat.startForegroundService(this, serviceIntent)
				Toast.makeText(this, "Overlay started. Open your chess app now.", Toast.LENGTH_LONG).show()
				moveTaskToBack(true)
			} else {
				Toast.makeText(this, "Screen capture permission denied.", Toast.LENGTH_SHORT).show()
			}
		}

	private lateinit var licenseBannerText: TextView
	private lateinit var licenseActionBtn: Button

	private val licenseLauncher =
		registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
			if (result.resultCode == Activity.RESULT_OK) {
				refreshLicenseBanner()
			}
		}

	private val notificationPermissionLauncher =
		registerForActivityResult(ActivityResultContracts.RequestPermission()) {
			requestScreenCapture()
		}

	private fun refreshLicenseBanner() {
		if (!::licenseBannerText.isInitialized || !::licenseActionBtn.isInitialized) return
		val active = LicenseManager.isLicenseActive(this)
		if (active) {
			val planLabel = when (LicenseManager.getActivePlan(this)) {
				"yearly" -> "Yearly Access"
				"lifetime" -> "Lifetime Pro"
				else -> "Monthly Pass"
			}
			licenseBannerText.text = "Licensed: $planLabel · ${LicenseManager.getActiveKeyId(this)}"
			licenseBannerText.setTextColor(Color.rgb(52, 211, 153))
			licenseActionBtn.text = "Manage / Switch Key"
		} else {
			licenseBannerText.text = "Locked · Activate a one-time license key to unlock overlays on this device (${LicenseManager.getDeviceId(this).take(14)})."
			licenseBannerText.setTextColor(Color.rgb(251, 191, 36))
			licenseActionBtn.text = "Activate License Key"
		}
	}

	private fun ensureLicensed(): Boolean {
		if (LicenseManager.isLicenseActive(this)) return true
		Toast.makeText(this, "Activate your license key first to unlock overlays.", Toast.LENGTH_SHORT).show()
		licenseLauncher.launch(Intent(this, LicenseActivity::class.java))
		return false
	}

	override fun onResume() {
		super.onResume()
		refreshLicenseBanner()
	}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		val scroll = ScrollView(this).apply {
			setBackgroundColor(Color.rgb(17, 19, 21))
		}
		val container = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(dp(20f), dp(34f), dp(20f), dp(28f))
		}

		val title = TextView(this).apply {
			text = "ChessCompanion"
			textSize = 28f
			setTextColor(Color.WHITE)
		}
		val subtitle = TextView(this).apply {
			text = "Native Android port preserving zecarxus/ChessCompanionV1 with WebView injection for any chess link and system-wide screen overlay."
			textSize = 14f
			setTextColor(Color.rgb(156, 163, 175))
			setPadding(0, dp(6f), 0, dp(14f))
		}

		container.addView(title)
		container.addView(subtitle)

		licenseBannerText = TextView(this).apply {
			textSize = 12f
			setPadding(0, 0, 0, dp(8f))
		}
		licenseActionBtn = Button(this).apply {
			isAllCaps = false
			setTextColor(Color.rgb(11, 13, 16))
			setBackgroundColor(Color.rgb(16, 185, 129))
			setOnClickListener {
				licenseLauncher.launch(Intent(this@MainActivity, LicenseActivity::class.java))
			}
		}
		container.addView(
			LinearLayout(this).apply {
				orientation = LinearLayout.VERTICAL
				background = GradientDrawable().apply {
					cornerRadius = dp(10f).toFloat()
					setColor(Color.rgb(26, 29, 33))
				}
				setPadding(dp(14f), dp(12f), dp(14f), dp(12f))
				layoutParams = LinearLayout.LayoutParams(
					LinearLayout.LayoutParams.MATCH_PARENT,
					LinearLayout.LayoutParams.WRAP_CONTENT,
				).apply {
					bottomMargin = dp(14f)
				}
				addView(licenseBannerText)
				addView(licenseActionBtn)
			},
		)
		refreshLicenseBanner()

		container.addView(
			modeCard(
				heading = "1. Chess.com WebView Overlay (Recommended)",
				body = "Exact 1:1 port of the PC extension. Reads Chess.com DOM directly, injects Stockfish + Lichess cloud eval arrows, draggable touch menu, Copy FEN/PGN, Open in Lichess.",
				buttonText = "Open Chess.com Overlay",
				accent = true,
			) {
				openSite("https://www.chess.com/play/computer")
			},
		)

		container.addView(
			modeCard(
				heading = "2. Lichess.org WebView Overlay",
				body = "Direct Chessground (cg-board) DOM reading inside the same rock-solid WebView overlay with auto-fallback to ASM Stockfish + Lichess cloud eval.",
				buttonText = "Open Lichess.org Overlay",
				accent = false,
			) {
				openSite("https://lichess.org")
			},
		)

		container.addView(
			modeCard(
				heading = "3. ChessPoint.org WebView Overlay",
				body = "Opens ChessPoint.org with native Canvas + Move Timeline detection and both-sides arrows directly inside the browser (plus DOM board support). Screen Overlay below remains available for external native apps.",
				buttonText = "Open ChessPoint.org Overlay",
				accent = false,
			) {
				openSite("https://chesspoint.org")
			},
		)

		container.addView(customLinkCard())

		container.addView(
			modeCard(
				heading = "5. System Screen Overlay (Any Native Chess App)",
				body = "Draws floating click-through arrows over native chess apps. On Android 14+, choose 'Entire screen' (not 'Single app') when prompted so capture never stops when switching apps.",
				buttonText = "Start Screen Overlay",
				accent = false,
			) {
				startOverlayFlow()
			},
		)

		container.addView(
			Button(this).apply {
				text = "Stop Active Overlay"
				isAllCaps = false
				setTextColor(Color.rgb(248, 113, 113))
				setBackgroundColor(Color.rgb(26, 29, 33))
				layoutParams = LinearLayout.LayoutParams(
					LinearLayout.LayoutParams.MATCH_PARENT,
					LinearLayout.LayoutParams.WRAP_CONTENT,
				).apply {
					topMargin = dp(8f)
				}
				setOnClickListener {
					stopService(Intent(this@MainActivity, OverlayService::class.java))
					Toast.makeText(this@MainActivity, "Overlay stopped.", Toast.LENGTH_SHORT).show()
				}
			},
		)

		scroll.addView(container)
		setContentView(scroll)
	}

	private fun customLinkCard(): LinearLayout {
		val urlInput = EditText(this).apply {
			hint = "https://lichess.org or any chess link"
			setHintTextColor(Color.rgb(107, 114, 128))
			setTextColor(Color.WHITE)
			textSize = 14f
			isSingleLine = true
			inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
			setPadding(dp(12f), dp(10f), dp(12f), dp(10f))
			background = GradientDrawable().apply {
				cornerRadius = dp(8f).toFloat()
				setColor(Color.rgb(17, 19, 21))
				setStroke(dp(1f), Color.rgb(60, 66, 76))
			}
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				bottomMargin = dp(8f)
			}
		}

		fun quickChip(label: String, targetUrl: String): Button {
			return Button(this).apply {
				text = label
				isAllCaps = false
				textSize = 12f
				setTextColor(Color.rgb(209, 213, 219))
				background = GradientDrawable().apply {
					cornerRadius = dp(6f).toFloat()
					setColor(Color.rgb(38, 42, 48))
				}
				setPadding(dp(8f), dp(4f), dp(8f), dp(4f))
				minHeight = 0
				minimumHeight = 0
				setOnClickListener {
					urlInput.setText(targetUrl)
					urlInput.setSelection(targetUrl.length)
				}
			}
		}

		val chipsRow = LinearLayout(this).apply {
			orientation = LinearLayout.HORIZONTAL
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				bottomMargin = dp(10f)
			}
			addView(
				quickChip("Lichess", "https://lichess.org"),
				LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
					rightMargin = dp(6f)
				},
			)
			addView(
				quickChip("ChessPoint", "https://chesspoint.org"),
				LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
					rightMargin = dp(6f)
				},
			)
			addView(
				quickChip("Chess.com", "https://www.chess.com/play/computer"),
				LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
			)
		}

		return LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			background = GradientDrawable().apply {
				cornerRadius = dp(10f).toFloat()
				setColor(Color.rgb(26, 29, 33))
			}
			setPadding(dp(14f), dp(14f), dp(14f), dp(14f))
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				bottomMargin = dp(12f)
			}

			addView(
				TextView(context).apply {
					text = "4. Any Chess Website Link (WebView Overlay)"
					textSize = 16f
					setTextColor(Color.WHITE)
				},
			)
			addView(
				TextView(context).apply {
					text = "Paste any http/https chess link. Universal DOM reading supports Chess.com, Lichess/Chessground, react-chessboard, chessboard.js, shadow DOM & same-origin iframes."
					textSize = 13f
					setTextColor(Color.rgb(156, 163, 175))
					setPadding(0, dp(5f), 0, dp(10f))
				},
			)
			addView(urlInput)
			addView(chipsRow)
			addView(
				Button(context).apply {
					text = "Open Link with Overlay"
					isAllCaps = false
					gravity = Gravity.CENTER
					setTextColor(Color.WHITE)
					setBackgroundColor(Color.rgb(46, 51, 58))
					setOnClickListener {
						if (!ensureLicensed()) return@setOnClickListener
						val normalized = ChessWebViewActivity.normalizeUrl(urlInput.text?.toString())
						if (normalized == null) {
							Toast.makeText(
								this@MainActivity,
								"Enter a valid http or https chess link.",
								Toast.LENGTH_SHORT,
							).show()
							return@setOnClickListener
						}
						val intent = Intent(this@MainActivity, ChessWebViewActivity::class.java).apply {
							putExtra(ChessWebViewActivity.EXTRA_START_URL, normalized)
						}
						startActivity(intent)
					}
				},
			)
		}
	}

	private fun openSite(url: String) {
		if (!ensureLicensed()) return
		val intent = Intent(this, ChessWebViewActivity::class.java).apply {
			putExtra(ChessWebViewActivity.EXTRA_START_URL, url)
		}
		startActivity(intent)
	}

	private fun startOverlayFlow() {
		if (!ensureLicensed()) return
		if (!Settings.canDrawOverlays(this)) {
			Toast.makeText(this, "Allow 'Display over other apps' first.", Toast.LENGTH_LONG).show()
			val intent = Intent(
				Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
				Uri.parse("package:$packageName"),
			)
			startActivity(intent)
			return
		}
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
			ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
		) {
			notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
			return
		}
		requestScreenCapture()
	}

	private fun requestScreenCapture() {
		Toast.makeText(
			this,
			"Tip: Choose 'Entire screen' (not 'Single app') so overlay stays active!",
			Toast.LENGTH_LONG,
		).show()
		val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
		projectionLauncher.launch(mgr.createScreenCaptureIntent())
	}

	private fun modeCard(
		heading: String,
		body: String,
		buttonText: String,
		accent: Boolean,
		onClick: () -> Unit,
	): LinearLayout {
		return LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			background = GradientDrawable().apply {
				cornerRadius = dp(10f).toFloat()
				setColor(Color.rgb(26, 29, 33))
			}
			setPadding(dp(14f), dp(14f), dp(14f), dp(14f))
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				bottomMargin = dp(12f)
			}

			addView(
				TextView(context).apply {
					text = heading
					textSize = 16f
					setTextColor(Color.WHITE)
				},
			)
			addView(
				TextView(context).apply {
					text = body
					textSize = 13f
					setTextColor(Color.rgb(156, 163, 175))
					setPadding(0, dp(5f), 0, dp(10f))
				},
			)
			addView(
				Button(context).apply {
					text = buttonText
					isAllCaps = false
					gravity = Gravity.CENTER
					setTextColor(if (accent) Color.rgb(11, 13, 16) else Color.WHITE)
					setBackgroundColor(if (accent) Color.rgb(16, 185, 129) else Color.rgb(46, 51, 58))
					setOnClickListener { onClick() }
				},
			)
		}
	}
}
