import express from "express"
import path from "path"
import { fileURLToPath } from "url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const app = express()
const port = Number(process.env.PORT) || 3000
const host = "0.0.0.0"
const isDev = process.argv.includes("--dev")

app.get("/api/health", (_req, res) => {
	res.json({ ok: true })
})

app.get("/api/cloud-eval", async (req, res) => {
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

		return res.json(data)
	} catch {
		return res.status(502).json({ error: "Failed to reach Lichess cloud eval" })
	}
})

async function start() {
	if (isDev) {
		const { createServer: createViteServer } = await import("vite")
		const vite = await createViteServer({
			server: { middlewareMode: true },
			appType: "spa",
		})
		app.use(vite.middlewares)
	} else {
		const distDir = path.join(__dirname, "dist")
		app.use(express.static(distDir))
		app.use((_req, res) => {
			res.sendFile(path.join(distDir, "index.html"))
		})
	}

	app.listen(port, host, () => {
		console.log(`Server listening on http://${host}:${port} (${isDev ? "dev" : "prod"})`)
	})
}

start().catch((err) => {
	console.error("Failed to start server:", err)
	process.exit(1)
})
