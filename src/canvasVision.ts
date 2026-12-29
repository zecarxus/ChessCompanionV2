import { Chess, type Color, type PieceSymbol } from "chess.js"

export interface CanvasGridRect {
	left: number
	top: number
	width: number
	height: number
}

export interface CanvasNormRect {
	rx: number
	ry: number
	rw: number
	rh: number
}

export interface CanvasBoardSample {
	width: number
	height: number
	gridRect: CanvasGridRect
	normRect: CanvasNormRect
	/** Visual 8x8 arrays (row 0 = top of screen, col 0 = left of screen) */
	visOcc: boolean[]
	visWhite: boolean[]
	visHighlight: boolean[]
	/** True when square shows ChessPoint-style red check/danger highlight */
	visCheck: boolean[]
	/** 16x16 foreground mask + signed relative luma descriptors per visual square */
	visDescriptors: (Float32Array | null)[]
	/** Mean visual signature string for quick equality checks */
	visSig: string
}

export interface LearnedTemplates {
	host: string
	/** Keys like 'wP', 'wN', ..., 'bK' -> length 512 Float32Array (256 fg + 256 relLuma) */
	pieces: Record<string, Float32Array>
	samplesPerPiece: Record<string, number>
}

export interface CanvasTrackerResult {
	chess: Chess
	fen: string
	moveCount: number
	perspective: "White" | "Black"
	normRect: CanvasNormRect
	source: "canvas_track" | "canvas_timeline" | "canvas_reconstruct"
	sig: string
}

const DESC_SIZE = 16
const DESC_LEN = DESC_SIZE * DESC_SIZE * 2
const STORAGE_PREFIX = "cc-canvas-tpl-v1:"

const samplePixel = (
	data: Uint8ClampedArray,
	w: number,
	h: number,
	px: number,
	py: number,
): { r: number; g: number; b: number; lu: number; sat: number; maxC: number } => {
	const x = Math.max(0, Math.min(w - 1, px | 0))
	const y = Math.max(0, Math.min(h - 1, py | 0))
	const off = (y * w + x) * 4
	const r = data[off]
	const g = data[off + 1]
	const b = data[off + 2]
	const maxC = r > g ? (r > b ? r : b) : g > b ? g : b
	const minC = r < g ? (r < b ? r : b) : g < b ? g : b
	return {
		r,
		g,
		b,
		lu: 0.299 * r + 0.587 * g + 0.114 * b,
		sat: maxC - minC,
		maxC,
	}
}

const medianNum = (arr: number[]): number => {
	if (arr.length === 0) return 128
	const copy = arr.slice().sort((a, b) => a - b)
	return copy[Math.floor(copy.length / 2)]
}

const seamEnergy = (
	data: Uint8ClampedArray,
	w: number,
	h: number,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
): number => {
	const p1 = samplePixel(data, w, h, x1, y1)
	const p2 = samplePixel(data, w, h, x2, y2)
	const dl = Math.abs(p1.lu - p2.lu)
	const dc = (Math.abs(p1.r - p2.r) + Math.abs(p1.g - p2.g) + Math.abs(p1.b - p2.b)) * 0.45
	return dl > dc ? dl : dc
}

/**
 * Detects whether a <canvas> has a thin outer border/padding around its 8x8 checkerboard,
 * returning the pixel-exact CanvasGridRect of the 8x8 squares inside the canvas.
 */
export const detectCanvasInnerGrid = (data: Uint8ClampedArray, w: number, h: number): CanvasGridRect => {
	const fallback: CanvasGridRect = { left: 0, top: 0, width: w, height: h }
	if (w < 64 || h < 64) return fallback

	const scoreRect = (left: number, top: number, sizeW: number, sizeH: number): number => {
		const cw = sizeW / 8
		const ch = sizeH / 8
		const ox = Math.max(2, Math.round(cw * 0.08))
		const oy = Math.max(2, Math.round(ch * 0.08))
		let total = 0
		for (let k = 1; k <= 7; k++) {
			const sx = left + k * cw
			const sy = top + k * ch
			for (let idx = 0; idx < 8; idx++) {
				const py1 = top + (idx + 0.2) * ch
				const py2 = top + (idx + 0.8) * ch
				const px1 = left + (idx + 0.2) * cw
				const px2 = left + (idx + 0.8) * cw
				total += seamEnergy(data, w, h, sx + ox, py1, sx - ox, py1)
				total += seamEnergy(data, w, h, sx + ox, py2, sx - ox, py2)
				total += seamEnergy(data, w, h, px1, sy + oy, px1, sy - oy)
				total += seamEnergy(data, w, h, px2, sy + oy, px2, sy - oy)
			}
		}
		return total
	}

	const baseScore = scoreRect(0, 0, w, h)
	let bestRect = fallback
	let bestScore = baseScore

	// Test symmetric border trims up to 5% of canvas dimension (step=1 on 128px snapshots catches exact 2px/4px borders)
	const maxPad = Math.max(2, Math.floor(Math.min(w, h) * 0.05))
	const step = w <= 160 ? 1 : Math.max(1, Math.floor(maxPad / 6))
	for (let pad = step; pad <= maxPad; pad += step) {
		const sw = w - pad * 2
		const sh = h - pad * 2
		if (sw < 64 || sh < 64) continue
		const sc = scoreRect(pad, pad, sw, sh)
		if (sc > bestScore * 1.015) {
			bestScore = sc
			bestRect = { left: pad, top: pad, width: sw, height: sh }
		}
	}

	return bestRect
}

/**
 * Verifies a <canvas> actually renders an 8x8 alternating checkerboard grid so non-chess canvases
 * (e.g., clocks, charts, avatars) are never mistaken for a chessboard.
 */
export const isCanvasCheckerboard = (data: Uint8ClampedArray, w: number, h: number): boolean => {
	if (w < 64 || h < 64) return false
	const grid = detectCanvasInnerGrid(data, w, h)
	const cw = grid.width / 8
	const ch = grid.height / 8
	const ox = Math.max(2, Math.round(cw * 0.08))
	const oy = Math.max(2, Math.round(ch * 0.08))
	let vHits = 0
	let vTotal = 0
	let hHits = 0
	let hTotal = 0
	for (let k = 1; k <= 7; k++) {
		const sx = grid.left + k * cw
		const sy = grid.top + k * ch
		for (let i = 0; i < 8; i++) {
			const py = grid.top + (i + 0.22) * ch
			const px = grid.left + (i + 0.22) * cw
			vTotal++
			hTotal++
			if (seamEnergy(data, w, h, sx + ox, py, sx - ox, py) >= 14) vHits++
			if (seamEnergy(data, w, h, px, sy + oy, px, sy - oy) >= 14) hHits++
		}
	}
	return vHits / vTotal >= 0.36 && hHits / hTotal >= 0.36
}

/**
 * Detects blank/unreadable WebGL backbuffers (e.g. before first paint or when preserveDrawingBuffer is false).
 */
export const isPixelBufferBlank = (data: Uint8ClampedArray, w: number, h: number): boolean => {
	if (w < 8 || h < 8 || data.length < w * h * 4) return true
	let minR = 255
	let maxR = 0
	let minG = 255
	let maxG = 0
	let minB = 255
	let maxB = 0
	let maxA = 0
	const stepX = Math.max(1, (w / 14) | 0)
	const stepY = Math.max(1, (h / 14) | 0)
	for (let y = (stepY >> 1); y < h; y += stepY) {
		for (let x = (stepX >> 1); x < w; x += stepX) {
			const off = (y * w + x) * 4
			const r = data[off]
			const g = data[off + 1]
			const b = data[off + 2]
			const a = data[off + 3]
			if (a > maxA) maxA = a
			if (r < minR) minR = r
			if (r > maxR) maxR = r
			if (g < minG) minG = g
			if (g > maxG) maxG = g
			if (b < minB) minB = b
			if (b > maxB) maxB = b
		}
	}
	if (maxA < 10) return true
	return (maxR - minR) + (maxG - minG) + (maxB - minB) < 22
}

const signedSeamDiff = (
	data: Uint8ClampedArray,
	w: number,
	h: number,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
): number => {
	const p1 = samplePixel(data, w, h, x1, y1)
	const p2 = samplePixel(data, w, h, x2, y2)
	const dl = p1.lu - p2.lu
	if (Math.abs(dl) >= 14) return dl
	const dr = p1.r - p2.r
	const dg = p1.g - p2.g
	const db = p1.b - p2.b
	const dom =
		Math.abs(dr) >= Math.abs(dg) && Math.abs(dr) >= Math.abs(db)
			? dr
			: Math.abs(dg) >= Math.abs(db)
				? dg
				: db
	const mag = (Math.abs(dr) + Math.abs(dg) + Math.abs(db)) * 0.45
	return mag >= 14 ? (dom >= 0 ? mag : -mag) : 0
}

/**
 * Locates a square 8x8 chessboard sub-region inside a rectangular full-viewport <canvas>
 * (such as Flutter Web CanvasKit on mobile portrait or desktop landscape screens).
 */
