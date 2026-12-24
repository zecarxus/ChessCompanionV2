package com.chesscompanion.mobile

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

object LichessClient {
	private const val BASE_URL = "https://lichess.org/api/cloud-eval"
	private const val MAX_CACHE_ENTRIES = 120

	private val evalCache = object : LinkedHashMap<String, EvalResult>(MAX_CACHE_ENTRIES, 0.75f, true) {
		override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, EvalResult>?): Boolean =
			size > MAX_CACHE_ENTRIES
	}

	fun fetchRawJson(fullUrl: String): String? {
		val parsed = URL(fullUrl)
		val isAllowed =
			(parsed.host == "lichess.org" && parsed.path == "/api/cloud-eval") ||
				(parsed.host == "raw.githack.com" && parsed.path.endsWith("/manifest.json"))
		if (!isAllowed) return null

		val conn = (parsed.openConnection() as HttpURLConnection).apply {
			requestMethod = "GET"
			connectTimeout = 2000
			readTimeout = 2500
			setRequestProperty("Accept", "application/json")
		}
		return try {
			val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
			stream?.bufferedReader()?.use { it.readText() }
		} catch (_: Exception) {
			null
		} finally {
			conn.disconnect()
		}
	}

	fun fetchCloudEval(fen: String, multiPv: Int): EvalResult? {
		val clampedPv = multiPv.coerceIn(1, 5)
		val cacheKey = "$fen|$clampedPv"
		synchronized(evalCache) {
			evalCache[cacheKey]?.let { return it }
		}

		val encodedFen = URLEncoder.encode(fen, "UTF-8")
		val raw = fetchRawJson("$BASE_URL?fen=$encodedFen&multiPv=$clampedPv") ?: return null
		val result = try {
			val json = JSONObject(raw)
			if (json.has("error")) return null
			val depth = json.optInt("depth", 0)
			val pvs = json.optJSONArray("pvs") ?: return null
			val lines = mutableListOf<EvalLine>()
			for (i in 0 until pvs.length()) {
				val pv = pvs.getJSONObject(i)
				val moves = pv.optString("moves", "").split(" ").filter { it.isNotBlank() }
				val cp = if (pv.has("cp") && !pv.isNull("cp")) pv.getInt("cp") else null
				val mate = if (pv.has("mate") && !pv.isNull("mate")) pv.getInt("mate") else null
				lines.add(
					EvalLine(
						multiPv = i + 1,
						moves = moves,
						cp = cp,
						mate = mate,
						evaluation = formatScore(cp, mate),
					),
				)
			}
			if (lines.isEmpty()) return null
			EvalResult(
				fen = fen,
				depth = depth,
				evaluation = lines.first().evaluation,
				bestMove = lines.first().moves.firstOrNull() ?: "N/A",
				source = "cloud",
				lines = lines,
			)
		} catch (_: Exception) {
			null
		}

		if (result != null) {
			synchronized(evalCache) {
				evalCache[cacheKey] = result
			}
		}
		return result
	}

	fun formatScore(cp: Int?, mate: Int?): String {
		if (mate != null) return "M$mate"
		if (cp == null) return "0.00"
		val pawns = cp / 100.0
		return if (pawns > 0) String.format("+%.2f", pawns) else String.format("%.2f", pawns)
	}

	fun numericScoreForPov(line: EvalLine, sideColor: SideColor): Double {
		val base = when {
			line.mate != null -> if (line.mate > 0) 100.0 else -100.0
			line.cp != null -> line.cp / 100.0
			else -> 0.0
		}
		return if (sideColor == SideColor.WHITE) base else -base
	}

	fun arrowOpacity(best: EvalLine, candidate: EvalLine, sideColor: SideColor): Float {
		val bestVal = numericScoreForPov(best, sideColor)
		val curVal = numericScoreForPov(candidate, sideColor)
		val diff = kotlin.math.abs(curVal - bestVal)
		return when {
			diff < 0.01 -> 1.0f
			diff > 5.0 -> 0.08f
			diff > 3.0 -> 0.15f
			diff > 1.0 -> 0.34f
			diff > 0.5 -> 0.54f
			else -> 0.72f
		}
	}
}
