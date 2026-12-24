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
`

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

const drawSquareBox = (notation: string, fill: string, stroke: string) => {
	if (!arrows) return
	const [x, y] = squareTopLeft(notation)
	const inset = 0.6
	const size = 12.5 - inset * 2
	const afterDefs = arrows.querySelector("defs")?.nextSibling ?? null

	const halo = document.createElementNS("http://www.w3.org/2000/svg", "rect")
	halo.setAttribute("x", `${x + inset}`)
	halo.setAttribute("y", `${y + inset}`)
	halo.setAttribute("width", `${size}`)
	halo.setAttribute("height", `${size}`)
	halo.setAttribute("rx", "0.95")
	halo.setAttribute("fill", "none")
	halo.setAttribute("stroke", "rgba(0,0,0,0.45)")
	halo.setAttribute("stroke-width", "1.45")

	const box = document.createElementNS("http://www.w3.org/2000/svg", "rect")
	box.setAttribute("x", `${x + inset}`)
	box.setAttribute("y", `${y + inset}`)
	box.setAttribute("width", `${size}`)
	box.setAttribute("height", `${size}`)
	box.setAttribute("rx", "0.95")
	box.setAttribute("fill", fill)
	box.setAttribute("stroke", stroke)
	box.setAttribute("stroke-width", "1.0")

	arrows.insertBefore(halo, afterDefs)
	arrows.insertBefore(box, halo.nextSibling)
}

export const createArrow = (_start: string, _end: string, opacity: number, isBest = false) => {
	if (!arrows) return
	if (isBest) {
		drawSquareBox(_start, "rgba(239, 68, 68, 0.24)", "#ef4444")
		drawSquareBox(_end, "rgba(16, 185, 129, 0.24)", "#10b981")
	}

	const [start, end] = moveArrowHeads(notationToCoords(_start), notationToCoords(_end), 5, 2.5)
	const arrow = arrows.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "line"))

	arrow.setAttribute("opacity", `${opacity}`)
	arrow.setAttribute("marker-end", isBest ? "url(#arrow-best)" : "url(#arrow)")
	arrow.setAttribute("stroke-width", isBest ? "2.1" : "1.8")
	arrow.setAttribute("stroke", isBest ? "#10b981" : "#0f172a")
	arrow.setAttribute("stroke-linecap", "round")
	arrow.setAttribute("x1", `${start[0]}`)
	arrow.setAttribute("y1", `${start[1]}`)
	arrow.setAttribute("x2", `${end[0]}`)
	arrow.setAttribute("y2", `${end[1]}`)
}

export const clearArrows = () => {
	if (!arrows) return
	for (const child of Array.from(arrows.children)) {
		if (child.tagName !== "defs") child.remove()
	}
}

export const hideArrows = () => {
	if (!arrows) return
	arrows.style.display = "none"
}

export const showArrows = () => {
	if (!arrows) return
	arrows.style.display = "block"
}

let arrows: SVGElement = null
export const loadArrows = () => {
	if (arrows) {
		clearArrows()
		return
	}

	arrows = document.createElementNS("http://www.w3.org/2000/svg", "svg")
	arrows.setAttribute("viewBox", "0 0 100 100")
	arrows.style.position = "absolute"
	arrows.style.inset = "0"
	arrows.style.width = "100%"
	arrows.style.height = "100%"
	arrows.style.pointerEvents = "none"
	arrows.style.zIndex = "9999"

	const defs = arrows.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "defs"))
	defs.innerHTML = marker

	const chessBoard = (document.querySelector("wc-chess-board") ?? document.querySelector("chess-board")) as HTMLElement | null
	if (!chessBoard) throw new Error("No chess board found")
	const computedPos = window.getComputedStyle(chessBoard).position
	if (computedPos === "static") chessBoard.style.position = "relative"
	chessBoard.appendChild(arrows)
}