export const detectViewportBoardCrop = (
	data: Uint8ClampedArray,
	pw: number,
	ph: number,
): CanvasNormRect | null => {
	if (pw < 80 || ph < 80 || isPixelBufferBlank(data, pw, ph)) return null
	const minDim = Math.min(pw, ph)

	const scoreCandidate = (left: number, top: number, size: number): { score: number; valid: boolean } => {
		if (size < 64 || left < 0 || top < 0 || left + size > pw || top + size > ph) {
			return { score: -1e9, valid: false }
		}
		const cell = size / 8
		const ox = Math.max(1.2, cell * 0.12)
		const oy = Math.max(1.2, cell * 0.12)

		let vHits = 0
		let hHits = 0
		let vAltRows = 0
		let hAltCols = 0
		let vEnergySum = 0
		let hEnergySum = 0
		for (let i = 0; i < 8; i++) {
			const py = top + (i + (i === 7 ? 0.16 : 0.22)) * cell
			const px = left + (i + (i === 0 ? 0.84 : 0.78)) * cell
			let vPrevSign = 0
			let vAlt = 0
			let hPrevSign = 0
			let hAlt = 0
			for (let k = 1; k <= 7; k++) {
				const sx = left + k * cell
				const sy = top + k * cell
				const vd = signedSeamDiff(data, pw, ph, sx + ox, py, sx - ox, py)
				const ve = Math.abs(vd)
				vEnergySum += ve
				if (ve >= 14) {
					vHits++
					const s = vd > 0 ? 1 : -1
					if (vPrevSign === 0 || s !== vPrevSign) vAlt++
					vPrevSign = s
				}
				const hd = signedSeamDiff(data, pw, ph, px, sy + oy, px, sy - oy)
				const he = Math.abs(hd)
				hEnergySum += he
				if (he >= 14) {
					hHits++
					const s = hd > 0 ? 1 : -1
					if (hPrevSign === 0 || s !== hPrevSign) hAlt++
					hPrevSign = s
				}
			}
			if (vAlt >= 4) vAltRows++
			if (hAlt >= 4) hAltCols++
		}

		// Sample square parity in upper-center / upper-right perimeter so top-left '8'..'1', bottom-right 'a'..'h',
		// and centered piece silhouettes never trigger false parity mismatches on edge ranks/files!
		const lR: number[] = []
		const lG: number[] = []
		const lB: number[] = []
		const dR: number[] = []
		const dG: number[] = []
		const dB: number[] = []
		const sqR = new Float32Array(64)
		const sqG = new Float32Array(64)
		const sqB = new Float32Array(64)
		let interiorFlat = 0
		for (let row = 0; row < 8; row++) {
			const sy = top + (row + 0.08) * cell
			const sy2 = top + (row + 0.22) * cell
			for (let col = 0; col < 8; col++) {
				const p1 = samplePixel(data, pw, ph, left + (col + 0.50) * cell, sy)
				const p2 = samplePixel(data, pw, ph, left + (col + 0.85) * cell, sy2)
				const inDiff = Math.abs(p1.r - p2.r) + Math.abs(p1.g - p2.g) + Math.abs(p1.b - p2.b)
				if (inDiff < 28) interiorFlat++
				const mr = (p1.r + p2.r) * 0.5
				const mg = (p1.g + p2.g) * 0.5
				const mb = (p1.b + p2.b) * 0.5
				const idx = row * 8 + col
				sqR[idx] = mr
				sqG[idx] = mg
				sqB[idx] = mb
				if (((row + col) & 1) === 0) {
					lR.push(mr)
					lG.push(mg)
					lB.push(mb)
				} else {
					dR.push(mr)
					dG.push(mg)
					dB.push(mb)
				}
			}
		}

		const lightRefR = medianNum(lR)
		const lightRefG = medianNum(lG)
		const lightRefB = medianNum(lB)
		const darkRefR = medianNum(dR)
		const darkRefG = medianNum(dG)
		const darkRefB = medianNum(dB)
		const lightDarkSep =
			Math.abs(lightRefR - darkRefR) + Math.abs(lightRefG - darkRefG) + Math.abs(lightRefB - darkRefB)
		if (lightDarkSep < 24) return { score: -1e9, valid: false }

		let parityMatches = 0
		const rowMatches = new Uint8Array(8)
		const colMatches = new Uint8Array(8)
		const rowLight = new Uint8Array(8)
		const rowDark = new Uint8Array(8)
		const colLight = new Uint8Array(8)
		const colDark = new Uint8Array(8)
		const sqTol = Math.max(32, lightDarkSep * 0.55)
		for (let row = 0; row < 8; row++) {
			for (let col = 0; col < 8; col++) {
				const idx = row * 8 + col
				const isEven = ((row + col) & 1) === 0
				const dLight =
					Math.abs(sqR[idx] - lightRefR) + Math.abs(sqG[idx] - lightRefG) + Math.abs(sqB[idx] - lightRefB)
				const dDark =
					Math.abs(sqR[idx] - darkRefR) + Math.abs(sqG[idx] - darkRefG) + Math.abs(sqB[idx] - darkRefB)
				if (isEven ? dLight + 6 < dDark : dDark + 6 < dLight) {
					parityMatches++
					rowMatches[row]++
					colMatches[col]++
					if (isEven && dLight <= sqTol) {
						rowLight[row]++
						colLight[col]++
					} else if (!isEven && dDark <= sqTol) {
						rowDark[row]++
						colDark[col]++
					}
				}
			}
		}

		// Ensure outer borders belong to the checkerboard rather than drifting 1 row/col onto blank canvas bg,
		// while tolerating ChessPoint corner coords ('8'..'1', 'a'..'h') and colored check/last-move highlights.
		const edgeOk = (lightCnt: number, darkCnt: number, totalMatch: number) =>
			(lightCnt >= 1 && darkCnt >= 1 && totalMatch >= 3) || totalMatch >= 4
		const edgesPassed =
			(edgeOk(rowLight[0], rowDark[0], rowMatches[0]) ? 1 : 0) +
			(edgeOk(rowLight[7], rowDark[7], rowMatches[7]) ? 1 : 0) +
			(edgeOk(colLight[0], colDark[0], colMatches[0]) ? 1 : 0) +
			(edgeOk(colLight[7], colDark[7], colMatches[7]) ? 1 : 0)
		const edgesValid = edgesPassed >= 3 && rowMatches[0] >= 2 && rowMatches[7] >= 2 && colMatches[0] >= 2 && colMatches[7] >= 2

		const vFrac = vHits / 56
		const hFrac = hHits / 56
		const pFrac = parityMatches / 64
		const valid = edgesValid && vFrac >= 0.40 && hFrac >= 0.40 && (vAltRows >= 4 || hAltCols >= 4) && pFrac >= 0.56
		const score =
			edgesPassed * 55 +
			(edgesValid ? 160 : 0) +
			(vAltRows + hAltCols) * 12 +
			(vHits + hHits) * 8 +
			parityMatches * 10 +
			interiorFlat * 4 +
			Math.min(180, (vEnergySum + hEnergySum) / 56) +
			Math.min(80, lightDarkSep * 0.25)
		return { score, valid }
	}

	let bestScore = -1e9
	let bestRect: { left: number; top: number; size: number } | null = null
	let bestValid = false

	const sizes =
		pw <= ph
			? [1.0, 0.98, 0.96, 0.94, 0.92, 0.89, 0.85, 0.80, 0.74, 0.66].map((f) => Math.round(minDim * f))
			: [0.96, 0.92, 0.87, 0.82, 0.76, 0.68, 0.60, 0.50].map((f) => Math.round(minDim * f))

	for (const size of sizes) {
		if (size < 68 || size > pw || size > ph) continue
		const stepY = Math.max(2, Math.round(size / 42))
		const leftCandidates: number[] = []
		if (pw <= ph) {
			const c = Math.round((pw - size) / 2)
			leftCandidates.push(c)
			for (const off of [-6, -3, 3, 6]) {
				if (c + off >= 0 && c + off + size <= pw) leftCandidates.push(c + off)
			}
		} else {
			const stepX = Math.max(3, Math.round(size / 36))
			for (let lx = 0; lx <= pw - size; lx += stepX) {
				leftCandidates.push(lx)
			}
			const centeredX = Math.round((pw - size) / 2)
			leftCandidates.push(centeredX)
		}

		for (const lx of leftCandidates) {
			if (lx < 0 || lx + size > pw) continue
			for (let ty = 0; ty <= ph - size; ty += stepY) {
				const res = scoreCandidate(lx, ty, size)
				if (res.score > bestScore && (res.valid || !bestValid)) {
					bestScore = res.score
					bestRect = { left: lx, top: ty, size }
					bestValid = res.valid
				} else if (res.valid && !bestValid) {
					bestScore = res.score
					bestRect = { left: lx, top: ty, size }
					bestValid = true
				}
			}
		}
	}

	if (!bestRect || !bestValid) return null

	// Local 1px coordinate & scale refinement (eliminates any 1-5px drift across rank 8 / file h)
	let { left, top, size } = bestRect
	for (const ds of [-8, -6, -4, -3, -2, -1, 0, 1, 2, 3, 4, 6, 8]) {
		const candS = size + ds
		if (candS < 68 || candS > pw || candS > ph) continue
		for (let dt = -6; dt <= 6; dt++) {
			const candT = top + dt
			if (candT < 0 || candT + candS > ph) continue
			for (let dl = -6; dl <= 6; dl++) {
				const candL = left + dl
				if (candL < 0 || candL + candS > pw) continue
				const res = scoreCandidate(candL, candT, candS)
				if (res.valid && res.score > bestScore) {
					bestScore = res.score
					left = candL
					top = candT
					size = candS
				}
			}
		}
	}

	return {
		rx: left / pw,
		ry: top / ph,
		rw: size / pw,
		rh: size / ph,
	}
}

const BG_EDGE_FRACS: [number, number][] = [
	[0.20, 0.13],
	[0.50, 0.12],
	[0.80, 0.13],
	[0.14, 0.50],
	[0.86, 0.50],
	[0.20, 0.87],
	[0.50, 0.88],
	[0.74, 0.86],
]

