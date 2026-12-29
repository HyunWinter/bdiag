#!/usr/bin/env python3
"""
Generates `engine/core/builtin_fonts.blood` embedding:
  1. `Inter-Regular.latin.woff2` (23,184 B, SIL OFL 1.1) — zero-config Latin TrueType outlines
  2. `STIXTwoMath-Regular.subset.woff2` (SIL OFL 1.1) — zero-config Math TrueType outlines
  3. `pretendard-full.metrics.bin` (15,844 B, SIL OFL 1.1) — exact Hangul/CJK RLE advance metrics
Uses compact standard Base64 in `.rodata` (~1.33x raw, compresses cleanly under gzip/Brotli).
"""

import base64
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INTER_PATH = ROOT / "assets/fonts/Inter-Regular.latin.woff2"
MATH_PATH = ROOT / "assets/fonts/STIXTwoMath-Regular.subset.woff2"
BDMT_PATH = ROOT / "assets/fonts/pretendard-full.metrics.bin"
OUT_PATH = ROOT / "engine/core/builtin_fonts.blood"


def main() -> None:
    inter = INTER_PATH.read_bytes()
    math_f = MATH_PATH.read_bytes()
    bdmt = BDMT_PATH.read_bytes()
    inter_b64 = base64.b64encode(inter).decode("ascii")
    math_b64 = base64.b64encode(math_f).decode("ascii")
    bdmt_b64 = base64.b64encode(bdmt).decode("ascii")

    code = f"""namespace bdiag_core.builtin_fonts

// Embedded SIL OFL 1.1 built-in font assets (Base64 in .rodata for minimal Wasm/native size).
// Regenerate via `python scripts/gen_builtin_fonts.py`.

priv fn b64_val_opt(b: u8) -> Option<u32> {{
    if b >= 65 && b <= 90 {{ .Some((b - 65).to_u32()) }}
    else if b >= 97 && b <= 122 {{ .Some((b - 71).to_u32()) }}
    else if b >= 48 && b <= 57 {{ .Some((b + 4).to_u32()) }}
    else if b == 43 || b == 45 {{ .Some(62) }}
    else if b == 47 || b == 95 {{ .Some(63) }}
    else {{ .None }}
}}

pub fn decode_base64_strict(s: str) -> Vec<u8> fails {{ bdiag_core.error.EngineError }} {{
    let n = s.len()
    let out: Vec<u8> = Vec.with_capacity((n * 3) / 4 + 4)
    let buf: u32 = 0
    let bits: u32 = 0
    let seen_pad = false
    for i in 0..n {{
        let b = s.byte(i)
        if b == 10 || b == 13 || b == 32 || b == 9 {{ continue }}
        if b == 61 {{
            seen_pad = true
            continue
        }}
        if seen_pad {{
            fail .ParseError(1, (i + 1).to_u32(), "unexpected character after base64 padding")
        }}
        let v = match b64_val_opt(b) {{
            .Some(x) => x
            .None => fail .ParseError(1, (i + 1).to_u32(), "invalid base64 character")
        }}
        buf = (buf << 6) | v
        bits += 6
        if bits >= 8 {{
            bits -= 8
            out.push(((buf >> bits) & 255).to_u8())
        }}
    }}
    out
}}

pub fn decode_base64(s: str) -> Vec<u8> {{
    match try decode_base64_strict(s) {{
        .Ok(v) => v
        .Err(_) => []
    }}
}}

/// Inter-Regular Latin WOFF2 ({len(inter)} bytes, SIL OFL 1.1)
pub fn inter_latin_woff2() -> Vec<u8> {{
    decode_base64("{inter_b64}")
}}

/// STIX Two Math Subset TrueType WOFF2 ({len(math_f)} bytes, SIL OFL 1.1)
pub fn stix_math_woff2() -> Vec<u8> {{
    decode_base64("{math_b64}")
}}

/// Pretendard Full 14,336-codepoint BDMT v1 RLE metrics ({len(bdmt)} bytes, SIL OFL 1.1)
pub fn pretendard_bdmt() -> Vec<u8> {{
    decode_base64("{bdmt_b64}")
}}
"""
    OUT_PATH.write_text(code, encoding="utf-8")
    print(f"Wrote {OUT_PATH} ({OUT_PATH.stat().st_size} B source; inter={len(inter)} B, math={len(math_f)} B, bdmt={len(bdmt)} B)")


if __name__ == "__main__":
    main()
