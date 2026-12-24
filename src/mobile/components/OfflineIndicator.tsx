import React from "react"
import { WifiOff } from "lucide-react"
import { useOnlineStatus } from "../usePWAInstall"

export const OfflineIndicator: React.FC = () => {
	const isOnline = useOnlineStatus()
	if (isOnline) return null

	return (
		<div
			role="status"
			className="fixed bottom-16 left-3 right-3 z-40 mx-auto flex max-w-sm items-center justify-center gap-2 rounded-xl bg-amber-500/95 px-3 py-2 text-xs font-semibold text-[#111315] shadow-lg lg:bottom-4 lg:left-4 lg:right-auto"
		>
			<WifiOff className="h-3.5 w-3.5 shrink-0" />
			<span>Offline mode — local Stockfish still works</span>
		</div>
	)
}