const extractDescriptor = (
	data: Uint8ClampedArray,
	w: number,
	h: number,
	sqLeft: number,
	sqTop: number,
	cellW: number,
	cellH: number,
	bgR: number,
	bgG: number,
	bgB: number,
	bgLuma: number,
): Float32Array => {
	const desc = new Float32Array(DESC_LEN)
	const half = DESC_SIZE * DESC_SIZE
	for (let gy = 0; gy < DESC_SIZE; gy++) {
		const py = sqTop + (0.14 + (gy / (DESC_SIZE - 1)) * 0.72) * cellH
		for (let gx = 0; gx < DESC_SIZE; gx++) {
			const px = sqLeft + (0.14 + (gx / (DESC_SIZE - 1)) * 0.72) * cellW
			const s = samplePixel(data, w, h, px, py)
			const manhattan = Math.abs(s.r - bgR) + Math.abs(s.g - bgG) + Math.abs(s.b - bgB)
			const fg = Math.max(0, Math.min(1, (manhattan - 26) / 90))
			const relL = Math.max(-1, Math.min(1, (s.lu - bgLuma) / 140))
			const idx = gy * DESC_SIZE + gx
			desc[idx] = fg
			desc[half + idx] = relL
		}
	}
	return desc
}

/**
 * Reads all 64 visual squares directly from clean <canvas> RGBA pixels.
 * Completely immune to companion SVG arrows, red check borders, cyan legal dots, and coord text.
 */
export const analyzeCanvasPixels = (
	data: Uint8ClampedArray,
	w: number,
	h: number,
	cachedGridRect?: CanvasGridRect | null,
	includeDescriptors = true,
): CanvasBoardSample => {
	const gridRect = cachedGridRect ?? detectCanvasInnerGrid(data, w, h)
	const cellW = gridRect.width / 8
	const cellH = gridRect.height / 8

	const visOcc = new Array<boolean>(64).fill(false)
	const visWhite = new Array<boolean>(64).fill(false)
	const visHighlight = new Array<boolean>(64).fill(false)
	const visCheck = new Array<boolean>(64).fill(false)
	const visDescriptors = new Array<Float32Array | null>(64).fill(null)

	const sqBgR = new Array<number>(64).fill(0)
	const sqBgG = new Array<number>(64).fill(0)
	const sqBgB = new Array<number>(64).fill(0)
	const parityR: [number[], number[]] = [[], []]
	const parityG: [number[], number[]] = [[], []]
	const parityB: [number[], number[]] = [[], []]

	const sigChars: string[] = []

	for (let row = 0; row < 8; row++) {
		const sqTop = gridRect.top + row * cellH
		for (let col = 0; col < 8; col++) {
			const sqLeft = gridRect.left + col * cellW
			const idx = row * 8 + col

			const rs: number[] = []
			const gs: number[] = []
			const bs: number[] = []
			for (const [fx, fy] of BG_EDGE_FRACS) {
				const p = samplePixel(data, w, h, sqLeft + fx * cellW, sqTop + fy * cellH)
				rs.push(p.r)
				gs.push(p.g)
				bs.push(p.b)
			}
			const bgR = medianNum(rs)
			const bgG = medianNum(gs)
			const bgB = medianNum(bs)
			const bgLuma = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB
			sqBgR[idx] = bgR
			sqBgG[idx] = bgG
			sqBgB[idx] = bgB

			const par = (row + col) & 1
			parityR[par].push(bgR)
			parityG[par].push(bgG)
			parityB[par].push(bgB)

			// Check for ChessPoint red check square border or reddish tint
			const edgeCheck = samplePixel(data, w, h, sqLeft + cellW * 0.5, sqTop + cellH * 0.06)
			const isRedBorder = edgeCheck.r >= 150 && edgeCheck.r - edgeCheck.g >= 55 && edgeCheck.r - edgeCheck.b >= 55
			const isRedBg = bgR >= 165 && bgR - bgG >= 45 && bgR - bgB >= 45
			visCheck[idx] = isRedBorder || isRedBg

			// 9x9 inner grid sampling
			const gridN = 9
			const gridLuma = new Float32Array(gridN * gridN)
			const gridR = new Uint8Array(gridN * gridN)
			const gridG = new Uint8Array(gridN * gridN)
			const gridB = new Uint8Array(gridN * gridN)
			const coreLumas: number[] = []
			const pieceLumas: number[] = []
			let diffCount = 0
			let darkCount = 0
			let whiteCoreCount = 0
			let cyanDotCount = 0
			let centerSolidDark = 0
			let centerBrightWhite = 0
			let centerBrightAboveBg = 0

			for (let gy = 0; gy < gridN; gy++) {
				const py = sqTop + (0.21 + gy * (0.58 / (gridN - 1))) * cellH
				const inCenterY = gy >= 2 && gy <= 6
				for (let gx = 0; gx < gridN; gx++) {
					const px = sqLeft + (0.21 + gx * (0.58 / (gridN - 1))) * cellW
					const s = samplePixel(data, w, h, px, py)
					const gIdx = gy * gridN + gx
					gridLuma[gIdx] = s.lu
					gridR[gIdx] = s.r
					gridG[gIdx] = s.g
					gridB[gIdx] = s.b

					const manhattan = Math.abs(s.r - bgR) + Math.abs(s.g - bgG) + Math.abs(s.b - bgB)
					const isDarkPx = (s.lu < bgLuma - 34 && (s.lu < 122 || s.sat < 42)) || (bgLuma < 90 && s.lu < 45)
					const isCyanTint = s.g >= 155 && s.b >= 155 && s.r <= s.g - 35 && s.r <= s.b - 35 && s.sat >= 42
					const isBrightCore = s.lu >= 166 && !isCyanTint && (s.sat <= 92 || s.maxC >= 200)

					if (inCenterY && gx >= 2 && gx <= 6) {
						coreLumas.push(s.lu)
						if (s.lu < 108 || (isDarkPx && s.lu < 125)) centerSolidDark++
						if (isBrightCore) {
							centerBrightWhite++
							if (s.lu > bgLuma + 16) centerBrightAboveBg++
						}
					}

					if (manhattan > 38) {
						diffCount++
						pieceLumas.push(s.lu)
						if (isDarkPx) darkCount++
						if (isCyanTint) cyanDotCount++
						if (isBrightCore && !isDarkPx) whiteCoreCount++
					}
				}
			}

			let edgeHits = 0
			let edgePairs = 0
			for (let gy = 0; gy < gridN; gy++) {
				for (let gx = 0; gx < gridN; gx++) {
					const i9 = gy * gridN + gx
					if (gx + 1 < gridN) {
						edgePairs++
						const dl = Math.abs(gridLuma[i9] - gridLuma[i9 + 1])
						const dc =
							Math.abs(gridR[i9] - gridR[i9 + 1]) +
							Math.abs(gridG[i9] - gridG[i9 + 1]) +
							Math.abs(gridB[i9] - gridB[i9 + 1])
						if (dl >= 26 || dc >= 75) edgeHits++
					}
					if (gy + 1 < gridN) {
						edgePairs++
						const dl = Math.abs(gridLuma[i9] - gridLuma[i9 + gridN])
						const dc =
							Math.abs(gridR[i9] - gridR[i9 + gridN]) +
							Math.abs(gridG[i9] - gridG[i9 + gridN]) +
							Math.abs(gridB[i9] - gridB[i9 + gridN])
						if (dl >= 26 || dc >= 75) edgeHits++
					}
				}
			}

			const pieceRatio = diffCount / 81
			const darkRatio = darkCount / 81
			const whiteRatio = whiteCoreCount / 81
			const edgeRatio = edgePairs > 0 ? edgeHits / edgePairs : 0
			const isCyanMoveDotOnly = cyanDotCount >= 3 && darkCount <= 1 && whiteCoreCount <= 2 && pieceRatio < 0.24

			const occupied =
				!isCyanMoveDotOnly &&
				(edgeRatio >= 0.14 ||
					(edgeRatio >= 0.10 && pieceRatio >= 0.30) ||
					(pieceRatio >= 0.40 && (darkRatio >= 0.20 || whiteRatio >= 0.20))) &&
				(darkRatio >= 0.10 || whiteRatio >= 0.08 || pieceRatio >= 0.22)

			visOcc[idx] = occupied
			if (occupied) {
				pieceLumas.sort((a, b) => a - b)
				coreLumas.sort((a, b) => a - b)
				const pMedian = pieceLumas.length > 0 ? pieceLumas[Math.floor(pieceLumas.length / 2)] : 128
				const coreMedian = coreLumas.length > 0 ? coreLumas[Math.floor(coreLumas.length / 2)] : 128
				const coreP80 = coreLumas.length > 0 ? coreLumas[Math.floor(((coreLumas.length - 1) * 4) / 5)] : 128

				const isWhite =
					bgLuma >= 175
						? coreMedian >= 155 ||
						  (centerBrightWhite >= 8 && centerSolidDark <= 8 && centerBrightWhite > centerSolidDark) ||
						  (coreP80 >= 188 && centerSolidDark <= 7)
						: coreMedian >= 140 ||
						  pMedian >= 132 ||
						  (centerBrightAboveBg >= 4 && centerSolidDark <= 9 && centerBrightWhite >= centerSolidDark) ||
						  (coreP80 >= 180 && centerSolidDark <= 8 && centerBrightAboveBg >= Math.max(4, centerSolidDark)) ||
						  (whiteRatio >= 0.12 && whiteRatio >= darkRatio * 0.9 && centerBrightAboveBg >= centerSolidDark && darkRatio < 0.35)

				visWhite[idx] = isWhite
				if (includeDescriptors) {
					visDescriptors[idx] = extractDescriptor(data, w, h, sqLeft, sqTop, cellW, cellH, bgR, bgG, bgB, bgLuma)
				}
				sigChars.push(isWhite ? "W" : "B")
			} else {
				visWhite[idx] = false
				sigChars.push(".")
			}
		}
	}

	// Detect highlighted last-move / selected squares by comparing against median parity background RGB
	const baseLight = [medianNum(parityR[0]), medianNum(parityG[0]), medianNum(parityB[0])]
	const baseDark = [medianNum(parityR[1]), medianNum(parityG[1]), medianNum(parityB[1])]
	for (let row = 0; row < 8; row++) {
		for (let col = 0; col < 8; col++) {
			const idx = row * 8 + col
			const par = (row + col) & 1
			const ref = par === 0 ? baseLight : baseDark
			const diff =
				Math.abs(sqBgR[idx] - ref[0]) +
				Math.abs(sqBgG[idx] - ref[1]) +
				Math.abs(sqBgB[idx] - ref[2])
			if (diff >= 28 && !visCheck[idx]) {
				visHighlight[idx] = true
			}
		}
	}

	return {
		width: w,
		height: h,
		gridRect,
		normRect: {
			rx: gridRect.left / w,
			ry: gridRect.top / h,
			rw: gridRect.width / w,
			rh: gridRect.height / h,
		},
		visOcc,
		visWhite,
		visHighlight,
		visCheck,
		visDescriptors,
		visSig: sigChars.join(""),
	}
}

