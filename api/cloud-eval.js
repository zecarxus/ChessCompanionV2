export default async function handler(req, res) {
	if (req.method !== "GET") {
		return res.status(405).json({ error: "Method not allowed" })
	}

	const fen = typeof req.query.fen === "string" ? req.query.fen.trim() : ""
	const rawMultiPv = Number(req.query.multiPv ?? 3)
	const multiPv = Number.isInteger(rawMultiPv) ? Math.min(Math.max(rawMultiPv, 1), 5) : 3

	if (!fen || fen.length > 120) {
		return res.status(400).json({ error: "Invalid FEN parameter" })
	}

	try {
		const url = `https://lichess.org/api/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${multiPv}`
		const upstream = await fetch(url, {
			headers: { Accept: "application/json" },
		})

		const data = await upstream.json().catch(() => null)
		if (!upstream.ok || !data) {
			return res.status(upstream.status || 502).json(data ?? { error: "Cloud eval unavailable" })
		}

		res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=60")
		return res.status(200).json(data)
	} catch {
		return res.status(502).json({ error: "Failed to reach Lichess cloud eval" })
	}
}
