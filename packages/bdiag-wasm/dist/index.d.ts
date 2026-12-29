export type DslKind = "auto" | "mermaid" | "tex";
export type OutputFormat = "svg" | "png" | "pdf" | "ansi";

export interface RenderOptions {
  from?: DslKind;
  format?: OutputFormat;
  scale?: number;
  outlineText?: boolean;
  verifyGeometry?: boolean;
  font?: Uint8Array | ArrayBuffer;
}

export type SvgRenderOptions = Pick<RenderOptions, "from" | "outlineText" | "verifyGeometry" | "font">;
export type PngRenderOptions = Pick<RenderOptions, "from" | "scale" | "verifyGeometry" | "font">;
export type PdfRenderOptions = Pick<RenderOptions, "from" | "outlineText" | "verifyGeometry" | "font">;
export type AnsiRenderOptions = Pick<RenderOptions, "from">;

export declare class RenderError extends Error {
  readonly code: number;
  constructor(code: number, message: string);
}

export declare class BdiagEngine {
  registerFont(bytes: Uint8Array | ArrayBuffer): void;
  registerBdmt(bytes: Uint8Array | ArrayBuffer): void;
  clearFont(): void;
  clearFonts(): void;
  renderBytes(source: string, options?: RenderOptions): Uint8Array;
  renderSvg(source: string, options?: SvgRenderOptions): string;
  renderPng(source: string, options?: PngRenderOptions): Uint8Array;
  renderPdf(source: string, options?: PdfRenderOptions): Uint8Array;
  renderAnsi(source: string, options?: AnsiRenderOptions): string;
}

export declare function createEngine(
  wasmInput?: WebAssembly.Module | BufferSource | Response | URL | string,
): Promise<BdiagEngine>;
