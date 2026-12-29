import { moveArrowHeads } from "./util.js"

const marker = `
<marker
	id="arrow"
	viewBox="0 0 10 10"
	refX="5"
	refY="5"
	markerWidth="5"
	markerHeight="2.5"
	orient="auto-start-reverse"
>
	<path d="M 0 0 L 10 5 L 0 10 z" fill="#0f172a" />
</marker>
<marker
	id="arrow-best"
	viewBox="0 0 10 10"
	refX="5"
	refY="5"
	markerWidth="5"
	markerHeight="2.5"
	orient="auto-start-reverse"
>
	<path d="M 0 0 L 10 5 L 0 10 z" fill="#10b981" />
</marker>
<marker
	id="arrow-opp"
	viewBox="0 0 10 10"
	refX="5"
	refY="5"
	markerWidth="5"
	markerHeight="2.5"
	orient="auto-start-reverse"
>
	<path d="M 0 0 L 10 5 L 0 10 z" fill="#0ea5e9" />
</marker>
`

export interface ArrowDrawItem {
	from: string
	to: string
	opacity: number
	isBest: boolean
	isOpponentTurn?: boolean
}

const isWhitePerspective = () => document.getElementById("cc-current-color")?.innerText !== "Black"

const notationToCoords = (notation: string): [number, number] => {
	const [file, rank] = notation
	const x = (file.charCodeAt(0) - 97) * 12.5 + 6.25
	const y = (8 - parseInt(rank)) * 12.5 + 6.25
	return isWhitePerspective() ? [x, y] : flipCoords([x, y])
}

const squareTopLeft = (notation: string): [number, number] => {
	const [file, rank] = notation
	const col = file.charCodeAt(0) - 97
	const row = 8 - parseInt(rank)
	if (isWhitePerspective()) return [col * 12.5, row * 12.5]
	return [(7 - col) * 12.5, (7 - row) * 12.5]
}

const flipCoords = ([x, y]: [number, number]): [number, number] => [100 - x, 100 - y]

const buildSquareBoxNodes = (doc: Document, notation: string, fill: string, stroke: string): SVGRectElement[] => {
	const [x, y] = squareTopLeft(notation)
	const inset = 0.6
	const size = 12.5 - inset * 2

	const halo = doc.createElementNS("http://www.w3.org/2000/svg", "rect")
	halo.setAttribute("x", `${x + inset}`)
	halo.setAttribute("y", `${y + inset}`)
	halo.setAttribute("width", `${size}`)
	halo.setAttribute("height", `${size}`)
	halo.setAttribute("rx", "0.95")
	halo.setAttribute("fill", "none")
	halo.setAttribute("stroke", "rgba(0,0,0,0.45)")
	halo.setAttribute("stroke-width", "1.45")

	const box = doc.createElementNS("http://www.w3.org/2000/svg", "rect")
	box.setAttribute("x", `${x + inset}`)
	box.setAttribute("y", `${y + inset}`)
	box.setAttribute("width", `${size}`)
	box.setAttribute("height", `${size}`)
	box.setAttribute("rx", "0.95")
	box.setAttribute("fill", fill)
	box.setAttribute("stroke", stroke)
	box.setAttribute("stroke-width", "1.0")

	return [halo, box]
}

const buildArrowLine = (doc: Document, item: ArrowDrawItem): SVGLineElement => {
	const [start, end] = moveArrowHeads(notationToCoords(item.from), notationToCoords(item.to), 5, 2.5)
	const arrow = doc.createElementNS("http://www.w3.org/2000/svg", "line")
	const bestColor = item.isOpponentTurn ? "#0ea5e9" : "#10b981"
	const bestMarker = item.isOpponentTurn ? "url(#arrow-opp)" : "url(#arrow-best)"
	arrow.setAttribute("opacity", `${item.opacity}`)
	arrow.setAttribute("marker-end", item.isBest ? bestMarker : "url(#arrow)")
	arrow.setAttribute("stroke-width", item.isBest ? "2.1" : "1.8")
	arrow.setAttribute("stroke", item.isBest ? bestColor : "#0f172a")
	arrow.setAttribute("stroke-linecap", "round")
	arrow.setAttribute("x1", `${start[0]}`)
	arrow.setAttribute("y1", `${start[1]}`)
	arrow.setAttribute("x2", `${end[0]}`)
	arrow.setAttribute("y2", `${end[1]}`)
	return arrow
}

let arrows: SVGElement | null = null
let defsEl: SVGDefsElement | null = null
let attachedTargetBoard: HTMLElement | null = null
let lastSignature = ""
let canvasNormRect = { rx: 0, ry: 0, rw: 1, rh: 1 }
let canvasListenersAttached = false
let lastCanvasRectKey = ""
let lastOverlaySyncMs = 0

