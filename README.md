# bdiag

Mermaid and LaTeX math renderer written in [Blood](https://github.com/anomalyco/blood) (`v0.0.25`). Ships as a single native binary or a zero-import WebAssembly module.

## Overview

| Area | Details |
|---|---|
| Diagrams | Mermaid (`flowchart`, `graph`, `sequenceDiagram`, `stateDiagram`, `classDiagram`, `erDiagram`, `gantt`, `pie`) and LaTeX math (`--from tex`) |
| Outputs | SVG, PNG (`1x` to `4x`), PDF, ANSI |
| Fonts | Inter (Latin) and STIX Two Math (subset) built in. Pass `.ttf`, `.otf`, `.woff`, or `.woff2` via `--font` or `engine.registerFont(bytes)` for other scripts such as CJK in PNG, PDF, or `--outline-text` |
| Interfaces | Native CLI, WebAssembly (`@bdiag/wasm`), Vite plugin, Kroki-compatible HTTP server |

## Requirements

| Dependency | Version or Notes |
|---|---|
| Blood | `0.0.25` |
| LLVM | `clang` and `lld` (`wasm-ld` for WebAssembly) |
| Binaryen | `wasm-opt` |
| Node.js | `22` or later (for `@bdiag/wasm` package) |

## Usage

### CLI

```sh
# Render Mermaid to SVG
bdiag diagram.mmd -o out.svg
printf 'flowchart LR\n  A[Start] --> B[Done]\n' | bdiag -o out.svg

# Render PNG (1x to 4x) and PDF
bdiag diagram.mmd -f png --scale 2 -o out.png
bdiag diagram.mmd -f pdf -o out.pdf

# Render LaTeX math to PDF
printf '\frac{-b \pm \sqrt{b^2 - 4ac}}{2a}' | bdiag --from tex -f pdf -o eq.pdf

# Render terminal ANSI output
bdiag diagram.mmd -f ansi

# Process a directory or Markdown code blocks
bdiag --batch ./diagrams --out-dir ./out -f svg
bdiag doc.md --markdown -o doc.out.md
```

### WebAssembly (`@bdiag/wasm`)

```js
import { createEngine } from "@bdiag/wasm";

const engine = await createEngine();
const svg = engine.renderSvg("flowchart LR\n  A --> B");
const png = engine.renderPng('pie\n  "A" : 70\n  "B" : 30', { scale: 2 });
const pdf = engine.renderPdf("\\frac{a+b}{c^2} = \\sqrt{x}", { from: "tex" });
```

Vite plugin:

```js
import { bdiagPlugin } from "@bdiag/wasm/vite";

export default { plugins: [bdiagPlugin()] };
```

### HTTP Server (Kroki API)

```sh
bdiag-server --port 8000
curl -X POST http://127.0.0.1:8000/mermaid/svg --data-binary @diagram.mmd
```

The server binds `127.0.0.1` only. Place [deploy/Caddyfile](./deploy/Caddyfile) or [deploy/nginx.conf](./deploy/nginx.conf) in front for TLS.

## Build and Test

```sh
cd engine
blood check --frozen
blood lint
blood test

blood build bdiag_cli.main -o out/bdiag --release --opt z
blood build bdiag_server.main -o out/bdiag-server --release --opt z
blood build bdiag_wasm.root -o out/bdiag.wasm --emit cdylib --target wasm32-unknown-unknown --release --opt z
wasm-opt -Oz --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
  out/bdiag.wasm -o ../packages/bdiag-wasm/dist/bdiag.wasm
```

## Structure

| Path | Description |
|---|---|
| `engine/core/` | Parser, layout, and SVG, PNG, PDF, and ANSI renderers |
| `engine/cli/` | Native CLI entry point |
| `engine/server/` | Kroki-compatible HTTP server |
| `engine/wasm/` | Zero-import WebAssembly entry point |
| `packages/bdiag-wasm/` | JavaScript wrapper and Vite plugin (`@bdiag/wasm`) |
| `deploy/` | Reverse proxy configs for Caddy and nginx |

## License

[MIT](./LICENSE). See [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).
