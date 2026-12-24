export type GameMode = "Standard" | "FEN"
export type EngineType = "Single" | "ASM"
export type SideColor = "White" | "Black"
export type TabId = "board" | "lines" | "engine" | "import"

export interface EvalLine {
	multipv: number
	moves: string[]
	evaluation: string
	cp: number | null
	mate: number | null
}

export interface EvalSnapshot {
	depth: number
	evaluation: string
	bestMove: string
	source: "cloud" | "wasm" | "asm" | null
	lines: EvalLine[]
}

export interface AppSettings {
	gameMode: GameMode
	engineType: EngineType
	color: SideColor
	multiLines: number
	maxDepth: number // 1..30, or -1 for infinite
	useCloudEval: boolean
	overlayHidden: boolean
}

export const DEFAULT_SETTINGS: AppSettings = {
	gameMode: "Standard",
	engineType: "Single",
	color: "White",
	multiLines: 3,
	maxDepth: -1,
	useCloudEval: true,
	overlayHidden: false,
}

export const EMPTY_EVAL: EvalSnapshot = {
	depth: 0,
	evaluation: "0.00",
	bestMove: "—",
	source: null,
	lines: [],
}
