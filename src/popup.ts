import { Chess } from "chess.js"
import copy from "copy-to-clipboard"
import { areArrowsHidden, clearArrows, hideArrows, renderArrows, showArrows, type ArrowDrawItem } from "./arrows.js"
import {
	detectBottomPerspective,
	getChess,
	getChessPointReadMode,
	getChessPointStatus,
	hasCanvasBoard,
	hasDomChessBoard,
	isCanvasPixelBlocked,
	isChessPointActive,
	markChessPointDirty,
	setCanvasPerspectiveHint,
	setChessPointReadMode,
} from "./content.js"
import { info, registerColorSyncHandler, recheckTurnNow, setMaxDepth, setMultilines, startEval, stopEval, updateEngine } from "./engine.js"
import { toast } from "./util.js"

const inactiveColor = "#7286D3"
const activeColor = "#D2001A"

const html = `
<div class="cc-parent" id="cc-parent">
	<div class="cc-dragger" id="cc-dragger">
		<span class="cc-drag-label">ChessCompanion</span>
		<button type="button" class="cc-min-btn" id="cc-minimize-button" aria-label="Minimize menu">−</button>
	</div>
	<div class="cc-content">
		<h1 class="cc-title">Cheat menu <a class="cc-help" href="https://github.com/jameslinimk/chess-com-cheater" target="_blank">❓</a></h1>
		<p class="cc-subtitle">Tap − or CC to minimize (keeps boxes visible)</p>

		Game mode: <span id="cc-current-gamemode">Standard</span>
		<br />
		<button class="cc-button" id="cc-standard-mode-button">
			Standard
		</button>
		<button class="cc-button" id="cc-fen-mode-button">
			FEN Mode
		</button>

		<br />

		Current engine: <span id="cc-current-engine">Single</span>
		<br />
		<button class="cc-button" id="cc-single-button">
			Single thread
		</button>
		<button class="cc-button" id="cc-asm-button">
			ASM
		</button>

		<br />

		Bottom side: <span id="cc-current-color">White</span>
		<br />
		<button class="cc-button" id="cc-white-button">
			White
		</button>
		<button class="cc-button" id="cc-black-button">
			Black
		</button>

		<br />

		Arrows: <span id="cc-current-turnmode">Both</span>
		<br />
		<button class="cc-button" id="cc-turns-both-button">
			Both sides
		</button>
		<button class="cc-button" id="cc-turns-mine-button">
			My turn
		</button>

		<br />

		Multi lines: <span id="cc-current-multiline">3</span>
		<button class="cc-button" style="padding-left: 8px; padding-right: 8px" id="cc-ml-plus-button">+</button>
		<button class="cc-button" style="padding-left: 10px; padding-right: 10px" id="cc-ml-minus-button">-</button>
		<button class="cc-button" id="cc-toggle-boxes-button">Hide boxes</button>
		<button class="cc-button" id="cc-toggle-names-button">Hide names</button>

		<br />

		<div class="cc-slide-container">
			Max depth: <span id="cc-current-max-depth">∞</span>
			<input type="range" min="1" max="31" value="31" class="cc-slider" id="cc-max-depth-slider">
		</div>

		<div id="cc-chesspoint-box" style="display: none; margin-top: 8px; padding: 7px; border-radius: 7px; background: #ece9e1;">
			<div style="font-size: 11px; font-weight: 600; color: #1f2937; margin-bottom: 4px;">
				ChessPoint Reader: <span id="cc-cp-source" style="color: #059669;">Idle</span>
			</div>
			<div style="display: flex; gap: 4px;">
				<button type="button" class="cc-button" id="cc-cp-auto" style="flex: 1; font-size: 11px; padding: 4px 2px; margin: 0;">Auto</button>
				<button type="button" class="cc-button" id="cc-cp-timeline" style="flex: 1; font-size: 11px; padding: 4px 2px; margin: 0;">Timeline</button>
				<button type="button" class="cc-button" id="cc-cp-canvas" style="flex: 1; font-size: 11px; padding: 4px 2px; margin: 0;">Canvas</button>
				<button type="button" class="cc-button" id="cc-cp-overlay" style="display: none; flex: 1; font-size: 11px; padding: 4px 2px; margin: 0; background: #0f766e;">Overlay</button>
			</div>
		</div>

		<br />

		<button class="cc-button" style="background-color: ${inactiveColor}; width: 100%" id="cc-start-button">Start hack</button>

		<br />
		<br />

		Best move: <span id="cc-current-bm">N/A</span> <br />
		Eval (for white): <span id="cc-current-eval">0</span> <br />
		Depth: <span id="cc-current-depth">0</span>

		<br />
		<br />

		<button class="cc-button" id="cc-fen-button">
			Copy FEN
		</button>
		<button class="cc-button" id="cc-pgn-button">
			Copy PGN
		</button>
		<br />
		<div class="cc-center-parent">
			<button class="cc-button" id="cc-lichess-button">
				Open in lichess
			</button>
		</div>
	</div>
</div>
`