export const detectBottomPerspectiveFromSample = (sample: CanvasBoardSample): "White" | "Black" | null => {
	let topOcc = 0
	let topWhite = 0
	let botOcc = 0
	let botWhite = 0
	for (let row = 0; row <= 1; row++) {
		for (let col = 0; col < 8; col++) {
			const i = row * 8 + col
			if (sample.visOcc[i]) {
				topOcc++
				if (sample.visWhite[i]) topWhite++
			}
		}
	}
	for (let row = 6; row <= 7; row++) {
		for (let col = 0; col < 8; col++) {
			const i = row * 8 + col
			if (sample.visOcc[i]) {
				botOcc++
				if (sample.visWhite[i]) botWhite++
			}
		}
	}
	if (topOcc >= 6 && botOcc >= 6) {
		const topFrac = topWhite / topOcc
		const botFrac = botWhite / botOcc
		if (botFrac >= 0.65 && topFrac <= 0.35) return "White"
		if (botFrac <= 0.35 && topFrac >= 0.65) return "Black"
	}

	// Endgame/midgame fallback: weighted vertical center of mass of White vs Black pieces
	let wRowSum = 0
	let wCnt = 0
	let bRowSum = 0
	let bCnt = 0
	for (let row = 0; row < 8; row++) {
		for (let col = 0; col < 8; col++) {
			const i = row * 8 + col
			if (!sample.visOcc[i]) continue
			if (sample.visWhite[i]) {
				wRowSum += row
				wCnt++
			} else {
				bRowSum += row
				bCnt++
			}
		}
	}
	if (wCnt >= 2 && bCnt >= 2) {
		const diff = wRowSum / wCnt - bRowSum / bCnt
		if (diff >= 1.1) return "White"
		if (diff <= -1.1) return "Black"
	}
	return null
}

/**
 * Scores a canvas sample against an arbitrary Chess board orientation ("White" or "Black" bottom).
 */
export const scoreBoardMatch = (
	sample: CanvasBoardSample,
	chess: Chess,
	perspective: "White" | "Black",
): { occMismatch: number; colorMismatch: number } => {
	const board = chess.board()
	const whiteBottom = perspective === "White"
	let occMismatch = 0
	let colorMismatch = 0
	for (let visRow = 0; visRow < 8; visRow++) {
		for (let visCol = 0; visCol < 8; visCol++) {
			const visIdx = visRow * 8 + visCol
			const fenRow = whiteBottom ? visRow : 7 - visRow
			const fenCol = whiteBottom ? visCol : 7 - visCol
			const sq = board[fenRow][fenCol]
			const expOcc = sq !== null
			if (sample.visOcc[visIdx] !== expOcc) {
				occMismatch++
			} else if (expOcc && sample.visWhite[visIdx] !== (sq.color === "w")) {
				colorMismatch++
			}
		}
	}
	return { occMismatch, colorMismatch }
}

const isStartingLayout = (sample: CanvasBoardSample): "White" | "Black" | null => {
	for (let row = 2; row <= 5; row++) {
		for (let col = 0; col < 8; col++) {
			if (sample.visOcc[row * 8 + col]) return null
		}
	}
	let topOcc = 0
	let topWhite = 0
	let botOcc = 0
	let botWhite = 0
	for (let row = 0; row <= 1; row++) {
		for (let col = 0; col < 8; col++) {
			const i = row * 8 + col
			if (sample.visOcc[i]) {
				topOcc++
				if (sample.visWhite[i]) topWhite++
			}
		}
	}
	for (let row = 6; row <= 7; row++) {
		for (let col = 0; col < 8; col++) {
			const i = row * 8 + col
			if (sample.visOcc[i]) {
				botOcc++
				if (sample.visWhite[i]) botWhite++
			}
		}
	}
	if (topOcc < 14 || botOcc < 14) return null
	if (botWhite >= botOcc - 1 && topWhite <= 1) return "White"
	if (topWhite >= topOcc - 1 && botWhite <= 1) return "Black"
	return null
}

const fenCoordToVisual = (fenRow: number, fenCol: number, perspective: "White" | "Black"): number =>
	perspective === "White" ? fenRow * 8 + fenCol : (7 - fenRow) * 8 + (7 - fenCol)

const START_TEMPLATE_KEYS: [number, number, string][] = [
	[0, 0, "bR"],
	[0, 1, "bN"],
	[0, 2, "bB"],
	[0, 3, "bQ"],
	[0, 4, "bK"],
	[0, 5, "bB"],
	[0, 6, "bN"],
	[0, 7, "bR"],
	[1, 0, "bP"],
	[1, 1, "bP"],
	[1, 2, "bP"],
	[1, 3, "bP"],
	[1, 4, "bP"],
	[1, 5, "bP"],
	[1, 6, "bP"],
	[1, 7, "bP"],
	[6, 0, "wP"],
	[6, 1, "wP"],
	[6, 2, "wP"],
	[6, 3, "wP"],
	[6, 4, "wP"],
	[6, 5, "wP"],
	[6, 6, "wP"],
	[6, 7, "wP"],
	[7, 0, "wR"],
	[7, 1, "wN"],
	[7, 2, "wB"],
	[7, 3, "wQ"],
	[7, 4, "wK"],
	[7, 5, "wB"],
	[7, 6, "wN"],
	[7, 7, "wR"],
]

const serializeTemplates = (tpl: LearnedTemplates): string => {
	const rawPieces: Record<string, number[]> = {}
	for (const [k, vec] of Object.entries(tpl.pieces)) {
		rawPieces[k] = Array.from(vec, (v) => Math.round(v * 1000) / 1000)
	}
	return JSON.stringify({ host: tpl.host, samplesPerPiece: tpl.samplesPerPiece, pieces: rawPieces })
}

const deserializeTemplates = (jsonStr: string | null): LearnedTemplates | null => {
	if (!jsonStr) return null
	try {
		const parsed = JSON.parse(jsonStr) as {
			host?: string
			samplesPerPiece?: Record<string, number>
			pieces?: Record<string, number[]>
		}
		if (!parsed?.pieces || !parsed.samplesPerPiece) return null
		const pieces: Record<string, Float32Array> = {}
		for (const [k, arr] of Object.entries(parsed.pieces)) {
			if (Array.isArray(arr) && arr.length === DESC_LEN) {
				pieces[k] = new Float32Array(arr)
			}
		}
		if (Object.keys(pieces).length === 0) return null
		return { host: parsed.host ?? "", samplesPerPiece: parsed.samplesPerPiece, pieces }
	} catch {
		return null
	}
}

const descriptorDistance = (a: Float32Array, b: Float32Array): number => {
	const half = DESC_SIZE * DESC_SIZE
	let sumFg = 0
	let sumLuma = 0
	for (let i = 0; i < half; i++) {
		const df = a[i] - b[i]
		const dl = a[half + i] - b[half + i]
		sumFg += df * df
		sumLuma += dl * dl
	}
	return sumFg * 1.4 + sumLuma * 0.6
}

/**
 * Fallback structural shape classifier when no piece template has been learned yet for a square.
 */
const heuristicPieceType = (desc: Float32Array, fenRow: number): PieceSymbol => {
	let mass = 0
	let topWidth = 0
	let midWidth = 0
	let botWidth = 0
	let leftMass = 0
	let rightMass = 0
	let topCenter = 0
	let crownPeaks = 0
	for (let y = 0; y < DESC_SIZE; y++) {
		let rowFg = 0
		for (let x = 0; x < DESC_SIZE; x++) {
			const fg = desc[y * DESC_SIZE + x]
			if (fg > 0.35) {
				mass++
				rowFg++
				if (x < DESC_SIZE / 2) leftMass++
				else rightMass++
				if (y <= 2 && x >= 6 && x <= 9) topCenter++
			}
		}
		if (y <= 3) topWidth += rowFg
		else if (y >= 5 && y <= 10) midWidth += rowFg
		else if (y >= 11) botWidth += rowFg
		if (y === 1 || y === 2) {
			for (let x = 1; x < DESC_SIZE - 1; x++) {
				const cur = desc[y * DESC_SIZE + x]
				if (cur > 0.45 && cur >= desc[y * DESC_SIZE + x - 1] && cur >= desc[y * DESC_SIZE + x + 1]) {
					crownPeaks++
				}
			}
		}
	}
	const symDiff = Math.abs(leftMass - rightMass) / Math.max(1, mass)
	if (mass < 78 && topWidth <= 10 && fenRow >= 1 && fenRow <= 6) return "p"
	if (symDiff >= 0.17) return "n"
	if (topWidth >= 24 && crownPeaks >= 3) return "q"
	if (topWidth >= 20 && midWidth >= 42) return "r"
	if (topCenter >= 5 && topWidth >= 14) return "k"
	if (topWidth <= 15 && botWidth >= 20) return "b"
	return fenRow >= 1 && fenRow <= 6 ? "p" : "q"
}

