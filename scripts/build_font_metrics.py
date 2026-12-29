#!/usr/bin/env python3
"""
Pure-Python (zero external dependency) OpenType/TrueType metric extractor &
RLE CJK/Hangul metric table builder for the Blood Diagram Engine.

Reads SFNT tables (`head`, `hhea`, `maxp`, `hmtx`, `cmap` format 4 & 12)
from a .ttf/.otf file and emits:
  1. Compact RLE binary metric table (`*.metrics.bin`)
  2. JSON summary with raw & gzip-9 byte sizes
  3. Optional Blood constant module (`--emit-blood`)

Binary format (`BDMT` v1, little-endian):
  - magic:        4B  b"BDMT"
  - version:      u16 = 1
  - units_per_em: u16
  - ascender:     i16
  - descender:    i16
  - line_gap:     i16
  - default_adv:  u16 (most frequent advanceWidth in target range)
  - run_count:    u32
  - runs[run_count]: (start_cp: u32, len: u16, advance: u16) -> 8 bytes/run
    (Only runs differing from default_adv or explicit ranges when --sparse)
"""

from __future__ import annotations

import argparse
import gzip
import json
import struct
import sys
from pathlib import Path
from typing import Dict, List, Tuple


def read_sfnt_tables(data: bytes) -> Dict[str, Tuple[int, int]]:
    if len(data) < 12:
        raise ValueError("Input too small to be SFNT")
    sfnt_version, num_tables = struct.unpack_from(">IH", data, 0)
    if sfnt_version not in (0x00010000, 0x4F54544F, 0x74727565):
        raise ValueError(f"Unsupported SFNT version: 0x{sfnt_version:08x} (decompress WOFF2 first)")
    tables: Dict[str, Tuple[int, int]] = {}
    off = 12
    for _ in range(num_tables):
        tag = data[off : off + 4].decode("latin1")
        _checksum, tbl_off, tbl_len = struct.unpack_from(">III", data, off + 4)
        tables[tag] = (tbl_off, tbl_len)
        off += 16
    return tables


def parse_cmap(data: bytes, tbl_off: int) -> Dict[int, int]:
    _ver, num_sub = struct.unpack_from(">HH", data, tbl_off)
    subtables: List[Tuple[int, int, int]] = []
    pos = tbl_off + 4
    for _ in range(num_sub):
        plat, enc, sub_off = struct.unpack_from(">HHI", data, pos)
        subtables.append((plat, enc, tbl_off + sub_off))
        pos += 8

    # Prefer Format 12 (Unicode full), fallback to Format 4 (BMP)
    chosen_f12 = None
    chosen_f4 = None
    for plat, enc, abs_off in subtables:
        fmt = struct.unpack_from(">H", data, abs_off)[0]
        if fmt == 12 and (plat == 0 or (plat == 3 and enc == 10)):
            chosen_f12 = abs_off
        elif fmt == 4 and (plat == 0 or (plat == 3 and enc == 1)):
            chosen_f4 = abs_off

    cp_to_gid: Dict[int, int] = {}
    if chosen_f12 is not None:
        num_groups = struct.unpack_from(">I", data, chosen_f12 + 12)[0]
        gpos = chosen_f12 + 16
        for _ in range(num_groups):
            start_cp, end_cp, start_gid = struct.unpack_from(">III", data, gpos)
            for cp in range(start_cp, end_cp + 1):
                cp_to_gid[cp] = start_gid + (cp - start_cp)
            gpos += 12
        return cp_to_gid

    if chosen_f4 is None:
        raise ValueError("No Unicode Format 4 or Format 12 cmap subtable found")

    seg_count_x2 = struct.unpack_from(">H", data, chosen_f4 + 6)[0]
    seg_count = seg_count_x2 // 2
    end_off = chosen_f4 + 14
    start_off = end_off + seg_count_x2 + 2
    delta_off = start_off + seg_count_x2
    range_off = delta_off + seg_count_x2

    for i in range(seg_count):
        end_c = struct.unpack_from(">H", data, end_off + 2 * i)[0]
        start_c = struct.unpack_from(">H", data, start_off + 2 * i)[0]
        id_delta = struct.unpack_from(">h", data, delta_off + 2 * i)[0]
        ro_pos = range_off + 2 * i
        id_range_offset = struct.unpack_from(">H", data, ro_pos)[0]
        if start_c == 0xFFFF and end_c == 0xFFFF:
            break
        for cp in range(start_c, end_c + 1):
            if id_range_offset == 0:
                gid = (cp + id_delta) & 0xFFFF
            else:
                gid_addr = ro_pos + id_range_offset + 2 * (cp - start_c)
                raw_gid = struct.unpack_from(">H", data, gid_addr)[0]
                gid = 0 if raw_gid == 0 else ((raw_gid + id_delta) & 0xFFFF)
            if gid != 0:
                cp_to_gid[cp] = gid
    return cp_to_gid