export const setCanvasNormRect = (rect: { rx: number; ry: number; rw: number; rh: number }) => {
	const changed =
		Math.abs(canvasNormRect.rx - rect.rx) > 0.002 ||
		Math.abs(canvasNormRect.ry - rect.ry) > 0.002 ||
		Math.abs(canvasNormRect.rw - rect.rw) > 0.002 ||
		Math.abs(canvasNormRect.rh - rect.rh) > 0.002
	canvasNormRect = { ...rect }
	if (changed) syncCanvasOverlayRect(true)
}

export const resetArrowsState = () => {
	canvasNormRect = { rx: 0, ry: 0, rw: 1, rh: 1 }
	lastCanvasRectKey = ""
	lastOverlaySyncMs = 0
	lastSignature = ""
	if (arrows && arrows.parentElement) {
		arrows.remove()
	}
	arrows = null
	attachedTargetBoard = null
	defsEl = null
}

const needsExternalRectSync = (el: HTMLElement | null): boolean =>
	!!el &&
	(el.tagName === "CANVAS" ||
		el.tagName.toUpperCase() === "SVG" ||
		(!!el.shadowRoot && !el.querySelector(".piece, square")))

const syncCanvasOverlayRect = (force = false) => {
	if (!arrows || !attachedTargetBoard || !attachedTargetBoard.isConnected) return
	const isCanvas = attachedTargetBoard.tagName === "CANVAS"
	if (!needsExternalRectSync(attachedTargetBoard)) return
	const parent = arrows.parentElement
	if (!parent) return
	const now = Date.now()
	if (!force && lastCanvasRectKey && now - lastOverlaySyncMs < 350) return
	lastOverlaySyncMs = now
	const bRect = attachedTargetBoard.getBoundingClientRect()
	const pRect = parent.getBoundingClientRect()
	if (bRect.width <= 0 || bRect.height <= 0) return
	const norm = isCanvas ? canvasNormRect : { rx: 0, ry: 0, rw: 1, rh: 1 }
	const gridLeft = bRect.left + bRect.width * norm.rx
	const gridTop = bRect.top + bRect.height * norm.ry
	const gridW = bRect.width * norm.rw
	const gridH = bRect.height * norm.rh
	const leftPx = gridLeft - pRect.left - parent.clientLeft + parent.scrollLeft
	const topPx = gridTop - pRect.top - parent.clientTop + parent.scrollTop
	const rectKey = `${leftPx.toFixed(1)}|${topPx.toFixed(1)}|${gridW.toFixed(1)}|${gridH.toFixed(1)}`
	if (rectKey === lastCanvasRectKey && !force) return
	lastCanvasRectKey = rectKey
	arrows.style.left = `${leftPx}px`
	arrows.style.top = `${topPx}px`
	arrows.style.width = `${gridW}px`
	arrows.style.height = `${gridH}px`
}

let scrollSyncRaf = 0
const scheduleCanvasOverlaySync = () => {
	if (scrollSyncRaf || typeof window === "undefined") return
	scrollSyncRaf = window.requestAnimationFrame(() => {
		scrollSyncRaf = 0
		syncCanvasOverlayRect(true)
	})
}

const ensureCanvasListeners = () => {
	if (canvasListenersAttached || typeof window === "undefined") return
	canvasListenersAttached = true
	window.addEventListener("scroll", scheduleCanvasOverlaySync, { passive: true, capture: true })
	window.addEventListener("resize", scheduleCanvasOverlaySync, { passive: true })
}

/**
 * Atomically updates the overlay SVG using a DocumentFragment and skips redraws when
 * the visual state is unchanged, eliminating flicker and lag.
 */
export const renderArrows = (items: ArrowDrawItem[]) => {
	if (!arrows) return
	syncCanvasOverlayRect(false)
	const perspective = isWhitePerspective() ? "W" : "B"
	const sig = `${perspective}|${items.map((it) => `${it.from}${it.to}:${it.opacity.toFixed(2)}:${it.isBest ? 1 : 0}:${it.isOpponentTurn ? 1 : 0}`).join(",")}`
	if (sig === lastSignature) return
	lastSignature = sig

	const doc = arrows.ownerDocument ?? document
	const frag = doc.createDocumentFragment()
	if (defsEl) frag.appendChild(defsEl)

	// Draw highlight boxes behind all arrows first.
	const best = items.find((it) => it.isBest)
	if (best) {
		const destFill = best.isOpponentTurn ? "rgba(14, 165, 233, 0.12)" : "rgba(16, 185, 129, 0.12)"
		const destStroke = best.isOpponentTurn ? "#0ea5e9" : "#10b981"
		for (const el of buildSquareBoxNodes(doc, best.from, "rgba(239, 68, 68, 0.12)", "#ef4444")) {
			frag.appendChild(el)
		}
		for (const el of buildSquareBoxNodes(doc, best.to, destFill, destStroke)) {
			frag.appendChild(el)
		}
	}

	// Render alternatives first, best arrow last on top.
	for (const item of items) {
		frag.appendChild(buildArrowLine(doc, item))
	}

	arrows.replaceChildren(frag)
}