export class CanvasBoardTracker {
	private host: string
	private chess: Chess
	private fenHistory: string[] = []
	private moveCount = 0
	private perspective: "White" | "Black" = "White"
	private templates: LearnedTemplates | null = null
	private cachedGridRect: CanvasGridRect | null = null
	private cachedDimKey = ""
	private pendingVisSig = ""
	private pendingStableFrames = 0
	private lastCommittedVisSig = ""
	private prevSample: CanvasBoardSample | null = null
	private offCanvas: HTMLCanvasElement | null = null
	private offCtx: CanvasRenderingContext2D | null = null
	private probeCanvas: HTMLCanvasElement | null = null
	private probeCtx: CanvasRenderingContext2D | null = null
	private cachedCropNorm: CanvasNormRect | null = null
	private cachedCropDimKey = ""
	private lastCropProbeMs = 0
	private lastNormRect: CanvasNormRect = { rx: 0, ry: 0, rw: 1, rh: 1 }
	private lastTimelineSig = ""
	private lastReconstructSig = ""
	private lastTemplateSaveMs = 0
	private templatesDirty = false
	private lastResult: CanvasTrackerResult | null = null
	private lastRawHash = 0
	private hasRawHash = false
	private lastSnapshotBlank = false
	private mismatchStreak = 0

	constructor(host = "default") {
		this.host = host
		this.chess = new Chess()
		this.fenHistory = [this.chess.fen()]
		try {
			if (typeof localStorage !== "undefined") {
				this.templates = deserializeTemplates(localStorage.getItem(STORAGE_PREFIX + host))
			}
		} catch {
			this.templates = null
		}
	}

	private pushHistoryFen(fen: string) {
		if (this.fenHistory[this.fenHistory.length - 1] !== fen) {
			this.fenHistory.push(fen)
			if (this.fenHistory.length > 10) this.fenHistory.shift()
		}
	}

	public setPerspectiveHint(color: "White" | "Black") {
		if (this.perspective !== color) {
			this.perspective = color
			this.lastCommittedVisSig = ""
			this.pendingVisSig = ""
			this.pendingStableFrames = 0
			this.hasRawHash = false
		}
	}

	public resetGridCache() {
		this.cachedGridRect = null
		this.cachedDimKey = ""
		this.cachedCropNorm = null
		this.cachedCropDimKey = ""
		this.lastCropProbeMs = 0
		this.hasRawHash = false
	}

	public resetSession() {
		this.chess = new Chess()
		this.fenHistory = [this.chess.fen()]
		this.moveCount = 0
		this.perspective = "White"
		this.pendingVisSig = ""
		this.pendingStableFrames = 0
		this.lastCommittedVisSig = ""
		this.prevSample = null
		this.lastTimelineSig = ""
		this.lastReconstructSig = ""
		this.lastResult = null
		this.resetGridCache()
	}

	public getLastNormRect(): CanvasNormRect {
		return this.lastNormRect
	}

	public getCropNormRect(): CanvasNormRect {
		return this.cachedCropNorm ?? { rx: 0, ry: 0, rw: 1, rh: 1 }
	}

	public wasLastSnapshotBlank(): boolean {
		return this.lastSnapshotBlank
	}

	public snapshotCanvas(
		canvas: HTMLCanvasElement,
		layers?: HTMLCanvasElement[] | null,
	): { data: Uint8ClampedArray; w: number; h: number } | null {
		const stack = layers && layers.length > 0 ? layers : [canvas]
		const primary = stack.find((c) => c.width >= 64 && c.height >= 64)
		if (!primary) return null
		try {
			const sz = 192
			const cw = primary.width
			const ch = primary.height
			const doc = primary.ownerDocument ?? document
			const isRectangular = Math.abs(cw - ch) > Math.max(cw, ch) * 0.14
			const cropDimKey = `${cw}x${ch}`

			if (!isRectangular) {
				this.cachedCropNorm = { rx: 0, ry: 0, rw: 1, rh: 1 }
				this.cachedCropDimKey = cropDimKey
			} else {
				const now = Date.now()
				if (this.cachedCropDimKey !== cropDimKey || (!this.cachedCropNorm && now - this.lastCropProbeMs >= 320)) {
					this.lastCropProbeMs = now
					const minDim = Math.min(cw, ch)
					const scale = Math.min(1, 240 / minDim)
					const pw = Math.max(64, Math.round(cw * scale))
					const ph = Math.max(64, Math.round(ch * scale))
					if (!this.probeCanvas) {
						this.probeCanvas = doc.createElement("canvas")
					}
					if (this.probeCanvas.width !== pw || this.probeCanvas.height !== ph || !this.probeCtx) {
						this.probeCanvas.width = pw
						this.probeCanvas.height = ph
						this.probeCtx = this.probeCanvas.getContext("2d", { willReadFrequently: true })
					}
					if (this.probeCtx) {
						this.probeCtx.clearRect(0, 0, pw, ph)
						for (const layer of stack) {
							if (layer.width >= 32 && layer.height >= 32) {
								this.probeCtx.drawImage(layer, 0, 0, pw, ph)
							}
						}
						const pImg = this.probeCtx.getImageData(0, 0, pw, ph)
						if (isPixelBufferBlank(pImg.data, pw, ph)) {
							this.lastSnapshotBlank = true
							this.cachedCropNorm = null
							return null
						}
						this.lastSnapshotBlank = false
						const foundCrop = detectViewportBoardCrop(pImg.data, pw, ph)
						this.cachedCropNorm = foundCrop
						this.cachedCropDimKey = cropDimKey
						this.cachedGridRect = null
						this.cachedDimKey = ""
						this.hasRawHash = false
					}
				}
				if (!this.cachedCropNorm) return null
			}

			const crop = this.cachedCropNorm ?? { rx: 0, ry: 0, rw: 1, rh: 1 }
			// Normalize the cropped board into a 192x192 (24x24px/sq) offscreen 2D buffer for crisp silhouettes.
			if (!this.offCanvas) {
				this.offCanvas = doc.createElement("canvas")
				this.offCanvas.width = sz
				this.offCanvas.height = sz
				this.offCtx = this.offCanvas.getContext("2d", { willReadFrequently: true })
			}
			if (this.offCtx) {
				this.offCtx.clearRect(0, 0, sz, sz)
				for (const layer of stack) {
					if (layer.width >= 32 && layer.height >= 32) {
						if (isRectangular) {
							const sx = crop.rx * layer.width
							const sy = crop.ry * layer.height
							const sw = Math.max(16, crop.rw * layer.width)
							const sh = Math.max(16, crop.rh * layer.height)
							this.offCtx.drawImage(layer, sx, sy, sw, sh, 0, 0, sz, sz)
						} else {
							this.offCtx.drawImage(layer, 0, 0, sz, sz)
						}
					}
				}
				const img = this.offCtx.getImageData(0, 0, sz, sz)
				if (isPixelBufferBlank(img.data, sz, sz)) {
					this.lastSnapshotBlank = true
					return null
				}
				this.lastSnapshotBlank = false
				if (isRectangular && !isCanvasCheckerboard(img.data, sz, sz)) {
					// Layout navigated (e.g. Game -> Lobby or rotated): invalidate stale crop and re-probe on next check!
					this.cachedCropNorm = null
					this.cachedCropDimKey = ""
					this.cachedGridRect = null
					this.hasRawHash = false
					return null
				}
				return { data: img.data, w: sz, h: sz }
			}
		} catch {
			// Fall back to direct 2D context read below
		}
		try {
			const ctx = primary.getContext("2d", { willReadFrequently: true }) ?? primary.getContext("2d")
			if (!ctx) return null
			const img = ctx.getImageData(0, 0, primary.width, primary.height)
			const blank = isPixelBufferBlank(img.data, primary.width, primary.height)
			this.lastSnapshotBlank = blank
			return blank ? null : { data: img.data, w: primary.width, h: primary.height }
		} catch {
			this.lastSnapshotBlank = true
			return null
		}
	}

	/**
	 * Teaches the tracker the site's exact piece silhouettes from any visible position matching `chess`
	 * (especially Move 0, where every piece type K/Q/R/B/N/P is present).
	 */
	public learnTemplatesFromPosition(sample: CanvasBoardSample, chess: Chess, perspective: "White" | "Black") {
		if (!this.templates) {
			this.templates = { host: this.host, pieces: {}, samplesPerPiece: {} }
		}
		const board = chess.board()
		let updated = false
		for (let fenRow = 0; fenRow < 8; fenRow++) {
			for (let fenCol = 0; fenCol < 8; fenCol++) {
				const sq = board[fenRow][fenCol]
				if (!sq) continue
				const visIdx = fenCoordToVisual(fenRow, fenCol, perspective)
				const desc = sample.visDescriptors[visIdx]
				if (!desc) continue
				const key = `${sq.color}${sq.type.toUpperCase()}`
				const prev = this.templates.pieces[key]
				const count = this.templates.samplesPerPiece[key] ?? 0
				if (!prev || count === 0) {
					this.templates.pieces[key] = new Float32Array(desc)
					this.templates.samplesPerPiece[key] = 1
					updated = true
				} else if (count < 10) {
					const weight = 1 / (count + 1)
					const inv = 1 - weight
					for (let i = 0; i < DESC_LEN; i++) {
						prev[i] = prev[i] * inv + desc[i] * weight
					}
					this.templates.samplesPerPiece[key] = count + 1
					updated = true
				}
			}
		}
		if (updated) {
			this.templatesDirty = true
			const now = Date.now()
			if (now - this.lastTemplateSaveMs >= 2500) {
				this.flushTemplates()
			}
		}
	}

