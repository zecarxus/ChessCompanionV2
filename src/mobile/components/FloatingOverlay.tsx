import React, { useRef, useState } from "react"
import { Copy, ExternalLink, Eye, EyeOff, Minus, Play, Plus, Square as StopIcon, X } from "lucide-react"
import type { AppSettings } from "../types"

interface FloatingOverlayProps {
	bestMove: string
	evaluation: string
	depthLabel: string
	isAnalyzing: boolean
	isStopping: boolean
	settings: AppSettings
	onToggleAnalysis: () => void
	onToggleArrows: () => void
	onFlipColor: () => void
	onChangeMultiLines: (delta: number) => void
	onCopyFen: () => void
	onOpenLichess: () => void
	onClose: () => void
}

/**
 * Interactive preview of the draggable floating overlay panel & CC bubble
 * mirroring OverlayService.kt (Android SYSTEM_ALERT_WINDOW + MediaProjection).
 */
export const FloatingOverlay: React.FC<FloatingOverlayProps> = ({
	bestMove,
	evaluation,
	depthLabel,
	isAnalyzing,
	isStopping,
	settings,
	onToggleAnalysis,
	onToggleArrows,
	onFlipColor,
	onChangeMultiLines,
	onCopyFen,
	onOpenLichess,
	onClose,
}) => {
	const [expanded, setExpanded] = useState(true)
	const [pos, setPos] = useState({ x: 16, y: 64 })
	const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null)

	const handlePointerDown = (e: React.PointerEvent<HTMLElement>) => {
		e.currentTarget.setPointerCapture(e.pointerId)
		dragRef.current = {
			startX: e.clientX,
			startY: e.clientY,
			origX: pos.x,
			origY: pos.y,
			moved: false,
		}
	}

	const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
		const drag = dragRef.current
		if (!drag) return
		const dx = e.clientX - drag.startX
		const dy = e.clientY - drag.startY
		if (Math.abs(dx) > 6 || Math.abs(dy) > 6) drag.moved = true
		const maxX = Math.max(8, window.innerWidth - (expanded ? 256 : 56))
		const maxY = Math.max(52, window.innerHeight - (expanded ? 260 : 72))
		setPos({
			x: Math.min(Math.max(8, drag.origX + dx), maxX),
			y: Math.min(Math.max(52, drag.origY + dy), maxY),
		})
	}

	const handlePointerUp = (isBubble: boolean) => {
		const wasMoved = dragRef.current?.moved ?? false
		dragRef.current = null
		if (isBubble && !wasMoved) setExpanded(true)
	}

	if (!expanded) {
		return (
			<button
				type="button"
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={() => handlePointerUp(true)}
				onPointerCancel={() => {
					dragRef.current = null
				}}
				aria-label="Open floating overlay panel"
				style={{ transform: `translate3d(${pos.x}px, ${pos.y}px, 0)` }}
				className={`fixed top-0 left-0 z-50 flex h-12 w-12 touch-none items-center justify-center rounded-full text-xs font-bold shadow-2xl ring-2 ring-black/40 transition-colors ${
					isAnalyzing ? "bg-emerald-500 text-[#0b0d10]" : "bg-[#262a30] text-white"
				}`}
			>
				CC
			</button>
		)
	}

	return (
		<div
			style={{ transform: `translate3d(${pos.x}px, ${pos.y}px, 0)` }}
			className="fixed top-0 left-0 z-50 w-60 overflow-hidden rounded-2xl bg-[#1a1d21]/95 shadow-2xl ring-1 ring-white/15 backdrop-blur-md"
		>
			{/* Draggable title bar */}
			<div
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={() => handlePointerUp(false)}
				onPointerCancel={() => {
					dragRef.current = null
				}}
				className="flex cursor-grab touch-none items-center justify-between bg-[#262a30] px-3 py-2 active:cursor-grabbing"
			>
				<span className="text-xs font-semibold text-white">Overlay · {isAnalyzing ? "Watching" : "Paused"}</span>
				<div className="flex items-center gap-1">
					<button
						type="button"
						onClick={() => setExpanded(false)}
						aria-label="Minimize overlay"
						className="flex h-7 w-7 items-center justify-center rounded-md text-gray-300 hover:bg-white/10 hover:text-white"
					>
						<Minus className="h-3.5 w-3.5" />
					</button>
					<button
						type="button"
						onClick={onClose}
						aria-label="Close overlay"
						className="flex h-7 w-7 items-center justify-center rounded-md text-gray-300 hover:bg-white/10 hover:text-white"
					>
						<X className="h-3.5 w-3.5" />
					</button>
				</div>
			</div>

			<div className="space-y-2.5 p-3">
				<div className="grid grid-cols-3 gap-1 rounded-lg bg-[#111315] py-1.5 text-center font-mono tabular-nums">
					<div>
						<div className="text-[10px] text-gray-500">Best</div>
						<div className="text-xs font-semibold text-white">{bestMove}</div>
					</div>
					<div>
						<div className="text-[10px] text-gray-500">Eval</div>
						<div className="text-xs font-semibold text-emerald-400">{evaluation}</div>
					</div>
					<div>
						<div className="text-[10px] text-gray-500">Depth</div>
						<div className="truncate px-0.5 text-xs font-semibold text-white">{depthLabel}</div>
					</div>
				</div>

				<button
					type="button"
					onClick={onToggleAnalysis}
					disabled={isStopping}
					className={`flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition ${
						isAnalyzing
							? "bg-red-500 text-white hover:bg-red-400"
							: "bg-emerald-500 text-[#0b0d10] hover:bg-emerald-400"
					}`}
				>
					{isStopping ? (
						"Stopping..."
					) : isAnalyzing ? (
						<>
							<StopIcon className="h-3.5 w-3.5 fill-current" />
							Stop engine
						</>
					) : (
						<>
							<Play className="h-3.5 w-3.5 fill-current" />
							Start engine
						</>
					)}
				</button>

				<div className="flex items-center justify-between gap-1.5 text-[11px] text-gray-300">
					<button
						type="button"
						onClick={onFlipColor}
						className="min-h-[34px] flex-1 rounded-lg bg-[#262a30] px-2 font-medium hover:bg-[#32373f]"
					>
						{settings.color}
					</button>
					<button
						type="button"
						onClick={onToggleArrows}
						className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded-lg bg-[#262a30] px-2.5 font-medium hover:bg-[#32373f]"
					>
						{settings.overlayHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
					</button>
					<div className="flex items-center gap-0.5 rounded-lg bg-[#262a30] p-0.5">
						<button
							type="button"
							aria-label="Fewer lines"
							onClick={() => onChangeMultiLines(-1)}
							className="flex h-7 w-7 items-center justify-center rounded hover:bg-white/10"
						>
							<Minus className="h-3 w-3" />
						</button>
						<span className="w-4 text-center font-mono tabular-nums">{settings.multiLines}</span>
						<button
							type="button"
							aria-label="More lines"
							onClick={() => onChangeMultiLines(1)}
							className="flex h-7 w-7 items-center justify-center rounded hover:bg-white/10"
						>
							<Plus className="h-3 w-3" />
						</button>
					</div>
				</div>

				<div className="grid grid-cols-2 gap-1.5">
					<button
						type="button"
						onClick={onCopyFen}
						className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded-lg bg-[#262a30] text-[11px] font-medium text-gray-200 hover:bg-[#32373f]"
					>
						<Copy className="h-3 w-3" />
						FEN
					</button>
					<button
						type="button"
						onClick={onOpenLichess}
						className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded-lg bg-[#262a30] text-[11px] font-medium text-emerald-400 hover:bg-[#32373f]"
					>
						<ExternalLink className="h-3 w-3" />
						Lichess
					</button>
				</div>

				<p className="text-[10px] leading-snug text-gray-400">
					In the Android APK (GitHub Actions), Start Screen Overlay auto-starts the engine over Chess.com whenever a board appears.
				</p>
			</div>
		</div>
	)
}
