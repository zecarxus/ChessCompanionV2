import React, { useMemo, useState } from "react"
import type { Chess, Square } from "chess.js"
import { ChessPiece, type PieceCode } from "../pieces"
import { evalToBarShare, getArrowOpacity } from "../engineService"
import type { EvalLine, SideColor } from "../types"

interface ChessBoardProps {
	chess: Chess
	orientation: SideColor
	lastMove: { from: string; to: string } | null
	lines: EvalLine[]
	multiLines: number
	overlayHidden: boolean
	evaluation: { cp: number | null; mate: number | null; text: string }
	onMove: (from: Square, to: Square, promotion?: string) => boolean
}

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"]
const RANKS = ["8", "7", "6", "5", "4", "3", "2", "1"]

function squareToPercentCenter(square: string, orientation: SideColor): [number, number] {
	const fileIdx = square.charCodeAt(0) - 97 // 0..7
	const rankNum = parseInt(square[1], 10) // 1..8
	const x = fileIdx * 12.5 + 6.25
	const y = (8 - rankNum) * 12.5 + 6.25
	if (orientation === "White") return [x, y]
	return [100 - x, 100 - y]
}

function shortenSegment(
	tail: [number, number],
	head: [number, number],
	tailOffset: number,
	headOffset: number,
): [[number, number], [number, number]] {
	const angle = Math.atan2(head[1] - tail[1], head[0] - tail[0])
	return [
		[tail[0] + Math.cos(angle) * tailOffset, tail[1] + Math.sin(angle) * tailOffset],
		[head[0] - Math.cos(angle) * headOffset, head[1] - Math.sin(angle) * headOffset],
	]
}