	private flushTemplates() {
		if (!this.templatesDirty || !this.templates) return
		this.templatesDirty = false
		this.lastTemplateSaveMs = Date.now()
		try {
			if (typeof localStorage !== "undefined") {
				localStorage.setItem(STORAGE_PREFIX + this.host, serializeTemplates(this.templates))
			}
		} catch {
			// Ignore private-mode storage limits
		}
	}

	private learnStartTemplates(sample: CanvasBoardSample, perspective: "White" | "Black") {
		if (!this.templates) {
			this.templates = { host: this.host, pieces: {}, samplesPerPiece: {} }
		}
		const accum: Record<string, { vec: Float32Array; n: number }> = {}
		for (const [fenRow, fenCol, key] of START_TEMPLATE_KEYS) {
			const visIdx = fenCoordToVisual(fenRow, fenCol, perspective)
			const desc = sample.visDescriptors[visIdx]
			if (!desc) continue
			let slot = accum[key]
			if (!slot) {
				slot = { vec: new Float32Array(DESC_LEN), n: 0 }
				accum[key] = slot
			}
			for (let i = 0; i < DESC_LEN; i++) slot.vec[i] += desc[i]
			slot.n++
		}
		for (const [key, { vec, n }] of Object.entries(accum)) {
			if (n <= 0) continue
			for (let i = 0; i < DESC_LEN; i++) vec[i] /= n
			this.templates.pieces[key] = vec
			this.templates.samplesPerPiece[key] = n
		}
		this.templatesDirty = true
		this.flushTemplates()
	}

	private findMatchingPlySequence(
		baseFen: string,
		sample: CanvasBoardSample,
		perspective: "White" | "Black",
		maxDepth: number,
	): { fen: string; plies: number } | null {
		const startChess = new Chess()
		try {
			startChess.load(baseFen)
		} catch {
			return null
		}
		const m0 = scoreBoardMatch(sample, startChess, perspective)
		if (m0.occMismatch === 0 && m0.colorMismatch === 0) {
			return { fen: startChess.fen(), plies: 0 }
		}

		const whiteBottom = perspective === "White"
		const collectMismatchSquares = (ch: Chess): Set<string> => {
			const s = new Set<string>()
			const b = ch.board()
			for (let vr = 0; vr < 8; vr++) {
				for (let vc = 0; vc < 8; vc++) {
					const vi = vr * 8 + vc
					const fr = whiteBottom ? vr : 7 - vr
					const fc = whiteBottom ? vc : 7 - vc
					const p = b[fr][fc]
					const expOcc = p !== null
					if (sample.visOcc[vi] !== expOcc || (expOcc && sample.visWhite[vi] !== (p.color === "w"))) {
						s.add(`${String.fromCharCode(97 + fc)}${8 - fr}`)
					}
				}
			}
			return s
		}

		const targetMismatches = collectMismatchSquares(startChess)
		const safeMaxDepth = Math.min(maxDepth, 3)
		const deadlineMs = Date.now() + 65
		let visitedNodes = 0
		const MAX_NODES = 650

		const rankMoves = <T extends { from: string; to: string }>(moves: T[]): T[] => {
			const both: T[] = []
			const one: T[] = []
			for (const m of moves) {
				const f = targetMismatches.has(m.from)
				const t = targetMismatches.has(m.to)
				if (f && t) both.push(m)
				else if (f || t) one.push(m)
			}
			return both.concat(one)
		}

		// Bounded DFS up to 2 plies prioritized by (both from&to changed) -> (one changed)
		const dfs = (ch: Chess, depthLeft: number): string | null => {
			if (visitedNodes >= MAX_NODES || Date.now() >= deadlineMs) return null
			const moves = ch.moves({ verbose: true })
			const ranked = rankMoves(moves)
			const list = (ranked.length > 0 ? ranked : moves).slice(0, depthLeft === 1 ? 24 : 16)

			for (const mv of list) {
				if (visitedNodes >= MAX_NODES || Date.now() >= deadlineMs) return null
				if (mv.promotion && mv.promotion !== "q") continue
				const applied = ch.move(mv)
				if (!applied) continue
				visitedNodes++
				if (depthLeft === 1) {
					const sc = scoreBoardMatch(sample, ch, perspective)
					if (sc.occMismatch === 0 && sc.colorMismatch === 0) {
						return ch.fen()
					}
				} else {
					const found = dfs(ch, depthLeft - 1)
					if (found) return found
				}
				ch.undo()
			}
			return null
		}

		for (let d = 1; d <= safeMaxDepth; d++) {
			if (visitedNodes >= MAX_NODES || Date.now() >= deadlineMs) break
			const clone = new Chess()
			clone.load(baseFen)
			const foundFen = dfs(clone, d)
			if (foundFen) return { fen: foundFen, plies: d }
		}

		// Allow 1 noisy color square fallback only on 1-ply exact occupancy matches
		if (Date.now() < deadlineMs) {
			const clone = new Chess()
			clone.load(baseFen)
			const moves = clone.moves({ verbose: true })
			for (const mv of moves) {
				if (mv.promotion && mv.promotion !== "q") continue
				clone.move(mv)
				const sc = scoreBoardMatch(sample, clone, perspective)
				if (sc.occMismatch === 0 && sc.colorMismatch <= 1) {
					return { fen: clone.fen(), plies: 1 }
				}
				clone.undo()
			}
		}

		return null
	}

	private inferTurnFromSample(
		sample: CanvasBoardSample,
		perspective: "White" | "Black",
		timelineTurn: Color | null,
		boardMatrix: ({ type: PieceSymbol; color: Color } | null)[][],
	): Color {
		// 1. Compare pixel changes from previous stable canvas frame
		if (this.prevSample && this.prevSample.visSig !== sample.visSig) {
			let wMoved = 0
			let bMoved = 0
			for (let i = 0; i < 64; i++) {
				if (this.prevSample.visOcc[i] !== sample.visOcc[i] || this.prevSample.visWhite[i] !== sample.visWhite[i]) {
					if (!this.prevSample.visOcc[i] && sample.visOcc[i]) {
						if (sample.visWhite[i]) wMoved++
						else bMoved++
					} else if (this.prevSample.visOcc[i] && sample.visOcc[i] && this.prevSample.visWhite[i] !== sample.visWhite[i]) {
						if (sample.visWhite[i]) wMoved++
						else bMoved++
					}
				}
			}
			if (wMoved > 0 && bMoved === 0) return "b"
			if (bMoved > 0 && wMoved === 0) return "w"
		}

		// 2. Highlighted square containing a piece (ChessPoint highlights last-move destination!)
		const hlColors = new Set<Color>()
		for (let vr = 0; vr < 8; vr++) {
			for (let vc = 0; vc < 8; vc++) {
				const vi = vr * 8 + vc
				if (sample.visHighlight[vi] && sample.visOcc[vi]) {
					hlColors.add(sample.visWhite[vi] ? "w" : "b")
				}
			}
		}
		if (hlColors.size === 1) {
			return hlColors.has("w") ? "b" : "w"
		}

		// 3. Red check square on canvas -> the checked King's side MUST move!
		for (let vr = 0; vr < 8; vr++) {
			for (let vc = 0; vc < 8; vc++) {
				const vi = vr * 8 + vc
				if (sample.visCheck[vi] && sample.visOcc[vi]) {
					return sample.visWhite[vi] ? "w" : "b"
				}
			}
		}

		// 4. Move Timeline hint if consistent
		if (timelineTurn) return timelineTurn

		// 5. Check legality via chess.js: if one side is in check, that side is to move
		const buildFenWithTurn = (t: Color): string => {
			let rows = ""
			for (let r = 0; r < 8; r++) {
				if (r > 0) rows += "/"
				let emp = 0
				for (let c = 0; c < 8; c++) {
					const p = boardMatrix[r][c]
					if (!p) emp++
					else {
						if (emp > 0) {
							rows += String(emp)
							emp = 0
						}
						rows += p.color === "w" ? p.type.toUpperCase() : p.type
					}
				}
				if (emp > 0) rows += String(emp)
			}
			const kW = boardMatrix[7][4]?.type === "k" && boardMatrix[7][4]?.color === "w"
			const kB = boardMatrix[0][4]?.type === "k" && boardMatrix[0][4]?.color === "b"
			let castling = ""
			if (kW && boardMatrix[7][7]?.type === "r" && boardMatrix[7][7]?.color === "w") castling += "K"
			if (kW && boardMatrix[7][0]?.type === "r" && boardMatrix[7][0]?.color === "w") castling += "Q"
			if (kB && boardMatrix[0][7]?.type === "r" && boardMatrix[0][7]?.color === "b") castling += "k"
			if (kB && boardMatrix[0][0]?.type === "r" && boardMatrix[0][0]?.color === "b") castling += "q"
			return `${rows} ${t} ${castling || "-"} - 0 1`
		}
		const probeW = new Chess()
		try {
			probeW.load(buildFenWithTurn("w"))
			if (probeW.inCheck()) return "w"
		} catch {
			return "b"
		}
		const probeB = new Chess()
		try {
			probeB.load(buildFenWithTurn("b"))
			if (probeB.inCheck()) return "b"
		} catch {
			return "w"
		}
		return this.chess.turn()
	}

