import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createEngine, RenderError } from "../dist/index.mjs";
import { bdiagPlugin } from "../dist/vite-plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRETENDARD = path.resolve(__dirname, "../../../assets/fonts/Pretendard-Regular.subset.woff2");
const PRETENDARD_BDMT = path.resolve(__dirname, "../../../assets/fonts/pretendard-full.metrics.bin");

test("zero-import Wasm instantiation and all 4 output formats + zero-config LaTeX Math PDF", async () => {
  const engine = await createEngine();
  const src = `flowchart LR
    A[Input] --> B{Layout}
    B -.-> C([Output])`;

  const svg = engine.renderSvg(src, { verifyGeometry: true });
  assert.ok(svg.startsWith("<svg ") && svg.trimEnd().endsWith("</svg>"));
  assert.ok(svg.includes("stroke-dasharray="));

  const svgOutlined = engine.renderSvg(src, { outlineText: true });
  assert.ok(svgOutlined.includes("<path ") && !svgOutlined.includes("<text "));

  const png = engine.renderPng(src, { scale: 1.0, verifyGeometry: true });
  assert.deepEqual(Array.from(png.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);

  const pdf = engine.renderPdf(src);
  const pdfText = Buffer.from(pdf).toString("latin1");
  assert.ok(pdfText.startsWith("%PDF-1.7\n") && pdfText.trimEnd().endsWith("%%EOF"));

  // Zero-config LaTeX Math works in PNG and PDF via built-in STIX Two Math Subset WOFF2!
  const mathPdf = engine.renderPdf(String.raw`\frac{a+b}{c^2} = \sqrt{x}`, { from: "tex" });
  const mathPdfStr = Buffer.from(mathPdf).toString("latin1");
  assert.ok(mathPdfStr.includes("/Subtype /Type0") && mathPdfStr.includes("/ToUnicode"));
  // Verify decompressed content stream has zero `(??` broken fallback
  const m = /4 0 obj[\s\S]*?\/Length (\d+)[\s\S]*?stream\r?\n/.exec(mathPdfStr);
  assert.ok(m);
  const rawStream = zlib.inflateSync(Buffer.from(mathPdf).subarray(m.index + m[0].length, m.index + m[0].length + Number(m[1]))).toString("latin1");
  assert.ok(!rawStream.includes("(??"), "LaTeX PDF must not contain (?? fallback");

  const ansi = engine.renderAnsi(src);
  assert.ok(ansi.includes("╭"));
});

test("strict FontError on CJK PNG/PDF without font, then success with registerFont + clearFonts", async () => {
  const engine = await createEngine();
  const src = "flowchart LR\n  A[\uCF54\uC5B4 \uC5D4\uC9C4] --> B[\uCD9C\uB825]";

  // Without Hangul outline font, PNG & PDF MUST throw FontError (-4) with actionable diagnostic!
  assert.throws(
    () => engine.renderPng(src, { scale: 1.0 }),
    (err) => err instanceof RenderError && err.code === -4 && err.message.includes("missing glyph outline"),
  );
  assert.throws(
    () => engine.renderPdf(src),
    (err) => err instanceof RenderError && err.code === -4 && err.message.includes("missing font glyph"),
  );

  // Registering Pretendard + BDMT enables crisp Hangul PNG & subsetted Type0 PDF
  engine.registerFont(fs.readFileSync(PRETENDARD));
  engine.registerBdmt(fs.readFileSync(PRETENDARD_BDMT));

  const png = engine.renderPng(src, { scale: 1.0, verifyGeometry: true });
  assert.ok(png.length > 2000);

  const pdf = engine.renderPdf(src);
  const pdfAscii = Buffer.from(pdf).toString("latin1");
  assert.ok(pdfAscii.includes("/Subtype /Type0") && pdfAscii.includes("/ToUnicode"));
  // TrueType subsetting shrinks Pretendard PDF drastically (< 120 KB instead of 362 KB)
  assert.ok(pdf.length < 150_000, `Expected subsetted PDF < 150 KB, got ${pdf.length}`);

  // Clearing fonts reverts to built-in only
  engine.clearFonts();
  assert.throws(
    () => engine.renderPng(src, { scale: 1.0 }),
    (err) => err instanceof RenderError && err.code === -4,
  );
});

test("typed RenderError on invalid syntax, NaN/bad scale, 0-byte font, and corrupt font", async () => {
  const engine = await createEngine();
  assert.throws(
    () => engine.renderSvg("unknownDiagram\n A --> B"),
    (err) => err instanceof RenderError && err.code === -2 && err.message.includes("unrecognized header"),
  );
  assert.throws(
    () => engine.renderPng("flowchart LR\n A-->B", { scale: Number.NaN }),
    (err) => err instanceof RenderError && err.code === -2,
  );
  assert.throws(
    () => engine.renderPng("flowchart LR\n A-->B", { scale: 0 }),
    (err) => err instanceof RenderError && err.code === -2,
  );
  assert.throws(
    () => engine.registerFont(new Uint8Array(0)),
    (err) => err instanceof RenderError && err.code === -4,
  );
  assert.throws(
    () => engine.renderSvg("flowchart LR\n A-->B", { font: new Uint8Array(32).fill(0x41) }),
    (err) => err instanceof RenderError && err.code === -4,
  );
});

test("repeated SVG, PNG, and PDF renders do not leak Wasm linear memory", async () => {
  const engine = await createEngine();
  const src = `flowchart TD\n A --> B --> C --> D\n A -.-> D`;
  engine.renderSvg(src);
  engine.renderPng(src, { scale: 1.0 });
  engine.renderPdf(src);
  const memBefore = engine._exports.memory.buffer.byteLength;
  for (let i = 0; i < 100; i++) {
    assert.ok(engine.renderSvg(src).length > 200);
  }
  for (let i = 0; i < 20; i++) {
    assert.ok(engine.renderPng(src, { scale: 1.0 }).length > 500);
    assert.ok(engine.renderPdf(src).length > 500);
  }
  const memAfter = engine._exports.memory.buffer.byteLength;
  assert.equal(memAfter, memBefore, `Wasm memory grew from ${memBefore} to ${memAfter}`);
});

test("Vite plugin transforms .mmd module (including query string) into static inline SVG export", async () => {
  const plugin = bdiagPlugin();
  const out = await plugin.transform('pie\n "Blood" : 80\n "Other" : 20', "chart.mmd?import");
  assert.ok(out && out.code.startsWith("export default "));
  assert.ok(out.code.includes("<svg "));
});
