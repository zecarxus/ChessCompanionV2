import React from "react"
import { createRoot } from "react-dom/client"
import { registerSW } from "virtual:pwa-register"
import "./index.css"
import { App } from "./App"
import { ErrorBoundary } from "./components/ErrorBoundary"

registerSW({ immediate: true })

const container = document.getElementById("root")
if (container) {
	createRoot(container).render(
		<React.StrictMode>
			<ErrorBoundary>
				<App />
			</ErrorBoundary>
		</React.StrictMode>,
	)
}
