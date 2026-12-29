#!/usr/bin/env node
/**
 * Strict End-to-End Cross-Target Verification for Blood Diagram Engine:
 *   - Verifies Wasm zero-import gate (imports.length === 0)
 *   - Measures Native CLI & Wasm binary + gzip sizes
 *   - Renders ALL 8 diagram types (7 MVP Mermaid kinds + LaTeX Math) across ALL 4 formats
 *     (SVG, PNG, PDF, ANSI) = 32/32 Native CLI vs Wasm32 BIT-EXACT SHA-256 identity checks!
 *   - Enforces `--verify-geometry` on ALL 8 diagrams (0 violations!)
 *   - Validates SVG well-formedness, PNG 8-byte signature + IHDR/IDAT/IEND chunks,
 *     PDF %PDF-1.7 + %%EOF + /Type0 + /ToUnicode + zero `(??` corruption, and ANSI non-empty output.
 *   - By default writes nothing into the repo (uses OS tmpdir); pass `--save-samples` to update `engine/out/samples/`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const CLI_PATH = path.resolve(
  process.platform === "win32" ? "engine/out/bdiag.exe" : "engine/out/bdiag",
);
const WASM_PATH = path.resolve("engine/out/bdiag.opt.wasm");
const PRETENDARD_WOFF2 = path.resolve("assets/fonts/Pretendard-Regular.subset.woff2");

const SAMPLES = [
  {
    name: "flowchart_cjk_subgraph",
    dsl: 0,
    from: "auto",
    src: "flowchart LR\n" +
      '    subgraph Core["\uCF54\uC5B4 \uC5D4\uC9C4"]\n' +
      "        A[\uC785\uB825 DSL] --> B{\uB808\uC774\uC544\uC6C3}\n" +
      "        B -->|\uC131\uACF5| C([Scene IR])\n" +
      "    end\n" +
      "    C -.-> D((PNG \uCD9C\uB825))\n",
    font: PRETENDARD_WOFF2,
    expectText: "\uCF54\uC5B4 \uC5D4\uC9C4",
  },
  {
    name: "sequence",
    dsl: 1,
    from: "mermaid",
    src: `sequenceDiagram
    participant C as Client
    participant S as Server
    C->>+S: GET /mermaid/svg
    S-->>-C: 200 OK
`,
    font: null,
    expectText: "200 OK",
  },
  {
    name: "state",
    dsl: 1,
    from: "mermaid",
    src: `stateDiagram-v2
    [*] --> Idle
    Idle --> Running : start
    Running --> [*]
`,
    font: null,
    expectText: "Running",
  },
  {
    name: "class",
    dsl: 1,
    from: "mermaid",
    src: `classDiagram
    class Engine {
        <<interface>>
        +List~int~ items
        +render()
    }
    Engine "1" *-- "many" Scene : owns
`,
    font: null,
    expectText: "Engine",
  },
  {
    name: "er",
    dsl: 1,
    from: "mermaid",
    src: `erDiagram
    USER ||--o{ ORDER : places
    USER {
        int id PK
        string name
    }
`,
    font: null,
    expectText: "ORDER",
  },
  {
    name: "gantt",
    dsl: 1,
    from: "mermaid",
    src: `gantt
    title MVP Schedule
    dateFormat YYYY-MM-DD
    section Core
    Parser :p1, 2026-01-01, 5d
    Layout :after p1, 7d
`,
    font: null,
    expectText: "MVP Schedule",
  },
  {
    name: "pie",
    dsl: 1,
    from: "mermaid",
    src: `pie showData
    title Language Share
    "Blood" : 75.5
    "Other" : 24.5
`,
    font: null,
    expectText: "Blood [75.5]",
  },
  {
    name: "latex_math",
    dsl: 2,
    from: "tex",
    src: String.raw`\frac{a+b}{c^2} = \sqrt{x}`,
    font: null,
    expectText: "=",
  },
];

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function assertValidPng(buf, label) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.length > 64 && buf.subarray(0, 8).equals(sig), `${label}: invalid 8-byte PNG signature`);
  assert.equal(buf.subarray(12, 16).toString("latin1"), "IHDR", `${label}: missing IHDR`);
  assert.ok(buf.includes(Buffer.from("IDAT", "latin1")), `${label}: missing IDAT`);
  assert.ok(buf.includes(Buffer.from("IEND", "latin1")), `${label}: missing IEND`);
}

function assertValidPdf(buf, label) {
  const latin = buf.toString("latin1");
  assert.ok(latin.startsWith("%PDF-1.7\n"), `${label}: missing %PDF-1.7`);
  assert.ok(latin.trimEnd().endsWith("%%EOF"), `${label}: missing %%EOF`);
  assert.ok(latin.includes("/Subtype /Type0"), `${label}: missing /Type0 font`);
  assert.ok(latin.includes("/ToUnicode"), `${label}: missing /ToUnicode CMap`);
  // Decompress Flate content streams and ensure zero `(??` fallback corruption
  const re = /<<([\s\S]*?\/FlateDecode[\s\S]*?)>>\s*stream\r?\n/g;
  let m;
  let contentStreams = 0;
  while ((m = re.exec(latin)) !== null) {
    const dict = m[1];
    const lm = /\/Length\s+(\d+)/.exec(dict);
    assert.ok(lm, `${label}: missing /Length`);
    const slen = Number(lm[1]);
    const start = m.index + m[0].length;
    const raw = zlib.inflateSync(buf.subarray(start, start + slen));
    if (!raw.includes(Buffer.from("begincmap")) && !dict.includes("/Length1")) {
      contentStreams++;
      const txt = raw.toString("latin1");
      assert.ok(!/\(\?\?/.test(txt), `${label}: PDF content stream contains broken (?? fallback text!`);
    }
  }
  assert.ok(contentStreams >= 1, `${label}: no PDF content stream found`);
}

function callWasmRender(inst, srcStr, fontBuf, dsl, fmt, flags, scaleX10) {
  const e = inst.exports;
  const srcBytes = Buffer.from(srcStr, "utf8");
  const srcPtr = e.blood_alloc(srcBytes.length, 16) >>> 0;
  assert.ok(srcPtr !== 0, "Wasm OOM allocating source");
  new Uint8Array(e.memory.buffer, srcPtr, srcBytes.length).set(srcBytes);

  let fontPtr = 0;
  if (fontBuf && fontBuf.length > 0) {
    fontPtr = e.blood_alloc(fontBuf.length, 16) >>> 0;
    assert.ok(fontPtr !== 0, "Wasm OOM allocating font");
    new Uint8Array(e.memory.buffer, fontPtr, fontBuf.length).set(fontBuf);
  }

  let cap = 512 * 1024;
  let outPtr = e.blood_alloc(cap, 16) >>> 0;
  assert.ok(outPtr !== 0, "Wasm OOM allocating out");
  let rc = e.bdiag_render_into(
    srcPtr,
    srcBytes.length,
    fontPtr,
    fontBuf ? fontBuf.length : 0,
    dsl,
    fmt,
    flags,
    scaleX10,
    outPtr,
    cap,
  );

  if (rc <= -1000000) {
    const needed = -(rc + 1000000);
    e.blood_free(outPtr, cap);
    cap = needed + 64;
    outPtr = e.blood_alloc(cap, 16) >>> 0;
    assert.ok(outPtr !== 0, "Wasm OOM resizing out");
    rc = e.bdiag_render_into(
      srcPtr,
      srcBytes.length,
      fontPtr,
      fontBuf ? fontBuf.length : 0,
      dsl,
      fmt,
      flags,
      scaleX10,
      outPtr,
      cap,
    );
  }

  let out = null;
  if (rc >= 0) {
    out = Buffer.from(new Uint8Array(e.memory.buffer, outPtr, rc));
  }
  e.blood_free(outPtr, cap);
  if (fontPtr) e.blood_free(fontPtr, fontBuf.length);
  e.blood_free(srcPtr, srcBytes.length);

  if (rc < 0) throw new Error(`Wasm bdiag_render_into failed with code ${rc}`);
  return out;
}

function main() {
  const saveSamples = process.argv.includes("--save-samples");
  const wasmRaw = fs.readFileSync(WASM_PATH);
  const wasmGz = zlib.gzipSync(wasmRaw, { level: 9 });
  const cliStat = fs.statSync(CLI_PATH);

  const mod = new WebAssembly.Module(wasmRaw);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    console.error("FAIL: non-zero Wasm imports:", imports);
    process.exit(1);
  }

  const tInst0 = performance.now();
  const inst = new WebAssembly.Instance(mod, {});
  if (typeof inst.exports.__wasm_call_ctors === "function") inst.exports.__wasm_call_ctors();
  const instMs = performance.now() - tInst0;

  const formats = [
    { name: "svg", code: 0 },
    { name: "png", code: 1 },
    { name: "pdf", code: 2 },
    { name: "ansi", code: 3 },
  ];

  const outDir = saveSamples ? path.resolve("engine/out/samples") : fs.mkdtempSync(path.join(os.tmpdir(), "bdiag-e2e-"));
  if (saveSamples) fs.mkdirSync(outDir, { recursive: true });

  let totalChecks = 0;
  let mismatches = 0;
  const rows = [];

  try {
    for (const s of SAMPLES) {
      const fontBuf = s.font && fs.existsSync(s.font) ? fs.readFileSync(s.font) : Buffer.alloc(0);
      for (const f of formats) {
        const cliArgs = ["--from", s.from, "--format", f.name, "--scale", "1.0", "--verify-geometry"];
        if (s.font && fs.existsSync(s.font)) {
          cliArgs.push("--font", s.font);
        }
        const tCli0 = performance.now();
        const cliOut = execFileSync(CLI_PATH, cliArgs, { input: s.src, maxBuffer: 16 * 1024 * 1024 });
        const cliMs = performance.now() - tCli0;

        const flags = 2; // verify_geometry = true on EVERY diagram!
        const tWasm0 = performance.now();
        const wasmOut = callWasmRender(inst, s.src, fontBuf, s.dsl, f.code, flags, 10);
        const wasmMs = performance.now() - tWasm0;

        // Deep content validation per format
        const label = `${s.name}.${f.name}`;
        if (f.name === "svg") {
          const str = cliOut.toString("utf8");
          assert.ok(str.startsWith("<svg ") && str.trimEnd().endsWith("</svg>"), `${label}: malformed SVG`);
          assert.ok(!str.includes("NaN") && !str.includes("Infinity"), `${label}: NaN/Infinity in SVG`);
          assert.ok(str.includes(s.expectText), `${label}: missing expected text '${s.expectText}'`);
        } else if (f.name === "png") {
          assertValidPng(cliOut, label);
        } else if (f.name === "pdf") {
          assertValidPdf(cliOut, label);
        } else if (f.name === "ansi") {
          const str = cliOut.toString("utf8");
          assert.ok(str.trim().length > 0, `${label}: empty ANSI output`);
          assert.ok(str.includes(s.expectText), `${label}: missing expected text '${s.expectText}' in ANSI`);
        }

        const cliHash = sha256(cliOut);
        const wasmHash = sha256(wasmOut);
        const exact = cliHash === wasmHash;
        totalChecks++;
        if (!exact) mismatches++;

        if (saveSamples && (s.name === "flowchart_hangul_subgraph" || s.name === "latex_math" || f.code <= 1)) {
          fs.writeFileSync(path.join(outDir, `${s.name}.${f.name}`), cliOut);
        }

        rows.push({
          sample: s.name,
          format: f.name,
          bytes: cliOut.length,
          cli_ms: Number(cliMs.toFixed(2)),
          wasm_ms: Number(wasmMs.toFixed(2)),
          sha256_prefix: cliHash.slice(0, 12),
          bit_exact: exact,
        });
      }
    }
  } finally {
    if (!saveSamples) fs.rmSync(outDir, { recursive: true, force: true });
  }

  const report = {
    cli_binary_bytes: cliStat.size,
    wasm_raw_bytes: wasmRaw.length,
    wasm_gzip9_bytes: wasmGz.length,
    wasm_import_count: imports.length,
    wasm_instantiate_ms: Number(instMs.toFixed(2)),
    total_cross_target_checks: totalChecks,
    mismatches,
    results: rows,
  };
  console.log(JSON.stringify(report, null, 2));
  if (mismatches > 0) {
    console.error(`FAIL: ${mismatches} cross-target mismatches!`);
    process.exit(1);
  }
}

main();
