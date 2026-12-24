import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { VitePWA } from "vite-plugin-pwa"

export default defineConfig({
	plugins: [
		react(),
		tailwindcss(),
		VitePWA({
			registerType: "autoUpdate",
			includeAssets: ["favicon.png", "apple-touch-icon.png", "engine/stockfish.js", "engine/stockfish.wasm.js", "engine/stockfish.wasm"],
			manifest: {
				id: "/",
				name: "ChessCompanion Mobile",
				short_name: "ChessComp",
				description: "Mobile-first chess analysis app with Stockfish WASM/ASM, Lichess cloud eval, multi-PV arrows, and PGN/FEN import.",
				theme_color: "#111315",
				background_color: "#111315",
				display: "standalone",
				orientation: "portrait-primary",
				start_url: "/",
				scope: "/",
				icons: [
					{
						src: "/pwa-192x192.png",
						sizes: "192x192",
						type: "image/png",
						purpose: "any",
					},
					{
						src: "/pwa-512x512.png",
						sizes: "512x512",
						type: "image/png",
						purpose: "any",
					},
					{
						src: "/pwa-maskable-512x512.png",
						sizes: "512x512",
						type: "image/png",
						purpose: "maskable",
					},
				],
			},
			workbox: {
				maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
				globPatterns: ["**/*.{js,css,html,ico,png,svg,wasm,woff,woff2}"],
				navigateFallbackDenylist: [/^\/api\//],
				runtimeCaching: [
					{
						urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
						handler: "CacheFirst",
						options: {
							cacheName: "google-fonts-cache",
							expiration: {
								maxEntries: 10,
								maxAgeSeconds: 60 * 60 * 24 * 365,
							},
							cacheableResponse: {
								statuses: [0, 200],
							},
						},
					},
					{
						urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
						handler: "CacheFirst",
						options: {
							cacheName: "gstatic-fonts-cache",
							expiration: {
								maxEntries: 10,
								maxAgeSeconds: 60 * 60 * 24 * 365,
							},
							cacheableResponse: {
								statuses: [0, 200],
							},
						},
					},
				],
			},
			devOptions: {
				enabled: true,
				type: "module",
			},
		}),
	],
	server: {
		host: "0.0.0.0",
		port: 3000,
		allowedHosts: true,
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
	},
})