const css = `
.cc-parent {
	display: flex;
	flex-direction: column;
	position: fixed;
	top: 84px;
	left: 16px;
	box-shadow: 0 12px 24px rgba(0, 0, 0, 0.35);
	border-radius: 10px;
	overflow: hidden;
	z-index: 2147483647;
	width: 248px;
	max-width: calc(100vw - 16px);
	max-height: 82vh;
}

.cc-dragger {
	display: flex;
	align-items: center;
	justify-content: space-between;
	height: 36px;
	padding: 0 6px 0 10px;
	background-color: #262a30;
	color: #f3f4f6;
	font-family: Verdana, sans-serif;
	font-size: 12px;
	font-weight: 600;
	cursor: grab;
	user-select: none;
	touch-action: none;
	flex-shrink: 0;
}

.cc-drag-label {
	pointer-events: none;
}

.cc-min-btn {
	width: 30px;
	height: 28px;
	border: none;
	border-radius: 6px;
	background: #374151;
	color: #fff;
	font-size: 18px;
	line-height: 1;
	cursor: pointer;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	padding: 0;
}

.cc-min-btn:active {
	background: #4b5563;
}

.cc-content {
	background-color: #FAF9F6;
	box-sizing: border-box;
	padding: 10px;
	color: black;
	font-family: Verdana, sans-serif;
	font-size: 13px;
	overflow-y: auto;
	-webkit-overflow-scrolling: touch;
}

.cc-title {
	margin: 0;
	text-align: center;
	font-size: 17px;
}

.cc-help {
	cursor: pointer;
	margin-left: -2px;
}

.cc-subtitle {
	margin: 2px 0 8px 0;
	text-align: center;
	font-size: 11px;
	color: #4b5563;
}

.cc-button {
	font-family: Verdana, sans-serif;
	background-color: #413931;
	border: none;
	border-radius: 5px;
	color: white;
	padding: 6px 10px;
	text-align: center;
	text-decoration: none;
	display: inline-block;
	font-size: 13px;
	margin: 3px 0;
	cursor: pointer;
	transition: opacity 0.12s ease-in-out;
}

.cc-button:active {
	opacity: 0.78;
}

.cc-center-parent {
	display: flex;
	justify-content: center;
	align-items: center;
	width: 100%;
}

.cc-slide-container {
	margin-top: 3px;
}

.cc-slider {
	-webkit-appearance: none;
	width: 100%;
	height: 12px;
	margin-top: 7px;
	border-radius: 5px;
	background: #413931;
	outline: none;
	opacity: 0.85;
}

.cc-slider::-webkit-slider-thumb {
	-webkit-appearance: none;
	appearance: none;
	width: 24px;
	height: 24px;
	border-radius: 50%;
	background: #10b981;
	cursor: pointer;
}

.cc-slider::-moz-range-thumb {
	width: 24px;
	height: 24px;
	border-radius: 50%;
	background: #10b981;
	cursor: pointer;
}
`

