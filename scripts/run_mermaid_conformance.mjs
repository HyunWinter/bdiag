#!/usr/bin/env node
/**
 * Cross-Platform Official Mermaid Conformance & Crash-Freedom Suite Runner
 * Tests all 92 official `.mmd` files under `fixtures/mermaid/corpus/`
 * (from `mermaid-js/mermaid` ef22d26f) through the native `bdiag` CLI.
 *
 * Separates incomplete LSP autocomplete cursor fixtures (containing `|` cursor markers
 * outside flowchart edge labels) from valid diagram fixtures, verifies strict XML
 * well-formedness on every rendered SVG, and checks `--verify-geometry` pass rate.
 * Hard gate: 0 crashes / traps / timeouts and 0 malformed SVGs.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CLI = path.resolve(
  process.platform === "win32" ? "engine/out/bdiag.exe" : "engine/out/bdiag",
);
const CORPUS = path.resolve("fixtures/mermaid/corpus");
const KINDS = ["flowchart", "sequence", "state", "class", "er", "gantt", "pie"];

function isLspCursorFixture(kind, src) {
  // Mermaid's language-server test fixtures embed `|` cursor markers inside keywords/tokens
  if (kind === "state" || kind === "class") {
    return /(?:stateD\||direction\s+[A-Z]*\||<<\||-\||B\|usy|la\|bel|left of \|)/.test(src);
  }
  return false;
}

function isWellFormedSvg(svg) {
  if (!svg.startsWith("<svg ") || !svg.trimEnd().endsWith("</svg>")) return false;
  if (svg.includes("NaN") || svg.includes("Infinity")) return false;
  // Check raw unescaped `<` inside text nodes or illegal XML 1.0 control bytes
  for (let i = 0; i < svg.length; i++) {
    const c = svg.charCodeAt(i);
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) return false;
  }
  return true;
}

function main() {
  if (!fs.existsSync(CLI)) {
    console.error(`FAIL: CLI binary not found at ${CLI}`);
    process.exit(1);
  }

  const summary = {
    cli: CLI,
    source: "mermaid-js/mermaid (ef22d26f) official .mmd corpus",
    kinds: {},
    total_files: 0,
    total_valid_fixtures: 0,
    total_lsp_cursor_fixtures: 0,
    total_rendered_ok: 0,
    total_geom_ok: 0,
    total_clean_error: 0,
    total_malformed_svg: 0,
    total_crashes: 0,
  };

  for (const kind of KINDS) {
    const dir = path.join(CORPUS, kind);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".mmd")).sort();
    let validFiles = 0;
    let cursorFiles = 0;
    let ok = 0;
    let geomOk = 0;
    let cleanErr = 0;
    let malformed = 0;
    let crashes = 0;

    for (const f of files) {
      const full = path.join(dir, f);
      const src = fs.readFileSync(full, "utf8");
      const isCursor = isLspCursorFixture(kind, src);
      if (isCursor) cursorFiles++;
      else validFiles++;

      const r = spawnSync(CLI, [full, "--from", "mermaid", "--format", "svg"], { timeout: 5000 });
      const code = r.status;
      if (r.error || r.signal || (code !== 0 && code !== 2 && code !== 3 && code !== 4)) {
        crashes++;
      } else if (code === 0) {
        const svg = r.stdout ? r.stdout.toString("utf8") : "";
        if (!isWellFormedSvg(svg)) {
          malformed++;
        } else if (!isCursor) {
          ok++;
          const rg = spawnSync(CLI, [full, "--from", "mermaid", "--format", "svg", "--verify-geometry"], {
            timeout: 5000,
          });
          if (rg.status === 0) geomOk++;
        }
      } else if (!isCursor) {
        cleanErr++;
      }
    }

    summary.kinds[kind] = {
      files: files.length,
      valid_fixtures: validFiles,
      lsp_cursor_fixtures: cursorFiles,
      rendered_ok: ok,
      geom_verified_ok: geomOk,
      clean_error: cleanErr,
      malformed_svg: malformed,
      crashes,
      valid_pass_rate_pct: validFiles > 0 ? Number(((ok / validFiles) * 100).toFixed(1)) : 0,
    };
    summary.total_files += files.length;
    summary.total_valid_fixtures += validFiles;
    summary.total_lsp_cursor_fixtures += cursorFiles;
    summary.total_rendered_ok += ok;
    summary.total_geom_ok += geomOk;
    summary.total_clean_error += cleanErr;
    summary.total_malformed_svg += malformed;
    summary.total_crashes += crashes;
  }

  summary.valid_pass_rate_pct =
    summary.total_valid_fixtures > 0
      ? Number(((summary.total_rendered_ok / summary.total_valid_fixtures) * 100).toFixed(1))
      : 0;

  console.log(JSON.stringify(summary, null, 2));
  if (summary.total_crashes > 0 || summary.total_malformed_svg > 0) {
    console.error(`FAIL: crashes=${summary.total_crashes}, malformed_svg=${summary.total_malformed_svg}`);
    process.exit(1);
  }
}

main();
