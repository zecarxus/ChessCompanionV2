package com.chesscompanion.mobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

class MainActivity : AppCompatActivity() {

	private val projectionLauncher =
		registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
			if (result.resultCode == Activity.RESULT_OK && result.data != null) {
				val serviceIntent = Intent(this, OverlayService::class.java).apply {
					action = OverlayService.ACTION_START
					putExtra(OverlayService.EXTRA_RESULT_CODE, result.resultCode)
					putExtra(OverlayService.EXTRA_RESULT_DATA, result.data)
				}
				ContextCompat.startForegroundService(this, serviceIntent)
				Toast.makeText(this, "Overlay started. Open Chess.com now.", Toast.LENGTH_LONG).show()
				moveTaskToBack(true)
			} else {
				Toast.makeText(this, "Screen capture permission denied.", Toast.LENGTH_SHORT).show()
			}
		}

	private val notificationPermissionLauncher =
		registerForActivityResult(ActivityResultContracts.RequestPermission()) {
			requestScreenCapture()
		}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		val scroll = ScrollView(this).apply {
			setBackgroundColor(Color.rgb(17, 19, 21))
		}
		val container = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(56, 96, 56, 72)
		}

		val title = TextView(this).apply {
			text = "ChessCompanion"
			textSize = 28f
			setTextColor(Color.WHITE)
		}
		val subtitle = TextView(this).apply {
			text = "Native Android port preserving zecarxus/ChessCompanionV1 with both WebView injection and system-wide screen overlay."
			textSize = 14f
			setTextColor(Color.rgb(156, 163, 175))
			setPadding(0, 14, 0, 48)
		}

		container.addView(title)
		container.addView(subtitle)

		container.addView(
			modeCard(
				heading = "1. Chess.com WebView Overlay (Recommended)",
				body = "Exact 1:1 port of the PC extension. Reads Chess.com DOM directly, injects Stockfish + Lichess cloud eval arrows, draggable touch menu, Copy FEN/PGN, Open in Lichess. No special permissions required.",
				buttonText = "Open Chess.com Overlay",
				accent = true,
			) {
				startActivity(Intent(this, ChessWebViewActivity::class.java))
			},
		)

		container.addView(
			modeCard(
				heading = "2. System Screen Overlay (Any Chess App)",
				body = "Draws floating click-through arrows over the Chess.com Android app using MediaProjection + SYSTEM_ALERT_WINDOW. Includes draggable control panel and 8x8 board calibration grid. Pixel scanning detects board changes; use FEN input or WebView mode for exact mid-game positions.",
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
					topMargin = 24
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

	private fun startOverlayFlow() {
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
			setBackgroundColor(Color.rgb(26, 29, 33))
			setPadding(36, 32, 36, 32)
			layoutParams = LinearLayout.LayoutParams(
				LinearLayout.LayoutParams.MATCH_PARENT,
				LinearLayout.LayoutParams.WRAP_CONTENT,
			).apply {
				bottomMargin = 28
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
					setPadding(0, 12, 0, 24)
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
