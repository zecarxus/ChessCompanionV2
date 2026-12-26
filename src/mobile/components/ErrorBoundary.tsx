import React from "react"

interface State {
	hasError: boolean
	message: string
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
	constructor(props: { children: React.ReactNode }) {
		super(props)
		this.state = { hasError: false, message: "" }
	}

	static getDerivedStateFromError(error: Error): State {
		let friendly = error.message || "Something went wrong."
		try {
			const parsed = JSON.parse(error.message) as { error?: string; operationType?: string; path?: string }
			if (parsed && typeof parsed.error === "string") {
				friendly = `Database error (${parsed.operationType ?? "request"}${parsed.path ? ` on ${parsed.path}` : ""}): ${parsed.error}`
			}
		} catch {
			// Use raw message
		}
		return { hasError: true, message: friendly }
	}

	componentDidCatch(error: Error): void {
		console.error("App ErrorBoundary caught:", error)
	}

	render(): React.ReactNode {
		if (this.state.hasError) {
			return (
				<div className="flex min-h-[100dvh] items-center justify-center bg-[#111315] p-6 text-gray-100">
					<div className="w-full max-w-md rounded-xl bg-[#1a1d21] p-6 ring-1 ring-white/10">
						<h1 className="text-lg font-bold text-white">Something went wrong</h1>
						<p className="mt-2 break-words text-sm text-gray-400">{this.state.message}</p>
						<button
							type="button"
							onClick={() => window.location.reload()}
							className="mt-5 min-h-[44px] w-full rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-[#0b0d10] transition hover:bg-emerald-400"
						>
							Reload app
						</button>
					</div>
				</div>
			)
		}
		return this.props.children
	}
}
