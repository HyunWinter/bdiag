export interface BdiagVitePluginOptions {
  outlineText?: boolean;
  font?: Uint8Array | ArrayBuffer;
}

export declare function bdiagPlugin(options?: BdiagVitePluginOptions): {
  name: string;
  enforce: "pre";
  transform(code: string, id: string): Promise<{ code: string; map: null } | null>;
};
