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

export const cloudEval = (fen: string, multilines: number): Promise<CloudEval | null> =>
	new Promise((resolve) => {
		chrome.runtime.sendMessage(
			{
				id: "fetchData",
				url: `${baseUrl}/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${encodeURIComponent(String(multilines))}`,
			},
			(response) => {
				if (!response || response.error || !response.response || "error" in response.response) {
					resolve(null)
					return
				}
				resolve(response.response as CloudEval)
			},
		)
	})
