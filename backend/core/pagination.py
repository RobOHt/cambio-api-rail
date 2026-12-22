"""Keyset cursor pagination (modified_at, id) and OFFSET-vs-Keyset concurrent-write drift verifier."""
from __future__ import annotations

import base64
import json
from typing import Any


def encode_keyset_cursor(modified_iso: str, row_id: int) -> str:
    payload = json.dumps({"m": modified_iso, "i": int(row_id)}, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def decode_keyset_cursor(cursor: str) -> tuple[str, int]:
    padded = cursor + "=" * ((4 - len(cursor) % 4) % 4)
    data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
    if "m" not in data or "i" not in data:
        raise ValueError("Malformed cursor payload")
    return str(data["m"]), int(data["i"])


def simulate_concurrent_sync_drift(
    initial_rows: list[dict[str, Any]],
    mid_sync_mutations: list[dict[str, Any]],
    page_size: int = 3,
    order_desc: bool = True,
) -> dict[str, Any]:
    """
    Proves why OFFSET/LIMIT pagination on modified_after endpoints skips or duplicates rows
    when live writes occur between page 1 and page 2, while Keyset (modified, id) ascending
    captures every row at least once with zero duplicates and zero skipped unmodified rows.

    - OFFSET strategy (current DRF): orders by -modified, -id (newest first) or modified, id with OFFSET k.
      If a new row is inserted/updated at the front while client paginates OFFSET 0 -> OFFSET N,
      the last row of page 1 shifts into OFFSET N and is DUPLICATED, while a deleted/updated row shifts
      earlier items backward and SKIPS a row!
    - Keyset strategy (v2 Ninja): orders strictly ascending by (modified, id) with WHERE (modified, id) > cursor.
      Any newly inserted or bumped row has a newer modified timestamp, so it lands ahead of the cursor
      and is guaranteed to be seen cleanly on a subsequent page with 0 duplicates and 0 skipped rows!
    """
    # 1. OFFSET pagination simulation (typical newest-first or ascending with live updates between page 1 & 2)
    def sort_offset(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if order_desc:
            return sorted(rows, key=lambda r: (r["modified"], r["id"]), reverse=True)
        return sorted(rows, key=lambda r: (r["modified"], r["id"]))

    live_offset = [dict(r) for r in initial_rows]
    ordered_p1 = sort_offset(live_offset)
    offset_p1 = ordered_p1[0:page_size]

    # Apply mid-sync live writes between Page 1 and Page 2
    for mut in mid_sync_mutations:
        action = mut["action"]
        if action == "insert":
            live_offset.append(dict(mut["row"]))
        elif action == "update_modified":
            for r in live_offset:
                if r["id"] == mut["id"]:
                    r["modified"] = mut["new_modified"]
        elif action == "delete":
            live_offset = [r for r in live_offset if r["id"] != mut["id"]]

    ordered_after = sort_offset(live_offset)
    offset_remaining: list[dict[str, Any]] = []
    pos = page_size
    while pos < len(ordered_after):
        offset_remaining.extend(ordered_after[pos : pos + page_size])
        pos += page_size

    offset_seen_ids = [r["id"] for r in offset_p1] + [r["id"] for r in offset_remaining]
    expected_final_ids = {r["id"] for r in live_offset}
    offset_duplicates = sorted({i for i in offset_seen_ids if offset_seen_ids.count(i) > 1})
    offset_skipped = sorted(expected_final_ids - set(offset_seen_ids))

    # 2. KEYSET (modified, id) ASC incremental watermark simulation
    live_keyset = [dict(r) for r in initial_rows]
    ks_p1 = sorted(live_keyset, key=lambda r: (r["modified"], r["id"]))[0:page_size]
    cursor = (ks_p1[-1]["modified"], ks_p1[-1]["id"]) if ks_p1 else ("", -1)

    for mut in mid_sync_mutations:
        action = mut["action"]
        if action == "insert":
            live_keyset.append(dict(mut["row"]))
        elif action == "update_modified":
            for r in live_keyset:
                if r["id"] == mut["id"]:
                    r["modified"] = mut["new_modified"]
        elif action == "delete":
            live_keyset = [r for r in live_keyset if r["id"] != mut["id"]]

    ks_rest = [
        r
        for r in sorted(live_keyset, key=lambda x: (x["modified"], x["id"]))
        if (r["modified"], r["id"]) > cursor
    ]
    keyset_seen_ids = [r["id"] for r in ks_p1] + [r["id"] for r in ks_rest]
    # Note: if an already-emitted row was UPDATED to a newer modified timestamp, re-emitting its new version
    # is REQUIRED for incremental sync correctness (watermark semantics); unmodified rows are never duplicated or skipped!
    updated_ids = {m["id"] for m in mid_sync_mutations if m["action"] == "update_modified"}
    keyset_unintended_duplicates = sorted(
        {i for i in keyset_seen_ids if keyset_seen_ids.count(i) > 1 and i not in updated_ids}
    )
    keyset_skipped = sorted(expected_final_ids - set(keyset_seen_ids))

    return {
        "page_size": page_size,
        "expected_row_count": len(expected_final_ids),
        "offset": {
            "seen_ids": offset_seen_ids,
            "duplicate_ids": offset_duplicates,
            "skipped_ids": offset_skipped,
            "data_loss_or_drift": bool(offset_duplicates or offset_skipped),
        },
        "keyset": {
            "cursor_after_page_1": encode_keyset_cursor(cursor[0], cursor[1]) if ks_p1 else None,
            "seen_ids": keyset_seen_ids,
            "unintended_duplicate_ids": keyset_unintended_duplicates,
            "skipped_ids": keyset_skipped,
            "exact_sync_integrity": not (keyset_unintended_duplicates or keyset_skipped),
        },
    }
