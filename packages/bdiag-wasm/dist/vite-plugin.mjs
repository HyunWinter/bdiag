/**
 * Zero-dependency Vite & Astro build-time plugin for `@bdiag/wasm`.
 * Transforms `.mmd` / `.mermaid` imports (including query-suffixed IDs like `chart.mmd?import`)
 * into static inline SVG strings at build time (zero browser runtime overhead, zero Chromium).
 */

import { createEngine } from "./index.mjs";

/**
 * @param {{ outlineText?: boolean, font?: Uint8Array | ArrayBuffer }} [pluginOptions]
 */
export function bdiagPlugin(pluginOptions = {}) {
  /** @type {Promise<import("./index.mjs").BdiagEngine> | null} */
  let enginePromise = null;

  return {
    name: "vite-plugin-bdiag",
    enforce: "pre",
    async transform(code, id) {
      const cleanId = id.split("?")[0];
      if (!(cleanId.endsWith(".mmd") || cleanId.endsWith(".mermaid"))) return null;
      if (!enginePromise) {
        enginePromise = createEngine()
          .then((eng) => {
            if (pluginOptions.font) eng.registerFont(pluginOptions.font);
            return eng;
          })
          .catch((err) => {
            enginePromise = null;
            throw err;
          });
      }
      const engine = await enginePromise;
      const svg = engine.renderSvg(code, {
        from: "mermaid",
        outlineText: Boolean(pluginOptions.outlineText),
      });
      return {
        code: `export default ${JSON.stringify(svg)};`,
        map: null,
      };
    },
  };
}