	private reconstructBoardFromPixels(
		sample: CanvasBoardSample,
		perspective: "White" | "Black",
		timelineTurn: Color | null,
	): Chess | null {
		const whiteBottom = perspective === "White"
		const matrix: ({ type: PieceSymbol; color: Color } | null)[][] = Array.from({ length: 8 }, () =>
			new Array(8).fill(null),
		)

		let bestWKing: { r: number; c: number; score: number } | null = null
		let bestBKing: { r: number; c: number; score: number } | null = null

		const tpl = this.templates
		for (let fenRow = 0; fenRow < 8; fenRow++) {
			for (let fenCol = 0; fenCol < 8; fenCol++) {
				const visIdx = fenCoordToVisual(fenRow, fenCol, perspective)
				if (!sample.visOcc[visIdx]) continue
				const color: Color = sample.visWhite[visIdx] ? "w" : "b"
				const desc = sample.visDescriptors[visIdx]
				let chosen: PieceSymbol = "p"

				if (desc && tpl) {
					const types: PieceSymbol[] = fenRow === 0 || fenRow === 7 ? ["k", "q", "r", "b", "n"] : ["p", "n", "b", "r", "q", "k"]
					let bestDist = Infinity
					let kingDist = Infinity
					for (const t of types) {
						const vec = tpl.pieces[`${color}${t.toUpperCase()}`]
						if (!vec) continue
						const d = descriptorDistance(desc, vec)
						if (t === "k") kingDist = d
						if (d < bestDist) {
							bestDist = d
							chosen = t
						}
					}
					if (bestDist === Infinity) {
						chosen = heuristicPieceType(desc, fenRow)
					} else {
						if (color === "w" && (!bestWKing || kingDist < bestWKing.score)) {
							bestWKing = { r: fenRow, c: fenCol, score: kingDist }
						} else if (color === "b" && (!bestBKing || kingDist < bestBKing.score)) {
							bestBKing = { r: fenRow, c: fenCol, score: kingDist }
						}
					}
				} else if (desc) {
					chosen = heuristicPieceType(desc, fenRow)
				}

				if ((fenRow === 0 || fenRow === 7) && chosen === "p") {
					chosen = "q"
				}
				matrix[fenRow][fenCol] = { type: chosen, color }
			}
		}

		// Ensure exactly one White King and one Black King
		const fixKingCount = (color: Color, bestCandidate: { r: number; c: number; score: number } | null) => {
			const kings: { r: number; c: number }[] = []
			for (let r = 0; r < 8; r++) {
				for (let c = 0; c < 8; c++) {
					const cell = matrix[r][c]
					if (cell && cell.color === color && cell.type === "k") kings.push({ r, c })
				}
			}
			if (kings.length === 0) {
				if (bestCandidate && matrix[bestCandidate.r][bestCandidate.c]?.color === color) {
					matrix[bestCandidate.r][bestCandidate.c] = { type: "k", color }
				} else {
					const backRow = color === "w" ? 7 : 0
					for (const prefCol of [4, 6, 2, 3, 5, 1, 7, 0]) {
						if (matrix[backRow][prefCol]?.color === color) {
							matrix[backRow][prefCol] = { type: "k", color }
							return
						}
					}
				}
			} else if (kings.length > 1) {
				const keepR = bestCandidate?.r ?? kings[0].r
				const keepC = bestCandidate?.c ?? kings[0].c
				for (const k of kings) {
					if (k.r !== keepR || k.c !== keepC) {
						matrix[k.r][k.c] = { type: "q", color }
					}
				}
			}
		}
		fixKingCount("w", bestWKing)
		fixKingCount("b", bestBKing)

		const turn = this.inferTurnFromSample(sample, perspective, timelineTurn, matrix)
		const buildFen = (t: Color): string => {
			let rows = ""
			for (let r = 0; r < 8; r++) {
				if (r > 0) rows += "/"
				let emp = 0
				for (let c = 0; c < 8; c++) {
					const p = matrix[r][c]
					if (!p) emp++
					else {
						if (emp > 0) {
							rows += String(emp)
							emp = 0
						}
						rows += p.color === "w" ? p.type.toUpperCase() : p.type
					}
				}
				if (emp > 0) rows += String(emp)
			}
			const kW = matrix[7][4]?.type === "k" && matrix[7][4]?.color === "w"
			const kB = matrix[0][4]?.type === "k" && matrix[0][4]?.color === "b"
			let castling = ""
			if (kW && matrix[7][7]?.type === "r" && matrix[7][7]?.color === "w") castling += "K"
			if (kW && matrix[7][0]?.type === "r" && matrix[7][0]?.color === "w") castling += "Q"
			if (kB && matrix[0][7]?.type === "r" && matrix[0][7]?.color === "b") castling += "k"
			if (kB && matrix[0][0]?.type === "r" && matrix[0][0]?.color === "b") castling += "q"
			return `${rows} ${t} ${castling || "-"} - 0 ${Math.max(1, Math.floor(this.moveCount / 2) + 1)}`
		}

		// Try chosen turn first, then opposite turn if non-moving king would be left in check
		for (const candTurn of [turn, turn === "w" ? "b" : "w"] as Color[]) {
			const fen = buildFen(candTurn)
			const ch = new Chess()
			try {
				ch.load(fen)
				if (ch.turn() === candTurn) {
					return ch
				}
			} catch {
				// Invalid chess position with this turn — try alternate turn
			}
		}
		void whiteBottom
		return null
	}