export const createArrow = (_start: string, _end: string, opacity: number, isBest = false) => {
	if (!arrows) return
	syncCanvasOverlayRect()
	const doc = arrows.ownerDocument ?? document
	if (isBest) {
		const afterDefs = defsEl?.nextSibling ?? null
		for (const el of buildSquareBoxNodes(doc, _start, "rgba(239, 68, 68, 0.12)", "#ef4444")) {
			arrows.insertBefore(el, afterDefs)
		}
		for (const el of buildSquareBoxNodes(doc, _end, "rgba(16, 185, 129, 0.12)", "#10b981")) {
			arrows.insertBefore(el, afterDefs)
		}
	}
	arrows.appendChild(buildArrowLine(doc, { from: _start, to: _end, opacity, isBest }))
}

export const clearArrows = () => {
	if (!arrows) return
	lastSignature = ""
	const doc = arrows.ownerDocument ?? document
	const frag = doc.createDocumentFragment()
	if (defsEl) frag.appendChild(defsEl)
	arrows.replaceChildren(frag)
}

export const hideArrows = () => {
	if (!arrows) return
	arrows.style.display = "none"
}

export const showArrows = () => {
	if (!arrows) return
	arrows.style.display = "block"
}

export const areArrowsHidden = () => arrows?.style.display === "none"

export const isArrowsAttached = (targetBoard?: HTMLElement | null): boolean => {
	if (!arrows || !arrows.isConnected) return false
	if (targetBoard) {
		if (needsExternalRectSync(targetBoard)) {
			if (attachedTargetBoard !== targetBoard) return false
			syncCanvasOverlayRect()
			return true
		}
		return arrows.parentElement === targetBoard
	}
	return true
}

export const loadArrows = (targetBoard?: HTMLElement | null) => {
	const chessBoard =
		targetBoard ??
		((document.querySelector("wc-chess-board") ??
			document.querySelector("chess-board") ??
			document.querySelector("cg-board")) as HTMLElement | null)
	if (!chessBoard) throw new Error("No chess board found")

	const doc = chessBoard.ownerDocument ?? document
	const isExtSynced = needsExternalRectSync(chessBoard)
	const inShadowOrFlutter =
		(typeof ShadowRoot !== "undefined" && chessBoard.getRootNode() instanceof ShadowRoot) ||
		!!chessBoard.closest("flutter-view, flt-glass-pane, flt-scene-host, flt-canvas-container")
	const hostEl = isExtSynced
		? (inShadowOrFlutter ? doc.body : (chessBoard.parentElement ?? doc.body))
		: chessBoard
	if (!hostEl) throw new Error("No chess board container found")

	if (
		arrows &&
		arrows.isConnected &&
		((isExtSynced && attachedTargetBoard === chessBoard && arrows.parentElement === hostEl) ||
			(!isExtSynced && arrows.parentElement === hostEl))
	) {
		if (isExtSynced) syncCanvasOverlayRect()
		return
	}
	if (arrows && arrows.parentElement) {
		arrows.remove()
	}

	attachedTargetBoard = chessBoard
	arrows = doc.createElementNS("http://www.w3.org/2000/svg", "svg")
	arrows.setAttribute("viewBox", "0 0 100 100")
	arrows.setAttribute("preserveAspectRatio", "none")
	arrows.style.position = "absolute"
	arrows.style.gridArea = "auto"
	if (!isExtSynced) {
		arrows.style.inset = "0"
		arrows.style.left = "0"
		arrows.style.top = "0"
		arrows.style.width = "100%"
		arrows.style.height = "100%"
	}
	arrows.style.margin = "0"
	arrows.style.padding = "0"
	arrows.style.border = "none"
	arrows.style.boxSizing = "border-box"
	arrows.style.pointerEvents = "none"
	arrows.style.zIndex = "9999"

	defsEl = doc.createElementNS("http://www.w3.org/2000/svg", "defs")
	defsEl.innerHTML = marker
	arrows.appendChild(defsEl)
	lastSignature = ""
	lastCanvasRectKey = ""
	lastOverlaySyncMs = 0

	const winView = doc.defaultView ?? window
	const computedPos = winView.getComputedStyle(hostEl).position
	if (computedPos === "static") hostEl.style.position = "relative"
	hostEl.appendChild(arrows)
	if (isExtSynced) {
		ensureCanvasListeners()
		syncCanvasOverlayRect(true)
	}
}
