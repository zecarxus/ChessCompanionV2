const baseUrl = "https://lichess.org/api"

export interface CloudEval {
	fen: string
	knodes: number
	depth: number
	pvs: PV[]
}

export interface PV {
	moves: string
	cp?: number
	mate?: number
}

const MAX_CACHE = 100
const evalCache = new Map<string, CloudEval>()

export const cloudEval = (fen: string, multilines: number): Promise<CloudEval | null> => {
	const key = `${fen}|${multilines}`
	const cached = evalCache.get(key)
	if (cached) return Promise.resolve(cached)

	return new Promise((resolve) => {
		let settled = false
		const timer = setTimeout(() => {
			if (settled) return
			settled = true
			resolve(null)
		}, 2200)

		chrome.runtime.sendMessage(
			{
				id: "fetchData",
				url: `${baseUrl}/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${encodeURIComponent(String(multilines))}`,
			},
			(response) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				if (!response || response.error || !response.response || "error" in response.response) {
					resolve(null)
					return
				}
				const data = response.response as CloudEval
				if (evalCache.size >= MAX_CACHE) {
					const oldest = evalCache.keys().next().value
					if (oldest) evalCache.delete(oldest)
				}
				evalCache.set(key, data)
				resolve(data)
			},
		)
	})
}