	/**
	 * Main per-frame update. Fuses clean <canvas> pixels with optional Move Timeline hints:
	 * 1. Auto-detects board inner grid and White/Black orientation
	 * 2. Learns exact piece templates on Move 0 and during tracked moves
	 * 3. Bridges 1..4 ply fast moves cleanly; self-heals via history rollback
	 * 4. Cross-checks Move Timeline FEN against live <canvas> pixels so stale/phantom DOM text never desyncs
	 * 5. Falls back to full 64-square pixel reconstruction if ever jumped mid-game (NEVER gets stuck!)
	 */
	public syncFromPixels(
		data: Uint8ClampedArray,
		w: number,
		h: number,
		timelineHint?: { fen: string; moveCount: number; turn: Color } | null,
		requireStability = true,
	): CanvasTrackerResult | null {
		const tlSig = timelineHint ? `${timelineHint.moveCount}|${timelineHint.fen}` : ""

		// Compute ultra-cheap 128-point RGB hash (center + corner per square, ~0.01ms) to skip identical frames
		// while catching highlights, red check borders, and hollow piece edges!
		let rawHash = 2166136261
		const stepY = Math.max(1, (h / 8) | 0)
		const stepX = Math.max(1, (w / 8) | 0)
		const cOffY = Math.max(1, (stepY / 5) | 0)
		const cOffX = Math.max(1, (stepX / 5) | 0)
		for (let gy = 0; gy < 8; gy++) {
			const py = Math.min(h - 1, gy * stepY + (stepY >> 1))
			const cy = Math.min(h - 1, gy * stepY + cOffY)
			for (let gx = 0; gx < 8; gx++) {
				const px = Math.min(w - 1, gx * stepX + (stepX >> 1))
				const cx = Math.min(w - 1, gx * stepX + cOffX)
				const off = (py * w + px) * 4
				rawHash = Math.imul(rawHash ^ data[off], 16777619)
				rawHash = Math.imul(rawHash ^ data[off + 1], 16777619)
				rawHash = Math.imul(rawHash ^ data[off + 2], 16777619)
				const off2 = (cy * w + cx) * 4
				rawHash = Math.imul(rawHash ^ data[off2], 16777619)
				rawHash = Math.imul(rawHash ^ data[off2 + 1], 16777619)
				rawHash = Math.imul(rawHash ^ data[off2 + 2], 16777619)
			}
		}
		const stabilitySettled = !requireStability || this.pendingStableFrames >= 2 || this.lastCommittedVisSig === ""
		if (
			stabilitySettled &&
			this.hasRawHash &&
			rawHash === this.lastRawHash &&
			this.lastResult &&
			tlSig === this.lastTimelineSig
		) {
			return this.lastResult
		}
		this.lastRawHash = rawHash
		this.hasRawHash = true

		const dimKey = `${w}x${h}`
		if (dimKey !== this.cachedDimKey) {
			this.cachedGridRect = detectCanvasInnerGrid(data, w, h)
			this.cachedDimKey = dimKey
		}
		// Skip expensive 16x16 piece descriptors on normal frames — only compute when needed for learning/reconstruction!
		const sample = analyzeCanvasPixels(data, w, h, this.cachedGridRect, false)
		const crop = this.cachedCropNorm ?? { rx: 0, ry: 0, rw: 1, rh: 1 }
		sample.normRect = {
			rx: crop.rx + sample.normRect.rx * crop.rw,
			ry: crop.ry + sample.normRect.ry * crop.rh,
			rw: sample.normRect.rw * crop.rw,
			rh: sample.normRect.rh * crop.rh,
		}
		this.lastNormRect = sample.normRect

		// 0. Instant fast-path when neither canvas pixels nor timeline changed
		if (
			this.lastResult &&
			sample.visSig === this.lastCommittedVisSig &&
			tlSig === this.lastTimelineSig
		) {
			return {
				...this.lastResult,
				normRect: sample.normRect,
			}
		}

		// Lazily compute full descriptors only when we actually hit Start learning or fallback Reconstruction
		const getFullSample = (): CanvasBoardSample => {
			if (sample.visDescriptors.some((d) => d !== null)) return sample
			return analyzeCanvasPixels(data, w, h, this.cachedGridRect, true)
		}

		// 1. If Move Timeline gave a candidate FEN, validate loosely against live <canvas> occupancy
		//    (tolerates red check borders, cyan legal dots, drag/animation noise without ever stalling!)
		if (timelineHint) {
			try {
				const tlChess = new Chess()
				tlChess.load(timelineHint.fen)
				// Also test flipped perspective in case user started playing Black
				const curSc = scoreBoardMatch(sample, tlChess, this.perspective)
				const altPersp: "White" | "Black" = this.perspective === "White" ? "Black" : "White"
				const altSc = scoreBoardMatch(sample, tlChess, altPersp)
				const bestPersp =
					altSc.occMismatch + altSc.colorMismatch + 2 < curSc.occMismatch + curSc.colorMismatch
						? altPersp
						: this.perspective
				const sc = bestPersp === this.perspective ? curSc : altSc
				if (sc.occMismatch <= 4 || (sc.occMismatch <= 6 && sc.colorMismatch <= 2)) {
					this.perspective = bestPersp
					this.chess = tlChess
					this.moveCount = timelineHint.moveCount
					this.pushHistoryFen(tlChess.fen())
					if (
						sc.occMismatch === 0 &&
						sc.colorMismatch === 0 &&
						tlSig !== this.lastTimelineSig &&
						(this.moveCount <= 10 || !this.templates || Object.keys(this.templates.pieces).length < 10)
					) {
						this.learnTemplatesFromPosition(getFullSample(), tlChess, this.perspective)
					}
					this.lastCommittedVisSig = sample.visSig
					this.lastTimelineSig = tlSig
					this.lastReconstructSig = ""
					this.mismatchStreak = 0
					this.prevSample = sample
					const fen = tlChess.fen()
					const res: CanvasTrackerResult = {
						chess: tlChess,
						fen,
						moveCount: this.moveCount,
						perspective: this.perspective,
						normRect: sample.normRect,
						source: "canvas_timeline",
						sig: `canvas|${this.moveCount}|${fen}`,
					}
					this.lastResult = res
					return res
				}
			} catch {
				// Ignore invalid timeline FEN
			}
		}

		if (requireStability) {
			if (sample.visSig === this.pendingVisSig) {
				this.pendingStableFrames++
			} else {
				this.pendingVisSig = sample.visSig
				this.pendingStableFrames = 1
			}
			// Require 2 matching frames (~85ms) only for pure pixel moves (never delays Move Timeline!)
			if (this.pendingStableFrames < 2 && this.lastCommittedVisSig !== "" && this.lastResult) {
				return {
					...this.lastResult,
					normRect: sample.normRect,
				}
			}
		}

		// Update perspective when clearly observable (start position or strong rank mass separation)
		const startOrient = isStartingLayout(sample)
		if (startOrient) {
			this.perspective = startOrient
			if (this.lastCommittedVisSig !== sample.visSig || this.moveCount !== 0) {
				this.learnStartTemplates(getFullSample(), startOrient)
			}
			this.chess = new Chess()
			this.fenHistory = [this.chess.fen()]
			this.moveCount = 0
			this.lastCommittedVisSig = sample.visSig
			this.lastTimelineSig = tlSig
			this.lastReconstructSig = ""
			this.mismatchStreak = 0
			this.prevSample = sample
			const fen = this.chess.fen()
			const res: CanvasTrackerResult = {
				chess: new Chess(fen),
				fen,
				moveCount: 0,
				perspective: startOrient,
				normRect: sample.normRect,
				source: "canvas_track",
				sig: `canvas|0|${fen}`,
			}
			this.lastResult = res
			return res
		}

		const detectedOrient = detectBottomPerspectiveFromSample(sample)
		if (detectedOrient) {
			const curScore = scoreBoardMatch(sample, this.chess, this.perspective)
			const flippedScore = scoreBoardMatch(sample, this.chess, detectedOrient)
			if (
				detectedOrient !== this.perspective &&
				flippedScore.occMismatch + flippedScore.colorMismatch + 2 < curScore.occMismatch + curScore.colorMismatch
			) {
				this.perspective = detectedOrient
			}
		}

		// 2. Check if our already-tracked chess position matches the live canvas pixels
		const curScore = scoreBoardMatch(sample, this.chess, this.perspective)
		if (curScore.occMismatch === 0 && curScore.colorMismatch === 0) {
			this.pushHistoryFen(this.chess.fen())
			if (this.lastCommittedVisSig !== sample.visSig) {
				this.learnTemplatesFromPosition(getFullSample(), this.chess, this.perspective)
			}
			this.lastCommittedVisSig = sample.visSig
			this.lastTimelineSig = tlSig
			this.lastReconstructSig = ""
			this.mismatchStreak = 0
			this.prevSample = sample
			const fen = this.chess.fen()
			const res: CanvasTrackerResult = {
				chess: new Chess(fen),
				fen,
				moveCount: this.moveCount,
				perspective: this.perspective,
				normRect: sample.normRect,
				source: "canvas_track",
				sig: `canvas|${this.moveCount}|${fen}`,
			}
			this.lastResult = res
			return res
		}

		// 3. Try bounded 1..3 ply legal bridge from current tracked position
		const bridged = this.findMatchingPlySequence(this.chess.fen(), sample, this.perspective, 3)
		if (bridged) {
			const nextChess = new Chess()
			nextChess.load(bridged.fen)
			this.chess = nextChess
			this.moveCount += bridged.plies
			this.pushHistoryFen(nextChess.fen())
			if (this.moveCount <= 12) {
				this.learnTemplatesFromPosition(getFullSample(), nextChess, this.perspective)
			}
			this.lastCommittedVisSig = sample.visSig
			this.lastTimelineSig = tlSig
			this.lastReconstructSig = ""
			this.mismatchStreak = 0
			this.prevSample = sample
			const fen = nextChess.fen()
			const res: CanvasTrackerResult = {
				chess: nextChess,
				fen,
				moveCount: this.moveCount,
				perspective: this.perspective,
				normRect: sample.normRect,
				source: "canvas_track",
				sig: `canvas|${this.moveCount}|${fen}`,
			}
			this.lastResult = res
			return res
		}

		// 3b. Self-heal by rolling back 1..4 recent tracked positions + replaying 1..2 plies
		if (this.fenHistory.length > 1) {
			const maxBack = Math.min(4, this.fenHistory.length - 1)
			for (let back = 1; back <= maxBack; back++) {
				const prevFen = this.fenHistory[this.fenHistory.length - 1 - back]
				const healed = this.findMatchingPlySequence(prevFen, sample, this.perspective, 2)
				if (healed) {
					const nextChess = new Chess()
					nextChess.load(healed.fen)
					this.chess = nextChess
					this.fenHistory = this.fenHistory.slice(0, this.fenHistory.length - back)
					this.pushHistoryFen(nextChess.fen())
					this.moveCount = Math.max(0, this.moveCount - back + healed.plies)
					this.lastCommittedVisSig = sample.visSig
					this.lastTimelineSig = tlSig
					this.lastReconstructSig = ""
					this.mismatchStreak = 0
					this.prevSample = sample
					const fen = nextChess.fen()
					const res: CanvasTrackerResult = {
						chess: nextChess,
						fen,
						moveCount: this.moveCount,
						perspective: this.perspective,
						normRect: sample.normRect,
						source: "canvas_track",
						sig: `canvas|${this.moveCount}|${fen}`,
					}
					this.lastResult = res
					return res
				}
			}
		}

		// Avoid re-running pixel reconstruction repeatedly on the exact same frozen frame
		if (this.lastReconstructSig === sample.visSig && this.lastResult) {
			return { ...this.lastResult, normRect: sample.normRect }
		}

		// Mid-game guard: never overwrite an actively tracked game with noisy 1-frame pixel guessing unless
		// 3+ updates consistently disagree (e.g. user started a new mid-game position or jumped lines).
		if (this.lastCommittedVisSig !== "" && this.moveCount > 0) {
			this.mismatchStreak++
			if (this.mismatchStreak < 3 && this.lastResult) {
				return { ...this.lastResult, normRect: sample.normRect }
			}
		}

		// 4. Reconstruct full board position directly from <canvas> piece templates & silhouettes!
		const reconstructed = this.reconstructBoardFromPixels(getFullSample(), this.perspective, timelineHint?.turn ?? null)
		if (reconstructed) {
			this.chess = reconstructed
			if (timelineHint && timelineHint.moveCount > this.moveCount) {
				this.moveCount = timelineHint.moveCount
			} else {
				this.moveCount++
			}
			this.pushHistoryFen(reconstructed.fen())
			this.lastCommittedVisSig = sample.visSig
			this.lastTimelineSig = tlSig
			this.lastReconstructSig = sample.visSig
			this.mismatchStreak = 0
			this.prevSample = sample
			const fen = reconstructed.fen()
			const res: CanvasTrackerResult = {
				chess: reconstructed,
				fen,
				moveCount: this.moveCount,
				perspective: this.perspective,
				normRect: sample.normRect,
				source: "canvas_reconstruct",
				sig: `canvas|${this.moveCount}|${fen}`,
			}
			this.lastResult = res
			return res
		}

		return this.lastResult
	}

	public syncFromCanvas(
		canvas: HTMLCanvasElement,
		timelineHint?: { fen: string; moveCount: number; turn: Color } | null,
		layers?: HTMLCanvasElement[] | null,
	): CanvasTrackerResult | null {
		const snap = this.snapshotCanvas(canvas, layers)
		if (!snap) return null
		return this.syncFromPixels(snap.data, snap.w, snap.h, timelineHint, true)
	}
}
