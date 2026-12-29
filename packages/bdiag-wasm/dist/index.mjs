/**
 * @bdiag/wasm — Zero-import WebAssembly diagram & LaTeX math rendering engine.
 * Works identically in Browsers, Node.js 18+, Deno, Bun, and Cloudflare Workers.
 */

export class RenderError extends Error {
  /** @param {number} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = "RenderError";
    this.code = code;
  }
}

const DSL_CODES = { auto: 0, mermaid: 1, tex: 2 };
const FMT_CODES = { svg: 0, png: 1, pdf: 2, ansi: 3 };

const ERROR_MESSAGES = {
  [-1]: "Input is not valid UTF-8",
  [-2]: "Unsupported diagram or syntax parse error",
  [-3]: "Diagram limit or layout budget exceeded",
  [-4]: "Font error or geometric invariant collision detected",
  [-5]: "Output encoding error",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

/** @param {Uint8Array | ArrayBuffer} bytes @returns {Uint8Array} */
function toU8(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/**
 * Pack multiple font (kind=0) and BDMT (kind=1) buffers into a `BDFB` binary bundle.
 * @param {Array<{ kind: 0 | 1, bytes: Uint8Array }>} entries
 * @returns {Uint8Array | null}
 */
function packFontBundle(entries) {
  if (entries.length === 0) return null;
  if (entries.length === 1 && entries[0].kind === 0) return entries[0].bytes;
  let total = 8;
  for (const ent of entries) total += 5 + ent.bytes.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out[0] = 66; out[1] = 68; out[2] = 70; out[3] = 66; // "BDFB"
  dv.setUint32(4, entries.length, true);
  let pos = 8;
  for (const ent of entries) {
    out[pos] = ent.kind;
    dv.setUint32(pos + 1, ent.bytes.length, true);
    out.set(ent.bytes, pos + 5);
    pos += 5 + ent.bytes.length;
  }
  return out;
}

/** Read NUL-terminated UTF-8 error message written by Wasm into `outPtr[0..cap]`. */
function readOutError(memory, outPtr, cap) {
  if (!outPtr || cap === 0) return "";
  const view = new Uint8Array(memory.buffer, outPtr, cap);
  let end = 0;
  while (end < cap && view[end] !== 0) end++;
  if (end === 0) return "";
  return decoder.decode(view.subarray(0, end));
}

export class BdiagEngine {
  /** @param {WebAssembly.Instance} instance */
  constructor(instance) {
    this._exports = instance.exports;
    /** @type {Array<{ kind: 0 | 1, bytes: Uint8Array }>} */
    this._fontEntries = [];
    if (typeof this._exports.__wasm_call_ctors === "function") {
      this._exports.__wasm_call_ctors();
    }
  }

  /**
   * Register a custom TTF, OTF, WOFF 1.0, or WOFF 2.0 font (may be called multiple times;
   * latest registered font has highest lookup priority).
   * @param {Uint8Array | ArrayBuffer} bytes
   */
  registerFont(bytes) {
    const u8 = toU8(bytes);
    if (u8.length < 12) {
      throw new RenderError(-4, "font error: SFNT too small");
    }
    this._fontEntries.push({ kind: 0, bytes: u8 });
  }

  /**
   * Register a custom `BDMT` v1 compact RLE advance metric table.
   * @param {Uint8Array | ArrayBuffer} bytes
   */
  registerBdmt(bytes) {
    const u8 = toU8(bytes);
    if (u8.length < 20) {
      throw new RenderError(-4, "font error: BDMT table truncated");
    }
    this._fontEntries.push({ kind: 1, bytes: u8 });
  }

  /** Clear all registered custom fonts and BDMT tables, reverting to built-in Inter + STIX Math + Pretendard BDMT. */
  clearFont() {
    this._fontEntries = [];
  }

  /** Alias for `clearFont()`. */
  clearFonts() {
    this._fontEntries = [];
  }

  /**
   * Render diagram or LaTeX math source into SVG, PNG, PDF 1.7, or ANSI bytes.
   * @param {string} source
   * @param {{
   *   from?: "auto" | "mermaid" | "tex",
   *   format?: "svg" | "png" | "pdf" | "ansi",
   *   scale?: number,
   *   outlineText?: boolean,
   *   verifyGeometry?: boolean,
   *   font?: Uint8Array | ArrayBuffer,
   * }} [options]
   * @returns {Uint8Array}
   */
  renderBytes(source, options = {}) {
    if (typeof source !== "string") {
      throw new RenderError(-2, "Diagram source must be a string");
    }
    const dsl = DSL_CODES[options.from ?? "auto"];
    if (dsl === undefined) throw new RenderError(-2, `Unknown DSL: ${options.from}`);
    const fmt = FMT_CODES[options.format ?? "svg"];
    if (fmt === undefined) throw new RenderError(-2, `Unknown format: ${options.format}`);

    const scale = options.scale ?? 2.0;
    if (typeof scale !== "number" || !Number.isFinite(scale) || scale < 1.0 || scale > 4.0) {
      throw new RenderError(-2, `Invalid scale (${scale}): must be a finite number between 1.0 and 4.0`);
    }
    const scaleX10 = Math.round(scale * 10);
    const flags = (options.outlineText ? 1 : 0) | (options.verifyGeometry ? 2 : 0);

    const srcBytes = encoder.encode(source);
    let entries = this._fontEntries;
    if (options.font !== undefined) {
      const one = toU8(options.font);
      if (one.length < 12) {
        throw new RenderError(-4, "font error: SFNT too small");
      }
      entries = [...this._fontEntries, { kind: 0, bytes: one }];
    }
    const fontBundle = packFontBundle(entries);

    const e = this._exports;
    let srcPtr = 0;
    if (srcBytes.length > 0) {
      srcPtr = e.blood_alloc(srcBytes.length, 16) >>> 0;
      if (srcPtr === 0) throw new RenderError(-3, "Wasm OOM allocating source");
      new Uint8Array(e.memory.buffer, srcPtr, srcBytes.length).set(srcBytes);
    }

    let fontPtr = 0;
    const fontLen = fontBundle ? fontBundle.length : 0;
    if (fontLen > 0) {
      fontPtr = e.blood_alloc(fontLen, 16) >>> 0;
      if (fontPtr === 0) {
        if (srcPtr) e.blood_free(srcPtr, srcBytes.length);
        throw new RenderError(-3, "Wasm OOM allocating font bundle");
      }
      new Uint8Array(e.memory.buffer, fontPtr, fontLen).set(fontBundle);
    }

    let cap = fmt === 1 || fmt === 2 ? 512 * 1024 : 128 * 1024;
    let outPtr = e.blood_alloc(cap, 16) >>> 0;
    if (outPtr === 0) {
      if (fontPtr) e.blood_free(fontPtr, fontLen);
      if (srcPtr) e.blood_free(srcPtr, srcBytes.length);
      throw new RenderError(-3, "Wasm OOM allocating output buffer");
    }

    try {
      let rc = e.bdiag_render_into(srcPtr, srcBytes.length, fontPtr, fontLen, dsl, fmt, flags, scaleX10, outPtr, cap);
      if (rc <= -1_000_000) {
        const needed = -(rc + 1_000_000);
        e.blood_free(outPtr, cap);
        outPtr = 0;
        cap = needed + 64;
        outPtr = e.blood_alloc(cap, 16) >>> 0;
        if (outPtr === 0) {
          throw new RenderError(-3, `Wasm OOM allocating resized output buffer (${cap} bytes)`);
        }
        rc = e.bdiag_render_into(srcPtr, srcBytes.length, fontPtr, fontLen, dsl, fmt, flags, scaleX10, outPtr, cap);
      }
      if (rc < 0) {
        const detail = readOutError(e.memory, outPtr, cap);
        throw new RenderError(rc, detail || ERROR_MESSAGES[rc] || `Render failed with code ${rc}`);
      }
      return new Uint8Array(e.memory.buffer.slice(outPtr, outPtr + rc));
    } finally {
      if (outPtr) e.blood_free(outPtr, cap);
      if (fontPtr) e.blood_free(fontPtr, fontLen);
      if (srcPtr) e.blood_free(srcPtr, srcBytes.length);
    }
  }

  /**
   * Render diagram or LaTeX math into a UTF-8 SVG string.
   * @param {string} source
   * @param {{ from?: "auto" | "mermaid" | "tex", outlineText?: boolean, verifyGeometry?: boolean, font?: Uint8Array | ArrayBuffer }} [options]
   * @returns {string}
   */
  renderSvg(source, options = {}) {
    return decoder.decode(this.renderBytes(source, { ...options, format: "svg" }));
  }

  /**
   * Render diagram or LaTeX math into a PNG byte buffer.
   * @param {string} source
   * @param {{ from?: "auto" | "mermaid" | "tex", scale?: number, verifyGeometry?: boolean, font?: Uint8Array | ArrayBuffer }} [options]
   * @returns {Uint8Array}
   */
  renderPng(source, options = {}) {
    return this.renderBytes(source, { ...options, format: "png" });
  }

  /**
   * Render diagram or LaTeX math into a PDF 1.7 byte buffer.
   * @param {string} source
   * @param {{ from?: "auto" | "mermaid" | "tex", outlineText?: boolean, verifyGeometry?: boolean, font?: Uint8Array | ArrayBuffer }} [options]
   * @returns {Uint8Array}
   */
  renderPdf(source, options = {}) {
    return this.renderBytes(source, { ...options, format: "pdf" });
  }

  /**
   * Render diagram into a Unicode/ANSI box-drawing string.
   * @param {string} source
   * @param {{ from?: "auto" | "mermaid" | "tex" }} [options]
   * @returns {string}
   */
  renderAnsi(source, options = {}) {
    return decoder.decode(this.renderBytes(source, { ...options, format: "ansi" }));
  }
}

/**
 * Instantiate the zero-import Bdiag Wasm engine.
 * Accepts a `WebAssembly.Module`, `BufferSource`, `Response`, URL string, or omits argument in Node.js to load bundled `dist/bdiag.wasm`.
 * @param {WebAssembly.Module | BufferSource | Response | URL | string} [wasmInput]
 * @returns {Promise<BdiagEngine>}
 */
export async function createEngine(wasmInput) {
  let mod;
  if (wasmInput instanceof WebAssembly.Module) {
    mod = wasmInput;
  } else if (wasmInput instanceof ArrayBuffer || ArrayBuffer.isView(wasmInput)) {
    mod = await WebAssembly.compile(wasmInput);
  } else if (typeof Response !== "undefined" && wasmInput instanceof Response) {
    mod = await WebAssembly.compile(await wasmInput.arrayBuffer());
  } else {
    const targetUrl = wasmInput ? new URL(wasmInput, import.meta.url) : new URL("./bdiag.wasm", import.meta.url);
    if (targetUrl.protocol === "file:") {
      const { readFile } = await import("node:fs/promises");
      const bytes = await readFile(targetUrl);
      mod = await WebAssembly.compile(bytes);
    } else {
      const res = await fetch(targetUrl);
      if (!res.ok) throw new Error(`Failed to fetch bdiag.wasm: HTTP ${res.status}`);
      mod = await WebAssembly.compile(await res.arrayBuffer());
    }
  }
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    throw new Error(`Expected zero-import Wasm module, found ${imports.length} imports`);
  }
  const instance = await WebAssembly.instantiate(mod, {});
  return new BdiagEngine(instance);
}