export const loadPopup = () => {
	if (document.getElementById("cc-parent")) return
	document.head.appendChild(document.createElement("style")).innerHTML = css

	const div = document.body.appendChild(document.createElement("div"))
	div.innerHTML = html

	const parent = document.getElementById("cc-parent") as HTMLDivElement
	if (localStorage.getItem("cc-popup") === "false") {
		parent.style.display = "none"
		toast("Menu minimized. Tap CC or press shift+a to show it.", "#413931")
	}

	const boundParent = () => {
		if (parent.style.display === "none") return
		const rect = parent.getBoundingClientRect()
		const maxW = Math.max(0, window.innerWidth - rect.width)
		const maxH = Math.max(0, window.innerHeight - rect.height)
		if (rect.left < 0) parent.style.left = "0px"
		else if (rect.left > maxW) parent.style.left = `${maxW}px`
		if (rect.top < 0) parent.style.top = "0px"
		else if (rect.top > maxH) parent.style.top = `${maxH}px`
	}

	// Minimize/expand the menu panel WITHOUT hiding the red/green move boxes or arrows.
	const toggleOverlay = () => {
		if (parent.style.display === "none") {
			parent.style.display = "flex"
			localStorage.setItem("cc-popup", "true")
			boundParent()
		} else {
			parent.style.display = "none"
			localStorage.setItem("cc-popup", "false")
		}
	}
	;(window as unknown as { ccToggleOverlay?: () => void }).ccToggleOverlay = toggleOverlay

	const minimizeBtn = document.getElementById("cc-minimize-button") as HTMLButtonElement
	minimizeBtn.addEventListener("click", (e) => {
		e.stopPropagation()
		parent.style.display = "none"
		localStorage.setItem("cc-popup", "false")
	})

	/* ---------------------------- Hide with shift+a --------------------------- */
	document.addEventListener("keydown", (event) => {
		if (event.key.toLowerCase() === "a" && event.shiftKey) {
			toggleOverlay()
		}
	})

	/* -------------------------------- Dragging -------------------------------- */
	const dragger = document.getElementById("cc-dragger") as HTMLDivElement
	const x = localStorage.getItem("cc-popup-x")
	const y = localStorage.getItem("cc-popup-y")
	if (x && y) {
		parent.style.left = x
		parent.style.top = y
	}

	const startDrag = (clientX: number, clientY: number) => {
		const offsetX = clientX - parent.offsetLeft
		const offsetY = clientY - parent.offsetTop

		const moveTo = (nx: number, ny: number) => {
			parent.style.left = `${nx - offsetX}px`
			parent.style.top = `${ny - offsetY}px`
			boundParent()
			localStorage.setItem("cc-popup-x", parent.style.left)
			localStorage.setItem("cc-popup-y", parent.style.top)
		}

		const mousemove = (e: MouseEvent) => moveTo(e.clientX, e.clientY)
		const touchmove = (e: TouchEvent) => {
			if (e.touches.length > 0) {
				e.preventDefault()
				moveTo(e.touches[0].clientX, e.touches[0].clientY)
			}
		}

		const endDrag = () => {
			document.body.style.userSelect = "auto"
			dragger.style.cursor = "grab"
			document.removeEventListener("mousemove", mousemove)
			document.removeEventListener("mouseup", endDrag)
			document.removeEventListener("touchmove", touchmove)
			document.removeEventListener("touchend", endDrag)
			document.removeEventListener("touchcancel", endDrag)
		}

		window.getSelection()?.removeAllRanges()
		document.body.style.userSelect = "none"
		dragger.style.cursor = "grabbing"

		document.addEventListener("mousemove", mousemove)
		document.addEventListener("mouseup", endDrag)
		document.addEventListener("touchmove", touchmove, { passive: false })
		document.addEventListener("touchend", endDrag)
		document.addEventListener("touchcancel", endDrag)
	}

	dragger.addEventListener("mousedown", (event) => {
		if (event.target === minimizeBtn) return
		startDrag(event.clientX, event.clientY)
	})
	dragger.addEventListener(
		"touchstart",
		(event) => {
			if (event.target === minimizeBtn) return
			if (event.touches.length > 0) {
				startDrag(event.touches[0].clientX, event.touches[0].clientY)
			}
		},
		{ passive: true },
	)
	window.addEventListener("resize", () => boundParent())
	setTimeout(() => boundParent(), 500)

	/* -------------------------------- Game mode ------------------------------- */
	const currentGameMode = document.getElementById("cc-current-gamemode") as HTMLSpanElement
	const localGameMode = localStorage.getItem("cc-popup-gamemode")
	if (localGameMode) currentGameMode.innerText = localGameMode

	const standardButton = document.getElementById("cc-standard-mode-button") as HTMLButtonElement
	const fenModeButton = document.getElementById("cc-fen-mode-button") as HTMLButtonElement

	const styleChoiceBtn = (btn: HTMLButtonElement, active: boolean) => {
		btn.style.backgroundColor = active ? "#10b981" : "#413931"
		btn.style.color = active ? "#0b0d10" : "#ffffff"
		btn.style.fontWeight = active ? "700" : "400"
	}

	const syncGameModeStyles = () => {
		const isStd = currentGameMode.innerText === "Standard"
		styleChoiceBtn(standardButton, isStd)
		styleChoiceBtn(fenModeButton, !isStd)
	}
	syncGameModeStyles()

	const saveGameMode = () => {
		localStorage.setItem("cc-popup-gamemode", currentGameMode.innerText)
		syncGameModeStyles()
	}
	standardButton.addEventListener("click", () => {
		currentGameMode.innerText = "Standard"
		saveGameMode()
	})
	fenModeButton.addEventListener("click", () => {
		currentGameMode.innerText = "FEN"
		saveGameMode()
	})

	/* -------------------------------- Turn mode ------------------------------- */
	const currentTurnMode = document.getElementById("cc-current-turnmode") as HTMLSpanElement
	const localTurnMode = localStorage.getItem("cc-popup-turnmode")
	if (localTurnMode === "Mine" || localTurnMode === "Both") currentTurnMode.innerText = localTurnMode

	const turnsBothButton = document.getElementById("cc-turns-both-button") as HTMLButtonElement
	const turnsMineButton = document.getElementById("cc-turns-mine-button") as HTMLButtonElement

	const syncTurnModeStyles = () => {
		const isBoth = currentTurnMode.innerText !== "Mine"
		styleChoiceBtn(turnsBothButton, isBoth)
		styleChoiceBtn(turnsMineButton, !isBoth)
	}
	syncTurnModeStyles()

	turnsBothButton.addEventListener("click", () => {
		currentTurnMode.innerText = "Both"
		localStorage.setItem("cc-popup-turnmode", "Both")
		syncTurnModeStyles()
		recheckTurnNow()
		drawCurrentArrows()
	})
	turnsMineButton.addEventListener("click", () => {
		currentTurnMode.innerText = "Mine"
		localStorage.setItem("cc-popup-turnmode", "Mine")
		syncTurnModeStyles()
		recheckTurnNow()
		drawCurrentArrows()
	})

	/* ---------------------------------- Color --------------------------------- */
	const currentColor = document.getElementById("cc-current-color") as HTMLSpanElement
	const localColor = localStorage.getItem("cc-popup-color")
	if (localColor) currentColor.innerText = localColor

	const whiteButton = document.getElementById("cc-white-button") as HTMLButtonElement
	const blackButton = document.getElementById("cc-black-button") as HTMLButtonElement
	const currentMultiline = document.getElementById("cc-current-multiline") as HTMLSpanElement
	const localML = localStorage.getItem("cc-popup-multilines")
	if (localML) currentMultiline.innerText = localML

	const syncColorStyles = () => {
		const isWhite = currentColor.innerText !== "Black"
		styleChoiceBtn(whiteButton, isWhite)
		styleChoiceBtn(blackButton, !isWhite)
		const bridge = (window as unknown as { ChessCompanionNative?: { onColorUpdated?: (c: string) => void } }).ChessCompanionNative
		bridge?.onColorUpdated?.(currentColor.innerText)
	}

	const drawCurrentArrows = () => {
		if (info.waitingForOpponent) {
			clearArrows()
			return
		}
		if (!info.lines) return
		const parse = (evaluation: string) => {
			const e = (() => {
				if (evaluation.startsWith("M-")) return -100
				if (evaluation.startsWith("M")) return 100
				return parseFloat(evaluation) || 0
			})()
			return currentColor.innerText === "White" ? e : -e
		}

		const bestEval = parse(info.evaluation)
		const maxLines = Math.min(info.lines.length, parseInt(currentMultiline?.innerText || "3", 10) || 3)
		const picked: ArrowDrawItem[] = []
		const seenMoves = new Set<string>()
		for (let i = 0; i < maxLines; i++) {
			const line = info.lines[i]
			const move = line?.moves?.[0]
			if (!move || move.length < 4) continue

			const from = move.slice(0, 2)
			const to = move.slice(2, 4)
			const sqKey = `${from}${to}`
			if (seenMoves.has(sqKey)) continue
			seenMoves.add(sqKey)

			const evaluation = parse(line.evaluation)
			const isBest = picked.length === 0
			if (isBest || evaluation === bestEval) {
				picked.push({ from, to, opacity: 1, isBest, isOpponentTurn: info.isOpponentTurn })
				continue
			}

			const diff = Math.abs(evaluation - bestEval)
			const opacity = (() => {
				if (diff > 5) return 0.06
				if (diff > 3) return 0.14
				if (diff > 1) return 0.34
				if (diff > 0.5) return 0.56
				return 0.72
			})()
			picked.push({ from, to, opacity, isBest: false, isOpponentTurn: info.isOpponentTurn })
		}
		picked.reverse()
		renderArrows(picked)
	}

	let lastDetectedPerspective: "White" | "Black" | null = null
	let manualColorOverride = false

	const applyColorSelection = (color: "White" | "Black", isManual: boolean) => {
		if (isManual) {
			manualColorOverride = true
			setCanvasPerspectiveHint(color)
		}
		const changed = currentColor.innerText !== color
		currentColor.innerText = color
		localStorage.setItem("cc-popup-color", color)
		syncColorStyles()
		if (changed) {
			recheckTurnNow()
			drawCurrentArrows()
		}
	}

	const syncFromBoardPerspective = () => {
		const detected = detectBottomPerspective()
		if (!detected) return
		if (!manualColorOverride) {
			lastDetectedPerspective = detected
			if (currentColor.innerText !== detected) {
				applyColorSelection(detected, false)
			}
		} else {
			// Only release manual lock if an already-detected board genuinely flipped to a new orientation
			if (lastDetectedPerspective !== null && detected !== lastDetectedPerspective) {
				manualColorOverride = false
				lastDetectedPerspective = detected
				applyColorSelection(detected, false)
			} else {
				lastDetectedPerspective = detected
			}
		}
	}

	registerColorSyncHandler(() => syncFromBoardPerspective())
	syncFromBoardPerspective()
	syncColorStyles()

	whiteButton.addEventListener("click", () => applyColorSelection("White", true))
	blackButton.addEventListener("click", () => applyColorSelection("Black", true))
	;(window as unknown as { ccToggleColor?: () => string; ccGetColor?: () => string }).ccToggleColor = () => {
		const next: "White" | "Black" = currentColor.innerText === "Black" ? "White" : "Black"
		applyColorSelection(next, true)
		return next
	}
	;(window as unknown as { ccGetColor?: () => string }).ccGetColor = () => currentColor.innerText

	/* --------------------------------- Engine --------------------------------- */
	const currentEngine = document.getElementById("cc-current-engine") as HTMLSpanElement
	const localEngine = localStorage.getItem("cc-popup-engine")
	if (localEngine) currentEngine.innerText = localEngine

	const asmButton = document.getElementById("cc-asm-button") as HTMLButtonElement
	const singleButton = document.getElementById("cc-single-button") as HTMLButtonElement

	const syncEngineStyles = () => {
		const isAsm = currentEngine.innerText === "ASM"
		styleChoiceBtn(singleButton, !isAsm)
		styleChoiceBtn(asmButton, isAsm)
	}
	syncEngineStyles()

	const saveEngine = () => {
		localStorage.setItem("cc-popup-engine", currentEngine.innerText)
		syncEngineStyles()
	}
	asmButton.addEventListener("click", () => {
		currentEngine.innerText = "ASM"
		saveEngine()
		updateEngine()
	})
	singleButton.addEventListener("click", () => {
		currentEngine.innerText = "Single"
		saveEngine()
		updateEngine()
	})

	/* ------------------------------- Multilines ------------------------------- */
	const plusButton = document.getElementById("cc-ml-plus-button") as HTMLButtonElement
	const minusButton = document.getElementById("cc-ml-minus-button") as HTMLButtonElement
	const toggleBoxesButton = document.getElementById("cc-toggle-boxes-button") as HTMLButtonElement

	const saveML = () => {
		localStorage.setItem("cc-popup-multilines", currentMultiline.innerText)
		setMultilines(parseInt(currentMultiline.innerText))
		drawCurrentArrows()
	}
	setMultilines(parseInt(currentMultiline.innerText))
	plusButton.addEventListener("click", () => {
		const current = parseInt(currentMultiline.innerText)
		currentMultiline.innerText = `${Math.min(current + 1, 5)}`
		saveML()
	})
	minusButton.addEventListener("click", () => {
		const current = parseInt(currentMultiline.innerText)
		currentMultiline.innerText = `${Math.max(current - 1, 1)}`
		saveML()
	})
	toggleBoxesButton.addEventListener("click", () => {
		if (areArrowsHidden()) {
			showArrows()
			toggleBoxesButton.innerText = "Hide boxes"
		} else {
			hideArrows()
			toggleBoxesButton.innerText = "Show boxes"
		}
	})

	/* ----------------------------- Hide usernames ----------------------------- */
	const toggleNamesButton = document.getElementById("cc-toggle-names-button") as HTMLButtonElement
	const HIDE_NAMES_STYLE_ID = "cc-hide-usernames-style"
	const HIDE_NAMES_CSS = `
		body:not(#cc-never) .user-tagline-username,
		body:not(#cc-never) [data-test-element="user-tagline-username"],
		body:not(#cc-never) .user-username-component,
		body:not(#cc-never) .cc-user-username-component,
		body:not(#cc-never) .user-tagline-component .user-tagline-title,
		body:not(#cc-never) .user-username-link,
		body:not(#cc-never) .player-component .player-tagline a,
		body:not(#cc-never) .chat-message-header .username,
		body:not(#cc-never) .ruser .user-link,
		body:not(#cc-never) .ruser-top .user-link,
		body:not(#cc-never) .ruser-bottom .user-link,
		body:not(#cc-never) .game__meta__players .user-link,
		body:not(#cc-never) .crosstable .user-link,
		body:not(#cc-never) .mchat__messages .user-link,
		body:not(#cc-never) .players .user-link,
		body:not(#cc-never) a.user-link,
		body:not(#cc-never) [class*="username" i]:not(.cc-parent):not(.cc-parent *),
		body:not(#cc-never) [class*="player-name" i]:not(.cc-parent):not(.cc-parent *),
		body:not(#cc-never) [class*="playerName" i]:not(.cc-parent):not(.cc-parent *),
		body:not(#cc-never) [data-testid*="username" i]:not(.cc-parent):not(.cc-parent *),
		body:not(#cc-never) [data-testid*="player-name" i]:not(.cc-parent):not(.cc-parent *) {
			filter: blur(7px) !important;
			user-select: none !important;
			-webkit-user-select: none !important;
			transition: filter 0.15s ease !important;
		}
		.cc-parent, .cc-parent * {
			filter: none !important;
		}
	`

	let namesHidden = localStorage.getItem("cc-hide-usernames") === "true"

	const applyHideNames = (hidden: boolean, showToast = false) => {
		namesHidden = hidden
		localStorage.setItem("cc-hide-usernames", hidden ? "true" : "false")
		const existing = document.getElementById(HIDE_NAMES_STYLE_ID)
		if (hidden) {
			if (!existing) {
				const styleEl = document.createElement("style")
				styleEl.id = HIDE_NAMES_STYLE_ID
				styleEl.textContent = HIDE_NAMES_CSS
				document.head.appendChild(styleEl)
			}
			toggleNamesButton.innerText = "Show names"
			styleChoiceBtn(toggleNamesButton, true)
			if (showToast) toast("Usernames blurred", "#10b981")
		} else {
			existing?.remove()
			toggleNamesButton.innerText = "Hide names"
			styleChoiceBtn(toggleNamesButton, false)
			if (showToast) toast("Usernames visible", "#413931")
		}
		const bridge = (window as unknown as {
			ChessCompanionNative?: { onHideNamesUpdated?: (h: boolean) => void }
		}).ChessCompanionNative
		bridge?.onHideNamesUpdated?.(hidden)
	}

	applyHideNames(namesHidden, false)
	toggleNamesButton.addEventListener("click", () => applyHideNames(!namesHidden, true))
	;(window as unknown as { ccToggleHideNames?: () => boolean; ccGetHideNames?: () => boolean }).ccToggleHideNames = () => {
		applyHideNames(!namesHidden, true)
		return namesHidden
	}
	;(window as unknown as { ccGetHideNames?: () => boolean }).ccGetHideNames = () => namesHidden

	/* -------------------------------- Max depth ------------------------------- */
	const currentMaxDepth = document.getElementById("cc-current-max-depth") as HTMLSpanElement
	const localMaxDepth = localStorage.getItem("cc-popup-max-depth")
	if (localMaxDepth) currentMaxDepth.innerText = localMaxDepth

	const maxDepthSlider = document.getElementById("cc-max-depth-slider") as HTMLInputElement
	if (currentMaxDepth.innerText === "∞") maxDepthSlider.value = "31"
	else maxDepthSlider.value = currentMaxDepth.innerText

	let saveMaxDepthDelay: ReturnType<typeof setTimeout> | null = null

	const saveMaxDepth = (delay = true) => {
		if (saveMaxDepthDelay) clearTimeout(saveMaxDepthDelay)
		saveMaxDepthDelay = setTimeout(
			() => {
				localStorage.setItem("cc-popup-max-depth", currentMaxDepth.innerText)
				if (currentMaxDepth.innerText === "∞") setMaxDepth(-1)
				else setMaxDepth(parseInt(currentMaxDepth.innerText))
			},
			delay ? 200 : 0,
		)
	}
	saveMaxDepth(false)

	maxDepthSlider.addEventListener("input", () => {
		currentMaxDepth.innerText = parseInt(maxDepthSlider.value) === 31 ? "∞" : maxDepthSlider.value
		saveMaxDepth()
	})

	/* ------------------------ Dedicated ChessPoint Reader --------------------- */
	const cpBox = document.getElementById("cc-chesspoint-box") as HTMLDivElement | null
	const cpSourceEl = document.getElementById("cc-cp-source") as HTMLSpanElement | null
	const cpAutoBtn = document.getElementById("cc-cp-auto") as HTMLButtonElement | null
	const cpTimelineBtn = document.getElementById("cc-cp-timeline") as HTMLButtonElement | null
	const cpCanvasBtn = document.getElementById("cc-cp-canvas") as HTMLButtonElement | null
	const cpOverlayBtn = document.getElementById("cc-cp-overlay") as HTMLButtonElement | null

	const launchNativeScreenOverlay = (notice: string) => {
		const bridge = (window as unknown as {
			ChessCompanionNative?: {
				launchScreenOverlay?: () => void
				launchScreenOverlayWithColor?: (color: string) => void
			}
		}).ChessCompanionNative
		if (!bridge?.launchScreenOverlay && !bridge?.launchScreenOverlayWithColor) return false
		parent.style.display = "none"
		localStorage.setItem("cc-popup", "false")
		toast(notice, "#10b981")
		if (manualColorOverride && bridge.launchScreenOverlayWithColor) {
			bridge.launchScreenOverlayWithColor(currentColor.innerText)
		} else if (bridge.launchScreenOverlay) {
			bridge.launchScreenOverlay()
		}
		return true
	}

	let lastCpBoxKey = ""
	const refreshCpModeUi = () => {
		if (!cpBox) return
		const show = isChessPointActive()
		const mode = show ? getChessPointReadMode() : ""
		const status = show ? getChessPointStatus() : ""
		const hasNativeOverlay = !!(window as unknown as {
			ChessCompanionNative?: { launchScreenOverlay?: () => void }
		}).ChessCompanionNative?.launchScreenOverlay
		const key = `${show ? 1 : 0}|${mode}|${status}|${hasNativeOverlay ? 1 : 0}`
		if (key === lastCpBoxKey) return
		lastCpBoxKey = key
		cpBox.style.display = show ? "block" : "none"
		if (!show) return
		if (cpAutoBtn) styleChoiceBtn(cpAutoBtn, mode === "auto")
		if (cpTimelineBtn) styleChoiceBtn(cpTimelineBtn, mode === "timeline")
		if (cpCanvasBtn) styleChoiceBtn(cpCanvasBtn, mode === "canvas")
		if (cpOverlayBtn) cpOverlayBtn.style.display = hasNativeOverlay ? "inline-block" : "none"
		if (cpSourceEl && cpSourceEl.innerText !== status) cpSourceEl.innerText = status
	}

	cpAutoBtn?.addEventListener("click", () => {
		setChessPointReadMode("auto")
		refreshCpModeUi()
		recheckTurnNow()
		toast("ChessPoint: Auto (Timeline + Canvas)", "#10b981")
	})
	cpTimelineBtn?.addEventListener("click", () => {
		setChessPointReadMode("timeline")
		refreshCpModeUi()
		recheckTurnNow()
		toast("ChessPoint: Full-page Timeline mode", "#10b981")
	})
	cpCanvasBtn?.addEventListener("click", () => {
		setChessPointReadMode("canvas")
		refreshCpModeUi()
		recheckTurnNow()
		toast("ChessPoint: Canvas pixel mode", "#413931")
	})
	cpOverlayBtn?.addEventListener("click", () => {
		if (!launchNativeScreenOverlay("Starting Screen Overlay over ChessPoint...")) {
			toast("Use Home → 5. System Screen Overlay for external overlay scanning.", "#d97706")
		}
	})
	refreshCpModeUi()
	setTimeout(refreshCpModeUi, 800)
	setInterval(() => {
		if (parent.style.display !== "none" && isChessPointActive()) {
			refreshCpModeUi()
		}
	}, 1200)

	/* ------------------------------ Start button ------------------------------ */
	const currentBM = document.getElementById("cc-current-bm") as HTMLSpanElement
	const currentEval = document.getElementById("cc-current-eval") as HTMLSpanElement
	const currentDepth = document.getElementById("cc-current-depth") as HTMLSpanElement

	const startButton = document.getElementById("cc-start-button") as HTMLButtonElement
	startButton.addEventListener("click", () => {
		if (startButton.innerText === "Stopping...") return

		if (startButton.innerText === "Start hack") {
			markChessPointDirty()
			syncFromBoardPerspective()
			refreshCpModeUi()
			let chess: Chess
			try {
				chess = getChess()
			} catch {
				// Stay inside ChessPoint webapp whenever readable; only fall back to Screen Overlay if WebGL canvas pixels are blocked!
				if (isChessPointActive()) {
					if (hasCanvasBoard() && isCanvasPixelBlocked()) {
						if (launchNativeScreenOverlay("Canvas pixels locked — starting Screen Overlay...")) {
							return
						}
					}
					toast("Open an active ChessPoint game first (or tap Overlay in ChessPoint Reader).", "#d97706")
					return
				}
				if (hasCanvasBoard() && !hasDomChessBoard()) {
					if (!launchNativeScreenOverlay("Canvas board detected — starting Screen Overlay...")) {
						toast("Canvas board detected — go Home → 5. System Screen Overlay to scan this board!", "#d97706")
					}
				} else {
					toast("No readable board found yet. Open an active game, or use Screen Overlay for canvas boards.")
				}
				return
			}

			startButton.innerText = "Stop hack"
			startButton.style.backgroundColor = activeColor
			startEval(chess, () => {
				refreshCpModeUi()
				if (info.waitingForOpponent) {
					currentBM.innerText = "Waiting..."
					currentEval.innerText = info.evaluation || "0"
					currentDepth.innerText = "—"
					clearArrows()
					return
				}
				const uci = info?.lines[0]?.moves?.[0] ?? "N/A"
				const sideName = info.game?.turn() === "b" ? "Black" : "White"
				let displayMove = uci
				if (uci.length >= 4 && info.game) {
					try {
						const probe = new Chess(info.game.fen())
						const mv = probe.move({
							from: uci.slice(0, 2),
							to: uci.slice(2, 4),
							promotion: uci.length >= 5 ? uci[4] : undefined,
						})
						if (mv?.san) displayMove = `${mv.san} (${uci})`
					} catch {
						// Fall back to raw UCI if transient
					}
				}
				currentBM.innerText = `${sideName} → ${displayMove}`
				currentEval.innerText = info.evaluation
				currentDepth.innerText = info.cloud ? `${info.depth} (cloud)` : `${info.depth}`
				drawCurrentArrows()
			})
			return
		}

		startButton.innerText = "Stopping..."
		stopEval(() => {
			clearArrows()
			startButton.innerText = "Start hack"
			startButton.style.backgroundColor = inactiveColor
		})
	})

	/* ------------------------------ Copy buttons ------------------------------ */
	const gameExists = () => {
		if (!info?.game) {
			try {
				info.game = getChess()
			} catch {
				toast("No readable board found yet. Open an active game first.")
				return false
			}
		}
		return true
	}

	const copyText = (text: string, name: string) => {
		const bridge = (window as unknown as { ChessCompanionNative?: { copyText?: (t: string) => void } }).ChessCompanionNative
		if (bridge?.copyText) {
			bridge.copyText(text)
			toast(`${name} copied to clipboard.`, "#413931")
			return
		}
		if (copy(text)) toast(`${name} copied to clipboard.`, "#413931")
	}

	const fenButton = document.getElementById("cc-fen-button") as HTMLButtonElement
	const pgnButton = document.getElementById("cc-pgn-button") as HTMLButtonElement

	fenButton.addEventListener("click", () => {
		if (!gameExists()) return
		copyText(info.game!.fen(), "FEN")
	})
	pgnButton.addEventListener("click", () => {
		if (!gameExists()) return
		copyText(info.game!.pgn(), "PGN")
	})

	/* ----------------------------- Lichess button ----------------------------- */
	const lichessButton = document.getElementById("cc-lichess-button") as HTMLButtonElement
	lichessButton.addEventListener("click", () => {
		if (!gameExists()) return
		const url = `https://lichess.org/analysis/standard/${info.game!.fen().replaceAll(" ", "_")}`
		const bridge = (window as unknown as {
			ChessCompanionNative?: { openExternal?: (u: string) => void }
		}).ChessCompanionNative
		if (bridge?.openExternal) {
			bridge.openExternal(url)
			return
		}
		window.open(url, "_blank")
	})
}
