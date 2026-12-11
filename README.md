# ComfyPaint

A full painting studio for Windows (Electron) in the class of Clip Studio Paint / ibisPaint / Krita — with a **ComfyUI-compatible node-graph API** and a **local LLM assistant** built in. Ships as an NSIS installer and a portable `.exe`.

```
npm install          # install dev dependencies (electron, esbuild, electron-builder)
npm test             # 57 unit/integration tests
npm run build:main   # build main + renderer bundles (esbuild)
npm start            # build and launch the studio
npm run dist         # package: NSIS installer + portable exe (dist/)
```

## Painting features

- **Brush engine** (`src/renderer/brushes.ts`): pen/eraser/fill/gradient/eyedropper/text/rectangle/ellipse/lasso/transform tools, spacing-based stamping, opacity/size response
- **Pen pressure** via Windows Ink pointer events (`pointerType === 'pen'` → `PointerEvent.pressure`), with an editable **pressure curve** and Linear/Soft/Hard presets
- **Stabilizer** (0–95 % positional smoothing)
- **Brush textures** (canvas weave, fibers, seeded noise) with strength control
- **Layers**: alpha lock, clipping masks, **layer groups/folders**, reorder, duplicate, merge down, opacity/blend per layer
- **Raster layer masks** painted in-app, apply/discard, undo/redo aware
- **Symmetry rulers**: vertical / horizontal / quad / **radial (2–24 segments) with per-sector mirroring (mandala)**
- **Filters**: gaussian blur, sharpen, brightness/contrast, hue/saturation, posterize, pixelate, vignette, threshold, seeded noise, flip/rotate
- **Undo/redo** for strokes, layer ops, masks, filters
- **Files**: PNG export, **PSD export and import** (8-bit RGB, PackBits RLE, layer records incl. clipping/hidden flags and raster masks; verified against Pillow), native project save/load

## ComfyUI-compatible API (port 8188)

The app boots a local HTTP/WS server speaking the ComfyUI wire format, so existing ComfyUI clients and scripts can drive the painter:

- `GET /object_info` — node registry (23 classes: LoadImage, PreviewImage, image ops, LLM nodes…)
- `POST /prompt` + `GET /queue`, `/history`, `POST /interrupt` — graph validation (types, links, uploads), topo-sorted execution with a serialized queue and history contract
- `POST /upload`, `GET /view` — binary upload/serve compatible with ComfyUI's storage layout
- `WS /ws` — progress and preview streaming
- `GET /system_stats` — comfyui-shaped stats (`comfyui_version: comfypaint-1.0.0`)

The same engine runs the in-app **node graph editor** (Graph button).

## Local LLM assistant

- Auto-detects **Ollama** (11434), **LM Studio** (1234), **llama.cpp / llamafile** (8080) and other OpenAI-compatible endpoints (8000, 1337) — no configuration needed when a server is already running
- Manual endpoint config in settings; `POST /llm/detect` re-scans
- Can find and **launch a bundled llama-server** with a local GGUF model (`/llm/bundled/find`, `/llm/bundled/launch`)
- HTTP face: `GET /llm/providers`, `POST /llm/chat`

## Packaging

```
npx electron-builder --win nsis portable
```

produces `dist/ComfyPaint Setup <version>.exe` (per-user installer with desktop shortcut) and `dist/ComfyPaint <version>.exe` (portable). Canvas recompositing keeps running while the window is occluded (`backgroundThrottling: false`), so API/automation-driven drawing completes even when the window is covered.

## Repository layout

```
src/main/      Electron main: window, ComfyUI-compatible API server, LLM client, settings store
src/renderer/  Studio UI: canvas engine, tools, brushes, panels, node graph
src/shared/    Pure logic (tested): image ops, PNG lite, PSD, symmetry, pressure curve, textures, validation
tests/         node:test suite (57 tests)
cdp-*.mjs      Dev helpers: drive the app over CDP to verify pen input & occluded compositing
```

## Download

Prebuilt Windows x64 binaries (NSIS installer + portable) are attached to the [v1.0.0 release](https://github.com/zapabob/comfy-paint/releases/tag/v1.0.0). They are not code-signed — SmartScreen shows a warning on first run ("More info → Run anyway").

## Status

MIT licensed. Windows x64 is the supported and verified platform. Cross-building from Windows: macOS targets require a Mac (`electron-builder` refuses on non-macOS hosts), and the Linux AppImage tool wants to execute a Linux `mksquashfs` binary directly — build on Linux/WSL instead. Code signing is not configured.