export const ChessBoard: React.FC<ChessBoardProps> = ({
	chess,
	orientation,
	lastMove,
	lines,
	multiLines,
	overlayHidden,
	evaluation,
	onMove,
}) => {
	const [selected, setSelected] = useState<Square | null>(null)
	const [pendingPromo, setPendingPromo] = useState<{ from: Square; to: Square; color: "w" | "b" } | null>(null)

	const boardMatrix = chess.board()
	const turn = chess.turn()
	const inCheck = chess.isCheck()

	const legalTargets = useMemo(() => {
		if (!selected) return new Map<string, boolean>()
		const moves = chess.moves({ square: selected, verbose: true })
		const map = new Map<string, boolean>()
		for (const m of moves) {
			map.set(m.to, Boolean(m.captured))
		}
		return map
	}, [chess, selected])

	const kingInCheckSquare = useMemo(() => {
		if (!inCheck) return null
		for (let r = 0; r < 8; r++) {
			for (let c = 0; c < 8; c++) {
				const sq = boardMatrix[r][c]
				if (sq && sq.type === "k" && sq.color === turn) {
					return sq.square
				}
			}
		}
		return null
	}, [boardMatrix, inCheck, turn])

	const displayRanks = orientation === "White" ? RANKS : [...RANKS].reverse()
	const displayFiles = orientation === "White" ? FILES : [...FILES].reverse()

	const arrows = useMemo(() => {
		if (overlayHidden || lines.length === 0) return []
		const best = lines[0]
		const sideToMove: SideColor = turn === "w" ? "White" : "Black"
		return lines
			.slice(0, multiLines)
			.map((line, index) => {
				const uci = line.moves[0]
				if (!uci || uci.length < 4) return null
				const from = uci.slice(0, 2)
				const to = uci.slice(2, 4)
				const opacity = getArrowOpacity(best, line, sideToMove)
				const [start, end] = shortenSegment(
					squareToPercentCenter(from, orientation),
					squareToPercentCenter(to, orientation),
					2.4,
					4.2,
				)
				return {
					key: `${from}-${to}-${index}`,
					start,
					end,
					opacity,
					isBest: index === 0,
				}
			})
			.filter(Boolean) as Array<{
			key: string
			start: [number, number]
			end: [number, number]
			opacity: number
			isBest: boolean
		}>
	}, [lines, multiLines, orientation, overlayHidden, turn])

	const bestMoveSquares = useMemo(() => {
		if (overlayHidden || lines.length === 0) return null
		const uci = lines[0].moves[0]
		if (!uci || uci.length < 4) return null
		return { from: uci.slice(0, 2), to: uci.slice(2, 4) }
	}, [lines, overlayHidden])

	const handleSquarePress = (square: Square) => {
		const piece = chess.get(square)

		if (selected) {
			if (selected === square) {
				setSelected(null)
				return
			}

			if (legalTargets.has(square)) {
				const movingPiece = chess.get(selected)
				const isPromo =
					movingPiece?.type === "p" &&
					((movingPiece.color === "w" && square[1] === "8") || (movingPiece.color === "b" && square[1] === "1"))

				if (isPromo && movingPiece) {
					setPendingPromo({ from: selected, to: square, color: movingPiece.color })
					setSelected(null)
					return
				}

				const moved = onMove(selected, square)
				if (moved) {
					setSelected(null)
					return
				}
			}

			if (piece && piece.color === turn) {
				setSelected(square)
				return
			}

			setSelected(null)
			return
		}

		if (piece && piece.color === turn) {
			setSelected(square)
		}
	}

	const whiteShare = evalToBarShare(evaluation.cp, evaluation.mate)
	const whitePercent = Math.round(whiteShare * 100)
	const barTopPercent = orientation === "White" ? 100 - whitePercent : whitePercent
	const barBottomPercent = 100 - barTopPercent

	return (
		<div className="flex w-full items-stretch gap-2 select-none">
			{/* Evaluation bar */}
			<div
				className="relative w-3.5 shrink-0 overflow-hidden rounded-md bg-[#262a2f] sm:w-4"
				aria-label={`Evaluation ${evaluation.text}`}
				title={`Evaluation: ${evaluation.text}`}
			>
				{orientation === "White" ? (
					<>
						<div
							className="absolute inset-x-0 top-0 bg-[#1f2328] transition-[height] duration-200"
							style={{ height: `${barTopPercent}%` }}
						/>
						<div
							className="absolute inset-x-0 bottom-0 bg-[#eeeed2] transition-[height] duration-200"
							style={{ height: `${barBottomPercent}%` }}
						/>
					</>
				) : (
					<>
						<div
							className="absolute inset-x-0 top-0 bg-[#eeeed2] transition-[height] duration-200"
							style={{ height: `${barTopPercent}%` }}
						/>
						<div
							className="absolute inset-x-0 bottom-0 bg-[#1f2328] transition-[height] duration-200"
							style={{ height: `${barBottomPercent}%` }}
						/>
					</>
				)}
				<div className="absolute inset-x-0 top-1/2 h-px bg-black/35" />
			</div>

			{/* Square interactive chess board */}
			<div className="relative aspect-square w-full overflow-hidden rounded-lg shadow-xl ring-1 ring-white/10">
				<div className="grid h-full w-full grid-cols-8 grid-rows-8">
					{displayRanks.map((rank, rIdx) =>
						displayFiles.map((file, fIdx) => {
							const square = `${file}${rank}` as Square
							const fileIndex = file.charCodeAt(0) - 97
							const rankIndex = 8 - parseInt(rank, 10)
							const isLight = (fileIndex + rankIndex) % 2 === 0
							const piece = boardMatrix[rankIndex][fileIndex]
							const isSelected = selected === square
							const isLast = lastMove && (lastMove.from === square || lastMove.to === square)
							const isTarget = legalTargets.has(square)
							const isCapture = legalTargets.get(square) === true
							const isKingCheck = kingInCheckSquare === square

							let bgColor = isLight ? "#eeeed2" : "#769656"
							if (isLast) bgColor = isLight ? "#f5f582" : "#baca44"
							if (isSelected) bgColor = isLight ? "#f7f769" : "#c7d449"

							const showRank = fIdx === 0
							const showFile = rIdx === 7
							const labelColor = isLight ? "#769656" : "#eeeed2"

							return (
								<button
									key={square}
									type="button"
									onClick={() => handleSquarePress(square)}
									aria-label={piece ? `${square} ${piece.color === "w" ? "white" : "black"} ${piece.type}` : square}
									className="relative flex items-center justify-center p-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500"
									style={{ backgroundColor: bgColor }}
								>
									{isKingCheck && (
										<span
											className="pointer-events-none absolute inset-0"
											style={{
												background: "radial-gradient(circle, rgba(239,68,68,0.85) 0%, rgba(239,68,68,0.15) 70%, transparent 100%)",
											}}
										/>
									)}

									{showRank && (
										<span
											className="pointer-events-none absolute top-0.5 left-1 text-[10px] font-bold leading-none sm:text-[11px]"
											style={{ color: labelColor }}
										>
											{rank}
										</span>
									)}

									{showFile && (
										<span
											className="pointer-events-none absolute right-1 bottom-0.5 text-[10px] font-bold leading-none sm:text-[11px]"
											style={{ color: labelColor }}
										>
											{file}
										</span>
									)}

									{piece && (
										<ChessPiece
											code={`${piece.color}${piece.type}` as PieceCode}
											className="pointer-events-none relative z-[2] h-[90%] w-[90%] drop-shadow-[0_1px_1px_rgba(0,0,0,0.3)]"
										/>
									)}

									{isTarget && !isCapture && (
										<span className="pointer-events-none absolute z-[3] h-[28%] w-[28%] rounded-full bg-black/22" />
									)}

									{isTarget && isCapture && (
										<span className="pointer-events-none absolute inset-[6%] z-[3] rounded-full border-[5px] border-black/24 sm:border-[6px]" />
									)}

									{bestMoveSquares?.from === square && (
										<span
											aria-hidden="true"
											className="pointer-events-none absolute inset-[2px] z-[4] rounded-[5px] border-[3px] border-[#ef4444] bg-[#ef4444]/24 shadow-[0_0_0_1px_rgba(0,0,0,0.45)] sm:border-[4px]"
										/>
									)}

									{bestMoveSquares?.to === square && (
										<span
											aria-hidden="true"
											className="pointer-events-none absolute inset-[2px] z-[4] rounded-[5px] border-[3px] border-[#10b981] bg-[#10b981]/24 shadow-[0_0_0_1px_rgba(0,0,0,0.45)] sm:border-[4px]"
										/>
									)}
								</button>
							)
						}),
					)}
				</div>

				{/* Multi-PV SVG arrow overlay */}
				{arrows.length > 0 && (
					<svg
						viewBox="0 0 100 100"
						className="pointer-events-none absolute inset-0 z-[6] h-full w-full"
						aria-hidden="true"
					>
						<defs>
							<marker
								id="cc-arrow-best"
								viewBox="0 0 10 10"
								refX="4"
								refY="5"
								markerWidth="4.2"
								markerHeight="3.4"
								orient="auto"
							>
								<path d="M 0 0 L 10 5 L 0 10 z" fill="#10b981" />
							</marker>
							<marker
								id="cc-arrow-alt"
								viewBox="0 0 10 10"
								refX="4"
								refY="5"
								markerWidth="3.8"
								markerHeight="3.1"
								orient="auto"
							>
								<path d="M 0 0 L 10 5 L 0 10 z" fill="#0f172a" />
							</marker>
						</defs>

						{[...arrows].reverse().map((arrow) => (
							<g key={arrow.key} opacity={arrow.opacity}>
								<line
									x1={arrow.start[0]}
									y1={arrow.start[1]}
									x2={arrow.end[0]}
									y2={arrow.end[1]}
									stroke={arrow.isBest ? "rgba(255,255,255,0.45)" : "rgba(255,255,255,0.28)"}
									strokeWidth={arrow.isBest ? 3.2 : 2.6}
									strokeLinecap="round"
								/>
								<line
									x1={arrow.start[0]}
									y1={arrow.start[1]}
									x2={arrow.end[0]}
									y2={arrow.end[1]}
									stroke={arrow.isBest ? "#10b981" : "#0f172a"}
									strokeWidth={arrow.isBest ? 2.2 : 1.7}
									strokeLinecap="round"
									markerEnd={arrow.isBest ? "url(#cc-arrow-best)" : "url(#cc-arrow-alt)"}
								/>
							</g>
						))}
					</svg>
				)}

				{/* Pawn promotion modal */}
				{pendingPromo && (
					<div className="absolute inset-0 z-[20] flex items-center justify-center bg-black/55 backdrop-blur-[2px]">
						<div className="flex flex-col items-center gap-3 rounded-2xl bg-[#1a1d21] p-4 shadow-2xl ring-1 ring-white/10">
							<span className="text-sm font-semibold text-gray-100">Promote pawn</span>
							<div className="flex items-center gap-2">
								{(["q", "r", "b", "n"] as const).map((promo) => (
									<button
										key={promo}
										type="button"
										onClick={() => {
											onMove(pendingPromo.from, pendingPromo.to, promo)
											setPendingPromo(null)
										}}
										aria-label={`Promote to ${promo}`}
										className="flex h-14 w-14 items-center justify-center rounded-xl bg-[#262a30] p-1.5 transition hover:bg-[#32373f] active:scale-95"
									>
										<ChessPiece code={`${pendingPromo.color}${promo}` as PieceCode} />
									</button>
								))}
							</div>
							<button
								type="button"
								onClick={() => setPendingPromo(null)}
								className="min-h-[40px] px-4 text-xs font-medium text-gray-400 hover:text-white"
							>
								Cancel
							</button>
						</div>
					</div>
				)}
			</div>
		</div>
	)
}
