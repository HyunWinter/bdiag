#!/usr/bin/env node
/**
 * Release Benchmark Suite & Showcase Sample Renderer
 * Measures real cold-start CLI & warm Wasm latencies across 10/50/200/1,000-node chains
 * and a multi-layer dense DAG, and renders rich visual QA showcase PNGs into `engine/out/qa/`.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { createEngine, RenderError } from "../packages/bdiag-wasm/dist/index.mjs";

const CLI = path.resolve(
  process.platform === "win32" ? "engine/out/bdiag.exe" : "engine/out/bdiag",
);
const SERVER = path.resolve(
  process.platform === "win32" ? "engine/out/bdiag-server.exe" : "engine/out/bdiag-server",
);
const WASM = path.resolve("packages/bdiag-wasm/dist/bdiag.wasm");
const QA_DIR = path.resolve("engine/out/qa");

function makeChainGraph(n) {
  let s = "flowchart TD\n";
  for (let i = 0; i < n - 1; i++) {
    s += `N${i}[Node ${i}] --> N${i + 1}[Node ${i + 1}]\n`;
    if (i % 7 === 0 && i + 3 < n) s += `N${i} -.-> N${i + 3}\n`;
  }
  return s;
}

function makeLayeredDag(layers, width) {
  let s = "flowchart TB\n";
  for (let l = 0; l < layers - 1; l++) {
    for (let w = 0; w < width; w++) {
      const u = `L${l}_${w}`;
      const v1 = `L${l + 1}_${w}`;
      const v2 = `L${l + 1}_${(w + 1) % width}`;
      s += `${u}[${u}] --> ${v1}[${v1}]\n`;
      s += `${u} --> ${v2}\n`;
    }
  }
  return s;
}

const SHOWCASES = [
  {
    name: "01_styled_flowchart_skip",
    from: "mermaid",
    src: `flowchart LR
    classDef primary fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    classDef ok fill:#dcfce7,stroke:#16a34a,color:#14532d
    subgraph Pipeline["Render Pipeline"]
        A[Mermaid<br/>Parser]:::primary --> B{Sugiyama<br/>Layout}
        B -->|routes| C([Vector<br/>Scene IR])
        C --> D[(Storage)]:::ok
        A -.->|skip check| C
    end`,
  },
  {
    name: "02_sequence_full",
    from: "mermaid",
    src: `sequenceDiagram
    autonumber
    actor U as User
    participant G as Gateway
    participant B as bdiag-server
    U->>+G: HTTPS POST /mermaid/svg
    Note over G,B: TLS terminated at proxy
    G->>+B: HTTP/1.1 127.0.0.1
    alt valid syntax
        B-->>-G: 200 image/svg+xml
        G-->>-U: 200 OK
    else syntax error
        B-->>G: 400 Bad Request
    end
    loop every 30s
        U-)G: Heartbeat Ping
    end`,
  },
  {
    name: "03_state_fork_choice",
    from: "mermaid",
    src: `stateDiagram-v2
    state "Validate" as v <<choice>>
    state f <<fork>>
    [*] --> Parse
    Parse --> v
    v --> f : ok
    f --> SVG
    f --> PNG
    SVG --> [*]
    PNG --> [*]`,
  },
  {
    name: "04_gantt_deps",
    from: "mermaid",
    src: `gantt
    title bdiag v0.1.0 Release Schedule
    dateFormat YYYY-MM-DD
    section Core
    Scene IR & Fonts :done, a1, 2026-12-01, 4d
    Sugiyama Router :done, a2, after a1, 5d
    section Backends
    PDF Type0 Writer :active, a3, after a2, 4d
    Release QA Gate :crit, a4, after a3, 2d`,
  },
  {
    name: "05_latex_math_builtin",
    from: "tex",
    src: String.raw`\frac{-b \pm \sqrt{b^2 - 4ac}}{2a} = \sum_{n=1}^{\infty} \frac{\alpha_n}{n^2}`,
  },
];

async function main() {
  fs.mkdirSync(QA_DIR, { recursive: true });
  const engine = await createEngine();

  // Render visual QA showcase PNGs (ZERO --font flag: tests embedded Inter + STIX Two Math Subset!)
  for (const sc of SHOWCASES) {
    const png = engine.renderPng(sc.src, { from: sc.from, scale: 2.0, verifyGeometry: true });
    fs.writeFileSync(path.join(QA_DIR, `${sc.name}.png`), png);
  }

  const cases = [
    { label: "chain_10n", nodes: 10, src: makeChainGraph(10) },
    { label: "chain_50n", nodes: 50, src: makeChainGraph(50) },
    { label: "dag_10x10_100n_180e", nodes: 100, src: makeLayeredDag(10, 10) },
    { label: "chain_200n", nodes: 200, src: makeChainGraph(200) },
    { label: "chain_1000n", nodes: 1000, src: makeChainGraph(1000) },
  ];

  const benchRows = [];
  for (const c of cases) {
    engine.renderSvg(c.src); // warm up
    const iters = c.nodes >= 1000 ? 3 : 10;
    const t0 = performance.now();
    let svgBytes = 0;
    for (let i = 0; i < iters; i++) svgBytes = engine.renderSvg(c.src).length;
    const wasmSvgMs = (performance.now() - t0) / iters;

    let wasmPng1x = null;
    try {
      const tp0 = performance.now();
      const pngIters = c.nodes >= 100 ? 1 : 3;
      for (let i = 0; i < pngIters; i++) engine.renderPng(c.src, { scale: 1.0 });
      wasmPng1x = Number(((performance.now() - tp0) / pngIters).toFixed(2));
    } catch (err) {
      wasmPng1x = err instanceof RenderError ? `limit(${err.code}): ${err.message}` : String(err);
    }

    const tc0 = performance.now();
    execFileSync(CLI, ["--format", "svg"], { input: Buffer.from(c.src, "utf8") });
    const cliColdMs = performance.now() - tc0;

    benchRows.push({
      case: c.label,
      nodes: c.nodes,
      svg_bytes: svgBytes,
      wasm_svg_ms: Number(wasmSvgMs.toFixed(2)),
      wasm_png_1x_ms: wasmPng1x,
      cli_cold_svg_ms: Number(cliColdMs.toFixed(2)),
    });
  }

  const wasmRaw = fs.readFileSync(WASM);
  const wasmGz = zlib.gzipSync(wasmRaw, { level: 9 });
  const wasmBr = zlib.brotliCompressSync(wasmRaw);

  console.log(
    JSON.stringify(
      {
        artifacts: {
          cli_bytes: fs.statSync(CLI).size,
          server_bytes: fs.statSync(SERVER).size,
          wasm_raw_bytes: wasmRaw.length,
          wasm_gzip9_bytes: wasmGz.length,
          wasm_brotli_bytes: wasmBr.length,
        },
        benchmarks: benchRows,
        qa_samples: SHOWCASES.map((s) => `engine/out/qa/${s.name}.png`),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
