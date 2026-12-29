#!/usr/bin/env python3
"""
Strict PDF 1.7 Validator & ToUnicode CMap Roundtrip Checker for Blood Diagram Engine.
Verifies:
  1. %PDF-1.7 header, %%EOF trailer, /Root & /Pages structure
  2. Exact 10-digit xref table offsets matching every indirect object header (`N 0 obj`)
  3. Every `/Filter /FlateDecode` stream decompresses cleanly via RFC 1950 zlib and ends with `endstream`
  4. ZERO literal `?`-fallback corruption (e.g. `(????) Tj` or unmapped ToUnicode GIDs)
  5. `/ToUnicode` CMap decodes back to all expected Unicode strings (Latin, Korean Hangul, Math)
"""

import json
import re
import sys
import zlib
from pathlib import Path


def parse_tounicode(cmap_text: str) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for m in re.finditer(r"<([0-9A-Fa-f]{4})>\s*<([0-9A-Fa-f]{4,8})>", cmap_text):
        gid_hex = m.group(1).upper()
        u_hex = m.group(2).upper()
        raw = bytes.fromhex(u_hex)
        mapping[gid_hex] = raw.decode("utf-16-be")
    return mapping


def validate_pdf(path: Path, expect_substrings: list[str]) -> dict:
    data = path.read_bytes()
    assert data.startswith(b"%PDF-1.7\n"), "Missing %PDF-1.7 header"
    assert data.rstrip().endswith(b"%%EOF"), "Missing %%EOF trailer"
    assert b"/Type /Catalog" in data and b"/Type /Pages" in data, "Missing Catalog/Pages objects"

    m_start = re.search(rb"startxref\s+(\d+)\s+%%EOF", data)
    assert m_start, "Missing startxref"
    xref_off = int(m_start.group(1))
    assert data[xref_off : xref_off + 4] == b"xref", f"xref not at offset {xref_off}"

    xref_block = data[xref_off:m_start.start()].decode("latin1")
    xref_lines = [ln.strip() for ln in xref_block.splitlines() if ln.strip()]
    m_hdr = re.match(r"0\s+(\d+)", xref_lines[1])
    assert m_hdr, "Malformed xref range header"
    obj_count = int(m_hdr.group(1)) - 1

    checked_offsets = 0
    for idx in range(1, obj_count + 1):
        entry = xref_lines[2 + idx]
        off = int(entry.split()[0])
        expected_prefix = f"{idx} 0 obj".encode("latin1")
        assert data[off : off + len(expected_prefix)] == expected_prefix, (
            f"Object {idx} not at xref offset {off}: found {data[off:off+20]!r}"
        )
        checked_offsets += 1

    streams_ok = 0
    tounicode_maps: list[dict[str, str]] = []
    content_streams: list[str] = []

    for m in re.finditer(rb"<<(.*?/FlateDecode.*?)>>\s*stream\r?\n", data, flags=re.DOTALL):
        dict_bytes = m.group(1)
        m_len = re.search(rb"/Length\s+(\d+)", dict_bytes)
        assert m_len, "Stream missing /Length"
        slen = int(m_len.group(1))
        sstart = m.end()
        comp = data[sstart : sstart + slen]
        tail = data[sstart + slen : sstart + slen + 16]
        assert b"endstream" in tail, f"Missing endstream after stream at {sstart}"
        raw = zlib.decompress(comp)
        streams_ok += 1
        if b"begincmap" in raw:
            tounicode_maps.append(parse_tounicode(raw.decode("latin1")))
        elif b"/Length1" not in dict_bytes:
            content_streams.append(raw.decode("latin1", errors="replace"))

    merged_map: dict[str, str] = {}
    for tm in tounicode_maps:
        merged_map.update(tm)

    decoded_texts: list[str] = []
    unmapped_gids = 0
    literal_qmark_runs = 0
    for cs in content_streams:
        for hm in re.finditer(r"<([0-9A-Fa-f]+)>\s*Tj", cs):
            hx = hm.group(1).upper()
            chars = []
            for i in range(0, len(hx), 4):
                g = hx[i : i + 4]
                if g not in merged_map:
                    unmapped_gids += 1
                    chars.append("\ufffd")
                else:
                    chars.append(merged_map[g])
            decoded_texts.append("".join(chars))
        for lm in re.finditer(r"\(([^)]*)\)\s*Tj", cs):
            txt = lm.group(1)
            if "??" in txt:
                literal_qmark_runs += 1
            decoded_texts.append(txt)

    joined = " | ".join(decoded_texts)
    missing = [s for s in expect_substrings if s not in joined]

    result = {
        "pdf_path": str(path),
        "bytes": len(data),
        "xref_objects_verified": checked_offsets,
        "flate_streams_decompressed": streams_ok,
        "tounicode_cmaps": len(tounicode_maps),
        "tounicode_entries": len(merged_map),
        "unmapped_gids": unmapped_gids,
        "literal_qmark_fallback_runs": literal_qmark_runs,
        "decoded_text_preview": joined[:200],
        "expected_missing": missing,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if unmapped_gids > 0 or literal_qmark_runs > 0:
        print(
            f"FAIL: PDF text corruption detected (unmapped_gids={unmapped_gids}, literal_qmark_runs={literal_qmark_runs})",
            file=sys.stderr,
        )
        sys.exit(1)
    if missing:
        print(f"FAIL: missing expected decoded Unicode strings: {missing}", file=sys.stderr)
        sys.exit(1)
    return result


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python verify_pdf.py <file.pdf> [expected_str...]", file=sys.stderr)
        sys.exit(2)
    validate_pdf(Path(sys.argv[1]), sys.argv[2:])
