# ChessCompanion Android App

Native Android port of `zecarxus/ChessCompanionV1` built automatically via GitHub Actions (`.github/workflows/build-android.yml`).

## PC Feature Parity Matrix

| PC Extension Feature | Mode 1: Chess.com WebView | Mode 2: Screen Overlay |
| --- | --- | --- |
| Chess.com DOM reading (Standard/FEN) | Exact (`chess-board` & `wc-chess-board`, `data-ply`, `.piece.square-XY`) | `MediaProjection` 8×8 delta tracker + `ChessState` (moves, captures, castling, en passant, undo/reset) + FEN input |
| Lichess Cloud Eval API | Native HTTP bridge (`HttpURLConnection`, zero CORS) | Native HTTP (`LichessClient`) |
| Local Stockfish 10 (Single WASM / ASM) | Bundled same-origin via `shouldInterceptRequest` (`/__cc_engine__/`) | Headless offscreen `StockfishEngine` (same-origin WASM/ASM) |
| Multi lines (1–5) & Max depth (1–30 / ∞) | Exact original menu + slider | Exact menu + slider |
| White / Black perspective flip | Exact arrow flip | Flips both arrow overlay and scanner coordinates |
| Arrow opacity scale | Exact relative opacity scaling | Exact relative opacity scaling |
| Draggable popup menu | Touch + mouse drag | Draggable floating `CC` bubble & draggable control panel |
| Hide / Show overlay (`Shift+A`) | Floating `CC` toggle + `Shift+A` | Floating `CC` toggle + `Hide Arrows` button |
| Copy FEN / Copy PGN / Open in Lichess | Native `ClipboardManager` + external browser Intent | Native `ClipboardManager` + external browser Intent |
| Persistent settings | `localStorage` | `SharedPreferences` |
| Desktop Chess.com layout toggle | Floating `PC` / `Mob` toggle button | Runs over native Chess.com / Lichess app |

## Honest Limitation Note
- In **Mode 2 (System Screen Overlay)**, move-delta tracking works from the starting position or a pasted starting FEN without a neural-network piece classifier. If you join an arbitrary unknown mid-game position, paste its FEN once (or use **Mode 1** for exact DOM detection with zero manual setup).
- **iOS** forbids system-wide floating overlays over other apps without jailbreak.

## Getting the APK from GitHub
1. Push/sync this repository to GitHub.
2. Open the **Actions** tab and select **Build Android APK** (runs automatically on push to `main` or `master`, or manually via workflow dispatch).
3. Download the `ChessCompanion-Android-APK` artifact (`app-debug.apk`) and install it on your Android device.