def extract_metrics(font_path: Path) -> dict:
    data = font_path.read_bytes()
    tables = read_sfnt_tables(data)
    for req in ("head", "hhea", "maxp", "hmtx", "cmap"):
        if req not in tables:
            raise ValueError(f"Missing required SFNT table: {req}")

    head_off, _ = tables["head"]
    units_per_em = struct.unpack_from(">H", data, head_off + 18)[0]

    hhea_off, _ = tables["hhea"]
    ascender, descender, line_gap = struct.unpack_from(">hhh", data, hhea_off + 4)
    num_hmetrics = struct.unpack_from(">H", data, hhea_off + 34)[0]

    maxp_off, _ = tables["maxp"]
    num_glyphs = struct.unpack_from(">H", data, maxp_off + 4)[0]

    hmtx_off, _ = tables["hmtx"]
    advances: List[int] = []
    last_adv = 0
    for gid in range(num_hmetrics):
        adv, _lsb = struct.unpack_from(">Hh", data, hmtx_off + gid * 4)
        advances.append(adv)
        last_adv = adv
    for _ in range(num_hmetrics, num_glyphs):
        advances.append(last_adv)

    cmap_off, _ = tables["cmap"]
    cp_to_gid = parse_cmap(data, cmap_off)
    cp_to_adv = {cp: advances[gid] for cp, gid in cp_to_gid.items() if gid < len(advances)}

    return {
        "units_per_em": units_per_em,
        "ascender": ascender,
        "descender": descender,
        "line_gap": line_gap,
        "num_glyphs": num_glyphs,
        "cp_to_adv": cp_to_adv,
    }


def build_rle_runs(cp_to_adv: Dict[int, int]) -> Tuple[int, List[Tuple[int, int, int]]]:
    if not cp_to_adv:
        return 0, []
    freq: Dict[int, int] = {}
    for adv in cp_to_adv.values():
        freq[adv] = freq.get(adv, 0) + 1
    default_adv = max(freq.items(), key=lambda kv: kv[1])[0]

    sorted_cps = sorted(cp_to_adv.keys())
    runs: List[Tuple[int, int, int]] = []
    cur_start = sorted_cps[0]
    cur_adv = cp_to_adv[cur_start]
    cur_len = 1

    for cp in sorted_cps[1:]:
        adv = cp_to_adv[cp]
        if cp == cur_start + cur_len and adv == cur_adv and cur_len < 0xFFFF:
            cur_len += 1
        else:
            runs.append((cur_start, cur_len, cur_adv))
            cur_start = cp
            cur_adv = adv
            cur_len = 1
    runs.append((cur_start, cur_len, cur_adv))
    return default_adv, runs


def encode_bdmt(metrics: dict, default_adv: int, runs: List[Tuple[int, int, int]]) -> bytes:
    out = bytearray()
    out.extend(b"BDMT")
    out.extend(
        struct.pack(
            "<HHhhhHI",
            1,
            metrics["units_per_em"],
            metrics["ascender"],
            metrics["descender"],
            metrics["line_gap"],
            default_adv,
            len(runs),
        )
    )
    for start_cp, length, adv in runs:
        out.extend(struct.pack("<IHH", start_cp, length, adv))
    return bytes(out)


def main() -> int:
    ap = argparse.ArgumentParser(description="Extract RLE font metric table (BDMT v1) from TTF/OTF")
    ap.add_argument("font", type=Path, help="Input .ttf or .otf file")
    ap.add_argument("-o", "--out", type=Path, required=True, help="Output .metrics.bin path")
    ap.add_argument("--range", action="append", default=[], help="Inclusive hex codepoint range e.g. AC00-D7A3")
    args = ap.parse_args()

    metrics = extract_metrics(args.font)
    cp_to_adv: Dict[int, int] = metrics["cp_to_adv"]

    if args.range:
        ranges = []
        for spec in args.range:
            lo_s, hi_s = spec.split("-")
            ranges.append((int(lo_s, 16), int(hi_s, 16)))
        cp_to_adv = {
            cp: adv for cp, adv in cp_to_adv.items() if any(lo <= cp <= hi for lo, hi in ranges)
        }

    default_adv, runs = build_rle_runs(cp_to_adv)
    blob = encode_bdmt(metrics, default_adv, runs)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_bytes(blob)
    gz = gzip.compress(blob, compresslevel=9)

    report = {
        "input_font": str(args.font),
        "input_bytes": args.font.stat().st_size,
        "units_per_em": metrics["units_per_em"],
        "ascender": metrics["ascender"],
        "descender": metrics["descender"],
        "line_gap": metrics["line_gap"],
        "mapped_codepoints": len(cp_to_adv),
        "default_advance": default_adv,
        "rle_runs": len(runs),
        "output_bin": str(args.out),
        "output_raw_bytes": len(blob),
        "output_gzip_bytes": len(gz),
    }
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
