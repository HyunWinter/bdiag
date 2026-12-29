#!/usr/bin/env node
/**
 * Strict Live End-to-End Integration Test for CLI & Local Kroki HTTP/1.1 Server:
 *   1. Native CLI: --version, --list-diagrams, --markdown (preserving surrounding text),
 *      --batch (verifying valid SVG contents), strict error codes on missing file,
 *      invalid --scale NaN, invalid UTF-8, stdin > 2 MiB, and missing Hangul PNG font (rc=4).
 *   2. Live Local Kroki HTTP/1.1 Server (`bdiag-server`):
 *      - GET /health -> 200 JSON
 *      - GET /mermaid/svg/<zlib+base64url> -> 200 image/svg+xml + CSP: sandbox
 *      - POST /mermaid/png -> 200 valid 8-byte PNG + IHDR/IDAT/IEND
 *      - POST / (application/json) -> 200 valid PDF 1.7
 *      - POST /mermaid/svg with Transfer-Encoding: chunked -> 200 valid SVG
 *      - Slowloris resilience: stalled TCP client does NOT block concurrent GET /health
 *      - Security errors: bad Content-Length -> 400, duplicate conflicting CL -> 400,
 *        oversized Content-Length -> 413, unknown route -> 404
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawn, spawnSync } from "node:child_process";

const CLI = path.resolve(
  process.platform === "win32" ? "engine/out/bdiag.exe" : "engine/out/bdiag",
);
const SERVER = path.resolve(
  process.platform === "win32" ? "engine/out/bdiag-server.exe" : "engine/out/bdiag-server",
);

function toBase64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sendRawTcp(port, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(payload);
    });
    const chunks = [];
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
    sock.setTimeout(5000, () => {
      sock.destroy(new Error("TCP request timed out"));
    });
  });
}

async function waitForHealth(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.status === 200) return res;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 75));
  }
  throw new Error("Server did not start in time");
}

function buildExponentialCompositeBombTtf() {
  // Craft a minimal valid TrueType font (~2 KB) where GID 1..7 are composite glyphs each referencing
  // GID (g+1) 32 times (32^7 = 34 billion component visits without MAX_COMPOSITE_VISITS guard!).
  const numGlyphs = 10;
  const makeU16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xffff, 0); return b; };
  const makeI16 = (v) => { const b = Buffer.alloc(2); b.writeInt16BE(v, 0); return b; };
  const makeU32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0, 0); return b; };

  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(1000, 18); // unitsPerEm
  head.writeInt16BE(1, 50);     // indexToLocFormat = 1 (32-bit offsets)

  const hhea = Buffer.alloc(36);
  hhea.writeUInt32BE(0x00010000, 0);
  hhea.writeInt16BE(800, 4);    // ascender
  hhea.writeInt16BE(-200, 6);   // descender
  hhea.writeUInt16BE(1, 34);    // numberOfHMetrics

  const maxp = Buffer.alloc(6);
  maxp.writeUInt32BE(0x00005000, 0);
  maxp.writeUInt16BE(numGlyphs, 4);

  const hmtx = Buffer.concat([makeU16(600), makeI16(0)]);

  // cmap Format 4 mapping U+0041 ('A') -> GID 1
  const segCount = 2;
  const cmapSub = Buffer.concat([
    makeU16(4), makeU16(32), makeU16(0),
    makeU16(segCount * 2), makeU16(4), makeU16(1), makeU16(0),
    makeU16(0x0041), makeU16(0xffff), // endCode
    makeU16(0),                        // reservedPad
    makeU16(0x0041), makeU16(0xffff), // startCode
    makeI16(1 - 0x0041), makeI16(1),  // idDelta
    makeU16(0), makeU16(0),           // idRangeOffset
  ]);
  const cmap = Buffer.concat([
    makeU16(0), makeU16(1),
    makeU16(3), makeU16(1), makeU32(12),
    cmapSub,
  ]);

  const glyfChunks = [];
  const offsets = [0];
  let curOff = 0;
  for (let gid = 0; gid < numGlyphs; gid++) {
    if (gid >= 1 && gid <= 7) {
      const parts = [makeI16(-1), makeI16(0), makeI16(0), makeI16(500), makeI16(500)];
      for (let c = 0; c < 32; c++) {
        const flags = c < 31 ? 0x0022 : 0x0002; // ARGS_ARE_XY_VALUES | (MORE_COMPONENTS if c < 31)
        parts.push(makeU16(flags), makeU16(gid + 1), Buffer.from([0, 0]));
      }
      const gbuf = Buffer.concat(parts);
      const pad = (4 - (gbuf.length % 4)) % 4;
      const padded = pad ? Buffer.concat([gbuf, Buffer.alloc(pad)]) : gbuf;
      glyfChunks.push(padded);
      curOff += padded.length;
    }
    offsets.push(curOff);
  }
  const glyf = Buffer.concat(glyfChunks);
  const loca = Buffer.concat(offsets.map(makeU32));

  const tables = [
    ["cmap", cmap],
    ["glyf", glyf],
    ["head", head],
    ["hhea", hhea],
    ["hmtx", hmtx],
    ["loca", loca],
    ["maxp", maxp],
  ];
  const header = Buffer.alloc(12 + tables.length * 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(tables.length, 4);
  let dataOff = header.length;
  const bodies = [];
  tables.forEach(([tag, buf], idx) => {
    const rec = 12 + idx * 16;
    header.write(tag, rec, 4, "ascii");
    header.writeUInt32BE(0, rec + 4);
    header.writeUInt32BE(dataOff, rec + 8);
    header.writeUInt32BE(buf.length, rec + 12);
    const pad = (4 - (buf.length % 4)) % 4;
    const padded = pad ? Buffer.concat([buf, Buffer.alloc(pad)]) : buf;
    bodies.push(padded);
    dataOff += padded.length;
  });
  return Buffer.concat([header, ...bodies]);
}

async function main() {
  // 1. CLI --version & --list-diagrams
  const ver = execFileSync(CLI, ["--version"], { encoding: "utf8" }).trim();
  assert.equal(ver, "bdiag 0.1.0");
  const list = execFileSync(CLI, ["--list-diagrams"], { encoding: "utf8" });
  assert.ok(list.includes("flowchart") && list.includes("tex"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bdiag-e2e-"));
  try {
    // 2. CLI --markdown inline SVG conversion (preserving surrounding text & unclosed fence)
    const mdIn = path.join(tmpDir, "doc.md");
    const mdOut = path.join(tmpDir, "doc.out.md");
    fs.writeFileSync(
      mdIn,
      "# Demo\n\nIntro line.\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n```tex\n\\frac{1}{2}\n```\n\nOutro line.\n",
      "utf8",
    );
    const mdMeta = execFileSync(CLI, [mdIn, "--markdown", "--verify-geometry", "-o", mdOut, "--json"], {
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(mdMeta), { markdown_diagrams: 2 });
    const renderedMd = fs.readFileSync(mdOut, "utf8");
    assert.equal((renderedMd.match(/<svg /g) || []).length, 2);
    assert.equal((renderedMd.match(/<\/svg>/g) || []).length, 2);
    assert.ok(renderedMd.includes("# Demo") && renderedMd.includes("Outro line."));

    // 3. CLI --batch + --out-dir + --json (verifying actual SVG contents!)
    const batchIn = path.join(tmpDir, "batch-in");
    const batchOut = path.join(tmpDir, "batch-out");
    fs.mkdirSync(batchIn);
    fs.writeFileSync(path.join(batchIn, "a.mmd"), "flowchart TD\n A --> B\n");
    fs.writeFileSync(path.join(batchIn, "b.tex"), "\\sqrt{x^2 + y^2}\n");
    const bMeta = execFileSync(CLI, ["--batch", batchIn, "--out-dir", batchOut, "--format", "svg", "--json"], {
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(bMeta), { batch_rendered: 2, format: "svg" });
    const aSvg = fs.readFileSync(path.join(batchOut, "a.svg"), "utf8");
    const bSvg = fs.readFileSync(path.join(batchOut, "b.svg"), "utf8");
    assert.ok(aSvg.startsWith("<svg ") && aSvg.trimEnd().endsWith("</svg>"));
    assert.ok(bSvg.startsWith("<svg ") && bSvg.trimEnd().endsWith("</svg>"));

    // 4. CLI clean error handling (no raw `blood failure:` leaks!)
    const rMissing = spawnSync(CLI, [path.join(tmpDir, "does-not-exist.mmd")], { encoding: "utf8" });
    assert.equal(rMissing.status, 1);
    assert.ok(!rMissing.stderr.includes("blood failure:"), `raw Blood exception leaked: ${rMissing.stderr}`);

    const rBadScale = spawnSync(CLI, ["--scale", "NaN"], { input: "flowchart LR\n A-->B", encoding: "utf8" });
    assert.equal(rBadScale.status, 2);

    const badUtf8File = path.join(tmpDir, "bad.mmd");
    fs.writeFileSync(badUtf8File, Buffer.from([0xff, 0xfe, 0x80]));
    const rBadUtf8 = spawnSync(CLI, [badUtf8File], { encoding: "utf8" });
    assert.equal(rBadUtf8.status, 2);
    assert.ok(!rBadUtf8.stderr.includes("blood failure:"));

    const bigBuf = Buffer.alloc(2 * 1024 * 1024 + 1024, 65);
    const rBigStdin = spawnSync(CLI, ["-"], { input: bigBuf, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    assert.equal(rBigStdin.status, 3, `expected exit 3 for >2MiB stdin, got ${rBigStdin.status}: ${rBigStdin.stderr}`);
    assert.ok(!rBigStdin.stderr.includes("blood failure:"));

    const rCjkNoFont = spawnSync(CLI, ["--format", "png"], {
      input: "flowchart LR\n A[\uAC00\uB098] --> B[\uB2E4\uB77C]",
      encoding: "utf8",
    });
    assert.equal(rCjkNoFont.status, 4, "expected FontError (rc=4) for CJK PNG without outline font");

    // 4b. UTF-8 BOM Mermaid input must parse cleanly
    const rBom = spawnSync(CLI, ["--format", "svg"], {
      input: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("flowchart LR\n  A[BOM] --> B[OK]\n", "utf8")]),
      encoding: "utf8",
    });
    assert.equal(rBom.status, 0, `UTF-8 BOM Mermaid failed: ${rBom.stderr}`);
    assert.ok(rBom.stdout.startsWith("<svg ") && rBom.stdout.includes("BOM"));

    // 4c. Exponential empty-composite-glyph TTF bomb (32^7 visits) must terminate quickly (<1s) without hanging!
    const bombTtfPath = path.join(tmpDir, "composite_bomb.ttf");
    fs.writeFileSync(bombTtfPath, buildExponentialCompositeBombTtf());
    const t0Bomb = Date.now();
    const rBomb = spawnSync(CLI, ["--format", "png", "--font", bombTtfPath], {
      input: "flowchart LR\n  A[AAA] --> B[AAA]\n",
      encoding: "utf8",
      timeout: 3000,
    });
    const bombElapsedMs = Date.now() - t0Bomb;
    assert.ok(rBomb.signal === null && bombElapsedMs < 1500, `composite TTF bomb hung (${bombElapsedMs} ms, signal=${rBomb.signal})`);

    // 4d. SVG strips XML 1.0 forbidden non-characters U+FFFE / U+FFFF & control chars have zero advance width
    const rCleanCtrl = spawnSync(CLI, ["--format", "svg"], {
      input: "flowchart LR\n  A[okend] --> B[clean]\n",
      encoding: "utf8",
    });
    const rNonChar = spawnSync(CLI, ["--format", "svg"], {
      input: "flowchart LR\n  A[ok\x01\x02\x07\ufffe\uffffend] --> B[clean]\n",
      encoding: "utf8",
    });
    assert.equal(rNonChar.status, 0);
    assert.equal(rNonChar.stdout, rCleanCtrl.stdout, "control/nonchar bytes altered SVG output or leaked");

    // 4e. Pie quoted colon label ("HTTP:80" : 60) & clean decimal formatting (19.2 != 19.199999)
    const rPieColon = spawnSync(CLI, ["--format", "svg"], {
      input: 'pie showData\n  "HTTP:80" : 60\n  "WebKit" : 19.2\n',
      encoding: "utf8",
    });
    assert.equal(rPieColon.status, 0, `Pie quoted colon failed: ${rPieColon.stderr}`);
    assert.ok(rPieColon.stdout.includes("HTTP:80") && rPieColon.stdout.includes("[19.2]") && !rPieColon.stdout.includes("19.199999"));

    // 4f. Flowchart trailing junk after unquoted node fails strictly (rc=2, no silent truncation)
    const rTrailingJunk = spawnSync(CLI, ["--format", "svg"], {
      input: "flowchart LR\n  A[foo ]]>] --> B[OK]\n",
      encoding: "utf8",
    });
    assert.equal(rTrailingJunk.status, 2, `expected exit 2 for trailing junk, got ${rTrailingJunk.status}`);

    // 5. Live Concurrent Kroki HTTP Server E2E (20 requests)
    const port = 18766;
    const srv = spawn(SERVER, ["--port", String(port), "--max-requests", "20"], { stdio: "pipe" });
    let slowSock = null;
    try {
      // Req 1: GET /health
      const r1 = await waitForHealth(port);
      const j1 = await r1.json();
      assert.equal(j1.status, "ok");

      // Req 2: Open a STALLED Slowloris socket (partial headers, never finishes)
      slowSock = net.createConnection({ host: "127.0.0.1", port });
      await new Promise((res, rej) => {
        slowSock.once("connect", () => {
          slowSock.write("POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\n");
          res();
        });
        slowSock.once("error", rej);
      });

      // Req 3 (CONCURRENT while Slowloris is stalled!): GET /mermaid/svg/<zlib+base64url>
      const encoded = toBase64Url(zlib.deflateSync(Buffer.from("flowchart LR\n  A[Kroki] --> B[Blood]", "utf8")));
      const r3 = await fetch(`http://127.0.0.1:${port}/mermaid/svg/${encoded}`);
      assert.equal(r3.status, 200);
      assert.ok((r3.headers.get("content-type") || "").startsWith("image/svg+xml"));
      assert.equal(r3.headers.get("content-security-policy"), "sandbox");
      const svg3 = await r3.text();
      assert.ok(svg3.startsWith("<svg ") && svg3.includes("Kroki"));

      // Req 4: POST /mermaid/png (full 8-byte PNG + IHDR/IDAT/IEND check)
      const r4 = await fetch(`http://127.0.0.1:${port}/mermaid/png`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: 'pie\n "Blood" : 80\n "Other" : 20\n',
      });
      assert.equal(r4.status, 200);
      const png4 = Buffer.from(await r4.arrayBuffer());
      assert.ok(png4.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
      assert.ok(png4.includes(Buffer.from("IHDR")) && png4.includes(Buffer.from("IEND")));

      // Req 5: POST / (Kroki JSON -> PDF)
      const r5 = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          diagram_source: String.raw`\frac{a+b}{c^2} = \sqrt{x}`,
          diagram_type: "tex",
          output_format: "pdf",
        }),
      });
      assert.equal(r5.status, 200);
      const pdf5 = Buffer.from(await r5.arrayBuffer()).toString("latin1");
      assert.ok(pdf5.startsWith("%PDF-1.7\n") && pdf5.trimEnd().endsWith("%%EOF"));

      // Req 6: POST /mermaid/svg with Transfer-Encoding: chunked (Caddy reverse-proxy compatibility!)
      const chunk1 = "flowchart LR\n";
      const chunk2 = "  C1[Chunked] --> C2[OK]\n";
      const rawChunked =
        "POST /mermaid/svg HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Content-Type: text/plain\r\n" +
        "Transfer-Encoding: chunked\r\n\r\n" +
        `${chunk1.length.toString(16)}\r\n${chunk1}\r\n` +
        `${chunk2.length.toString(16)}\r\n${chunk2}\r\n` +
        "0\r\n\r\n";
      const chunkedResp = await sendRawTcp(port, rawChunked);
      assert.ok(chunkedResp.startsWith("HTTP/1.1 200 OK"), `chunked failed: ${chunkedResp.slice(0, 120)}`);
      assert.ok(chunkedResp.includes("<svg ") && chunkedResp.includes("Chunked"));

      // Req 7: Malformed Content-Length -> 400
      const badClResp = await sendRawTcp(
        port,
        "POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: abc\r\n\r\n",
      );
      assert.ok(badClResp.startsWith("HTTP/1.1 400 Bad Request"), `expected 400, got: ${badClResp.slice(0, 80)}`);

      // Req 8: Conflicting duplicate Content-Length -> 400
      const dupClResp = await sendRawTcp(
        port,
        "POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nContent-Length: 10\r\n\r\nhello",
      );
      assert.ok(dupClResp.startsWith("HTTP/1.1 400 Bad Request"), `expected 400, got: ${dupClResp.slice(0, 80)}`);

      // Req 9: Oversized Content-Length -> 413
      const bigClResp = await sendRawTcp(
        port,
        "POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 3000000\r\n\r\n",
      );
      assert.ok(bigClResp.startsWith("HTTP/1.1 413 Payload Too Large"), `expected 413, got: ${bigClResp.slice(0, 80)}`);

      // Req 10: Unknown diagram -> 404
      const r10 = await fetch(`http://127.0.0.1:${port}/unknown/svg`, { method: "POST", body: "A --> B" });
      assert.equal(r10.status, 404);

      // Req 11: Single-packet 36 KiB header (> MAX_HEADER_BYTES 32 KiB) -> 431
      const bigHeaderResp = await sendRawTcp(
        port,
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Pad: ${"A".repeat(36000)}\r\n\r\n`,
      );
      assert.ok(bigHeaderResp.startsWith("HTTP/1.1 431"), `expected 431 for 36 KiB header, got: ${bigHeaderResp.slice(0, 80)}`);

      // Req 12: Chunked empty chunk size ";ext\r\n" -> 400
      const emptyChunkResp = await sendRawTcp(
        port,
        "POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n;ext\r\n\r\n",
      );
      assert.ok(emptyChunkResp.startsWith("HTTP/1.1 400 Bad Request"), `expected 400 for ;ext chunk, got: ${emptyChunkResp.slice(0, 80)}`);

      // Req 13: RFC 9112 §6.3 smuggling (both Transfer-Encoding AND Content-Length) -> 400
      const teClResp = await sendRawTcp(
        port,
        "POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n0\r\n\r\n",
      );
      assert.ok(teClResp.startsWith("HTTP/1.1 400 Bad Request"), `expected 400 for TE+CL, got: ${teClResp.slice(0, 80)}`);

      // Req 14: Unsupported Transfer-Encoding: gzip -> 400
      const teGzipResp = await sendRawTcp(
        port,
        "POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip\r\n\r\n",
      );
      assert.ok(teGzipResp.startsWith("HTTP/1.1 400 Bad Request"), `expected 400 for TE:gzip, got: ${teGzipResp.slice(0, 80)}`);

      // Req 15: Case-insensitive Content-Type: APPLICATION/JSON -> 200
      const r15 = await fetch(`http://127.0.0.1:${port}/mermaid/svg`, {
        method: "POST",
        headers: { "content-type": "APPLICATION/JSON; charset=utf-8" },
        body: JSON.stringify({ diagram_source: "flowchart LR\n  U[Upper] --> L[Case]" }),
      });
      assert.equal(r15.status, 200);
      assert.ok((await r15.text()).includes("Upper"));

      // Req 16: Extra path segment on GET /mermaid/svg/<payload>/extra -> 404
      const r16 = await fetch(`http://127.0.0.1:${port}/mermaid/svg/${encoded}/extra`);
      assert.equal(r16.status, 404);

      // Req 17: GET zlib bomb (> 2 MiB uncompressed) -> 413
      const bombPayload = toBase64Url(zlib.deflateSync(Buffer.alloc(2 * 1024 * 1024 + 4096, 65)));
      const r17 = await fetch(`http://127.0.0.1:${port}/mermaid/svg/${bombPayload}`);
      assert.equal(r17.status, 413);

      // Req 18: Duplicate Transfer-Encoding: chunked -> 400
      const dupTeResp = await sendRawTcp(
        port,
        "POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
      );
      assert.ok(dupTeResp.startsWith("HTTP/1.1 400 Bad Request"), `expected 400 for dup TE, got: ${dupTeResp.slice(0, 80)}`);

      // Req 19: Truncated chunked terminator (0\r\n without final \r\n) -> 400
      const truncChunkResp = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
          sock.end("POST /mermaid/svg HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n");
        });
        const chunks = [];
        sock.on("data", (d) => chunks.push(d));
        sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        sock.on("error", reject);
        sock.setTimeout(5000, () => sock.destroy(new Error("TCP timeout")));
      });
      assert.ok(truncChunkResp.startsWith("HTTP/1.1 400 Bad Request"), `expected 400 for truncated chunk trailer, got: ${truncChunkResp.slice(0, 80)}`);

      // Req 20: Real Node fetch() POST > 2 MiB body -> clean HTTP 413 (RFC 9112 §9.6, zero ECONNRESET!)
      const r20 = await fetch(`http://127.0.0.1:${port}/mermaid/svg`, {
        method: "POST",
        body: "A".repeat(2 * 1024 * 1024 + 16384),
      });
      assert.equal(r20.status, 413);

      console.log(
        JSON.stringify(
          {
            cli_version: ver,
            cli_markdown_ok: true,
            cli_batch_contents_ok: true,
            cli_clean_errors_ok: true,
            cli_utf8_bom_ok: true,
            cli_composite_ttf_bomb_ms: bombElapsedMs,
            cli_svg_nonchar_and_ctrl_width_ok: true,
            cli_pie_quoted_colon_and_decimal_ok: true,
            cli_flowchart_trailing_junk_rc2: true,
            kroki_server_concurrent_under_slowloris: true,
            kroki_server_csp_sandbox_ok: true,
            kroki_server_chunked_200: true,
            kroki_server_malformed_cl_400: true,
            kroki_server_duplicate_cl_400: true,
            kroki_server_oversized_413: true,
            kroki_server_fetch_2mb_clean_413: true,
            kroki_server_header_36kb_431: true,
            kroki_server_empty_chunk_ext_400: true,
            kroki_server_te_cl_smuggling_400: true,
            kroki_server_te_gzip_400: true,
            kroki_server_uppercase_json_ct_200: true,
            kroki_server_extra_path_404: true,
            kroki_server_get_zlib_bomb_413: true,
            kroki_server_duplicate_te_400: true,
            kroki_server_truncated_chunk_trailer_400: true,
            kroki_server_tex_pdf_200: true,
            kroki_server_404_ok: true,
          },
          null,
          2,
        ),
      );
    } finally {
      if (slowSock) slowSock.destroy();
      srv.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
