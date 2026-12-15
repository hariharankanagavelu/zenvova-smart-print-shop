import copy
import io
import os
import re
from typing import Any

from pypdf import PageObject, PdfReader, PdfWriter
from pypdf.generic import ContentStream, DecodedStreamObject, NameObject

DEFAULT_BORDER_CONFIG: dict[str, Any] = {
    "margin_ratio": float(os.getenv("BLANK_BACK_DEFAULT_MARGIN_RATIO", "0.04")),
    "min_margin_pt": float(os.getenv("BLANK_BACK_DEFAULT_MIN_MARGIN_PT", "18.0")),
    "max_margin_pt": float(os.getenv("BLANK_BACK_DEFAULT_MAX_MARGIN_PT", "42.0")),
    "line_width_pt": float(os.getenv("BLANK_BACK_DEFAULT_LINE_WIDTH_PT", "1.5")),
    "stroke_rgb": (0.173, 0.208, 0.251),  # ZENVOVA Charcoal #2C3540
}


def parse_page_selection(expr: str | None, total_pages: int) -> list[int]:
    if total_pages < 1:
        raise ValueError("PDF contains no pages.")
    raw = (expr or "").strip()
    if not raw:
        return list(range(1, total_pages + 1))

    selected: list[int] = []
    seen: set[int] = set()
    tokens = [tok.strip() for tok in raw.split(",")]
    if any(not tok for tok in tokens):
        raise ValueError("Remove extra commas from page selection.")

    for tok in tokens:
        if re.fullmatch(r"\d+", tok):
            page = int(tok)
            if page < 1 or page > total_pages:
                raise ValueError(f"Page {page} is out of range (1–{total_pages}).")
            if page in seen:
                raise ValueError(f"Duplicate page {page} is not allowed.")
            seen.add(page)
            selected.append(page)
        elif re.fullmatch(r"\d+\s*-\s*\d+", tok):
            start_str, end_str = [p.strip() for p in tok.split("-", 1)]
            start, end = int(start_str), int(end_str)
            if start < 1 or end > total_pages or start > end:
                raise ValueError(f"Invalid page range '{tok}'. Valid range is 1–{total_pages}.")
            for page in range(start, end + 1):
                if page in seen:
                    raise ValueError(f"Duplicate page {page} in range '{tok}'.")
                seen.add(page)
                selected.append(page)
        else:
            raise ValueError(f"Invalid page token '{tok}'. Use pages like 2, 5, 8 or 1-5.")

    if not selected:
        raise ValueError("Select at least one page.")
    return selected


def apply_reverse_side_pairing(pages: list[int], reverse_expr: str | None) -> list[int]:
    raw = (reverse_expr or "").strip()
    if not raw:
        return list(pages)
    reverse_list = parse_page_selection(raw, max(pages) if pages else 1)
    # Validate that reverse pages exist inside selected pages without duplicates
    page_set = set(pages)
    if any(p not in page_set for p in reverse_list):
        raise ValueError("Reverse-side pages must be included in your selected printable pages.")
    # Pair front/back sheets cleanly: user-supplied reverse order defines back pages of early sheets;
    # remaining selected pages fill remaining slots in ascending order without altering non-targeted pages.
    used_reverse = set(reverse_list)
    remaining_fronts = [p for p in pages if p not in used_reverse]
    result: list[int] = []
    f_idx = 0
    r_idx = 0
    while f_idx < len(remaining_fronts) or r_idx < len(reverse_list):
        if f_idx < len(remaining_fronts):
            result.append(remaining_fronts[f_idx])
            f_idx += 1
        if r_idx < len(reverse_list):
            result.append(reverse_list[r_idx])
            r_idx += 1
    return result


def _mul_matrix(m1: list[float], m2: list[float]) -> list[float]:
    a1, b1, c1, d1, e1, f1 = m1
    a2, b2, c2, d2, e2, f2 = m2
    return [
        a1 * a2 + b1 * c2,
        a1 * b2 + b1 * d2,
        c1 * a2 + d1 * c2,
        c1 * b2 + d1 * d2,
        e1 * a2 + f1 * c2 + e2,
        e1 * b2 + f1 * d2 + f2,
    ]


def _apply_matrix(ctm: list[float], x: float, y: float) -> tuple[float, float]:
    a, b, c, d, e, f = ctm
    return (a * x + c * y + e, b * x + d * y + f)


def _format_stroke_op(color_kind: str, color_vals: tuple[float, ...]) -> str:
    if color_kind == "rgb" and len(color_vals) == 3:
        return f"{color_vals[0]:.4f} {color_vals[1]:.4f} {color_vals[2]:.4f} RG"
    if color_kind == "gray" and len(color_vals) == 1:
        return f"{color_vals[0]:.4f} G"
    if color_kind == "cmyk" and len(color_vals) == 4:
        return f"{color_vals[0]:.4f} {color_vals[1]:.4f} {color_vals[2]:.4f} {color_vals[3]:.4f} K"
    r, g, b = DEFAULT_BORDER_CONFIG["stroke_rgb"]
    return f"{r:.4f} {g:.4f} {b:.4f} RG"


def _to_rgb_hex(color_kind: str, color_vals: tuple[float, ...]) -> str:
    if color_kind == "rgb" and len(color_vals) == 3:
        r, g, b = [max(0, min(255, int(round(v * 255)))) for v in color_vals]
        return f"#{r:02X}{g:02X}{b:02X}"
    if color_kind == "gray" and len(color_vals) == 1:
        g = max(0, min(255, int(round(color_vals[0] * 255))))
        return f"#{g:02X}{g:02X}{g:02X}"
    if color_kind == "cmyk" and len(color_vals) == 4:
        c, m, y, k = color_vals
        r = max(0, min(255, int(round(255 * (1 - c) * (1 - k)))))
        g = max(0, min(255, int(round(255 * (1 - m) * (1 - k)))))
        b = max(0, min(255, int(round(255 * (1 - y) * (1 - k)))))
        return f"#{r:02X}{g:02X}{b:02X}"
    return "#2C3540"


def _is_dark_or_visible_stroke(color_kind: str, color_vals: tuple[float, ...]) -> bool:
    if color_kind == "rgb" and len(color_vals) == 3:
        return not all(v >= 0.985 for v in color_vals)
    if color_kind == "gray" and len(color_vals) == 1:
        return color_vals[0] < 0.985
    if color_kind == "cmyk" and len(color_vals) == 4:
        return any(v > 0.015 for v in color_vals)
    return True


def _resolve_xobject(obj: Any) -> Any:
    try:
        return obj.get_object() if hasattr(obj, "get_object") else obj
    except Exception:
        return None


def _collect_border_candidates(
    reader: PdfReader,
    stream_owner: Any,
    box_x0: float,
    box_y0: float,
    box_w: float,
    box_h: float,
    initial_ctm: list[float],
    depth: int = 0,
    seen_ids: set[int] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if depth > 4:
        return [], []
    if seen_ids is None:
        seen_ids = set()

    boxes: list[dict[str, Any]] = []
    segments: list[dict[str, Any]] = []

    try:
        contents = stream_owner.get_contents() if hasattr(stream_owner, "get_contents") else stream_owner
        if contents is None:
            return [], []
        cstream = ContentStream(contents, reader)
    except Exception:
        return [], []

    resources = stream_owner.get("/Resources") if hasattr(stream_owner, "get") else None
    resources = _resolve_xobject(resources) if resources is not None else {}
    xobjects = _resolve_xobject(resources.get("/XObject")) if isinstance(resources, dict) and resources.get("/XObject") else {}

    state_stack: list[dict[str, Any]] = []
    state: dict[str, Any] = {
        "ctm": list(initial_ctm),
        "lw": 1.0,
        "stroke_kind": "gray",
        "stroke_vals": (0.0,),
        "fill_kind": "gray",
        "fill_vals": (0.0,),
        "dash_arr": [],
        "dash_phase": 0.0,
    }

    current_subpaths: list[list[tuple[float, float]]] = []
    current_rects: list[tuple[float, float, float, float]] = []

    def _scaled_lw() -> float:
        a, b, c, d, _, _ = state["ctm"]
        sx = (a * a + b * b) ** 0.5
        sy = (c * c + d * d) ** 0.5
        scale = (sx + sy) / 2.0 if (sx + sy) > 0 else 1.0
        return max(0.5, min(12.0, float(state["lw"]) * scale))

    def _is_perimeter_box(x: float, y: float, w: float, h: float) -> bool:
        if w <= 0 or h <= 0:
            return False
        if w < 0.55 * box_w or h < 0.55 * box_h:
            return False
        if w > 1.05 * box_w or h > 1.05 * box_h:
            return False
        if x < box_x0 - 15 or y < box_y0 - 15:
            return False
        if x + w > box_x0 + box_w + 15 or y + h > box_y0 + box_h + 15:
            return False
        return True

    def _record_box(rx: float, ry: float, rw: float, rh: float, lw: float, ckind: str, cvals: tuple[float, ...], dash_arr: list[float], dash_phase: float):
        if not _is_perimeter_box(rx, ry, rw, rh):
            return
        if not _is_dark_or_visible_stroke(ckind, cvals):
            return
        boxes.append({
            "x": round(rx, 2),
            "y": round(ry, 2),
            "width": round(rw, 2),
            "height": round(rh, 2),
            "line_width": round(lw, 2),
            "stroke_op": _format_stroke_op(ckind, cvals),
            "color_hex": _to_rgb_hex(ckind, cvals),
            "dash_array": list(dash_arr),
            "dash_phase": round(float(dash_phase), 2),
        })

    def _flush_paint(do_stroke: bool, do_fill: bool, close_first: bool = False):
        nonlocal current_rects, current_subpaths
        if do_stroke:
            lw = _scaled_lw()
            for (rx, ry, rw, rh) in current_rects:
                p1 = _apply_matrix(state["ctm"], rx, ry)
                p2 = _apply_matrix(state["ctm"], rx + rw, ry + rh)
                bx0, bx1 = min(p1[0], p2[0]), max(p1[0], p2[0])
                by0, by1 = min(p1[1], p2[1]), max(p1[1], p2[1])
                _record_box(bx0, by0, bx1 - bx0, by1 - by0, lw, state["stroke_kind"], state["stroke_vals"], state["dash_arr"], state["dash_phase"])
            for pts in current_subpaths:
                if len(pts) >= 4:
                    tpts = [_apply_matrix(state["ctm"], px, py) for px, py in pts]
                    xs = [p[0] for p in tpts]
                    ys = [p[1] for p in tpts]
                    bx0, bx1 = min(xs), max(xs)
                    by0, by1 = min(ys), max(ys)
                    tol = 3.0
                    on_edge = all(
                        abs(px - bx0) <= tol or abs(px - bx1) <= tol or abs(py - by0) <= tol or abs(py - by1) <= tol
                        for px, py in tpts
                    )
                    if on_edge and (close_first or len(tpts) >= 4):
                        _record_box(bx0, by0, bx1 - bx0, by1 - by0, lw, state["stroke_kind"], state["stroke_vals"], state["dash_arr"], state["dash_phase"])
                elif len(pts) == 2:
                    p1 = _apply_matrix(state["ctm"], pts[0][0], pts[0][1])
                    p2 = _apply_matrix(state["ctm"], pts[1][0], pts[1][1])
                    segments.append({
                        "x1": p1[0], "y1": p1[1], "x2": p2[0], "y2": p2[1],
                        "lw": lw, "kind": state["stroke_kind"], "vals": state["stroke_vals"],
                        "dash_arr": list(state["dash_arr"]), "dash_phase": state["dash_phase"],
                    })
        if do_fill and not do_stroke:
            for (rx, ry, rw, rh) in current_rects:
                p1 = _apply_matrix(state["ctm"], rx, ry)
                p2 = _apply_matrix(state["ctm"], rx + rw, ry + rh)
                bx0, bx1 = min(p1[0], p2[0]), max(p1[0], p2[0])
                by0, by1 = min(p1[1], p2[1]), max(p1[1], p2[1])
                bw, bh = bx1 - bx0, by1 - by0
                if bw >= 0.55 * box_w and 0.3 <= bh <= 14.0 and _is_dark_or_visible_stroke(state["fill_kind"], state["fill_vals"]):
                    cy = (by0 + by1) / 2.0
                    segments.append({"x1": bx0, "y1": cy, "x2": bx1, "y2": cy, "lw": bh, "kind": state["fill_kind"], "vals": state["fill_vals"], "dash_arr": [], "dash_phase": 0.0})
                elif bh >= 0.55 * box_h and 0.3 <= bw <= 14.0 and _is_dark_or_visible_stroke(state["fill_kind"], state["fill_vals"]):
                    cx = (bx0 + bx1) / 2.0
                    segments.append({"x1": cx, "y1": by0, "x2": cx, "y2": by1, "lw": bw, "kind": state["fill_kind"], "vals": state["fill_vals"], "dash_arr": [], "dash_phase": 0.0})

        current_rects = []
        current_subpaths = []

    for operands, operator in cstream.operations:
        op = operator.decode("latin1") if isinstance(operator, bytes) else str(operator)
        if op == "q":
            state_stack.append(copy.deepcopy(state))
        elif op == "Q":
            if state_stack:
                state = state_stack.pop()
        elif op == "cm" and len(operands) == 6:
            mat = [float(v) for v in operands]
            state["ctm"] = _mul_matrix(mat, state["ctm"])
        elif op == "w" and len(operands) == 1:
            state["lw"] = float(operands[0])
        elif op == "d" and len(operands) == 2:
            try:
                state["dash_arr"] = [float(x) for x in operands[0]]
                state["dash_phase"] = float(operands[1])
            except Exception:
                state["dash_arr"] = []
                state["dash_phase"] = 0.0
        elif op == "RG" and len(operands) == 3:
            state["stroke_kind"] = "rgb"
            state["stroke_vals"] = tuple(float(v) for v in operands)
        elif op == "G" and len(operands) == 1:
            state["stroke_kind"] = "gray"
            state["stroke_vals"] = (float(operands[0]),)
        elif op == "K" and len(operands) == 4:
            state["stroke_kind"] = "cmyk"
            state["stroke_vals"] = tuple(float(v) for v in operands)
        elif op == "rg" and len(operands) == 3:
            state["fill_kind"] = "rgb"
            state["fill_vals"] = tuple(float(v) for v in operands)
        elif op == "g" and len(operands) == 1:
            state["fill_kind"] = "gray"
            state["fill_vals"] = (float(operands[0]),)
        elif op == "k" and len(operands) == 4:
            state["fill_kind"] = "cmyk"
            state["fill_vals"] = tuple(float(v) for v in operands)
        elif op == "re" and len(operands) == 4:
            current_rects.append(tuple(float(v) for v in operands))
        elif op == "m" and len(operands) == 2:
            current_subpaths.append([(float(operands[0]), float(operands[1]))])
        elif op == "l" and len(operands) == 2:
            if not current_subpaths:
                current_subpaths.append([])
            current_subpaths[-1].append((float(operands[0]), float(operands[1])))
        elif op == "h":
            if current_subpaths and current_subpaths[-1]:
                current_subpaths[-1].append(current_subpaths[-1][0])
        elif op in ("S", "s"):
            _flush_paint(do_stroke=True, do_fill=False, close_first=(op == "s"))
        elif op in ("B", "b", "B*", "b*"):
            _flush_paint(do_stroke=True, do_fill=True, close_first=(op in ("b", "b*")))
        elif op in ("f", "F", "f*"):
            _flush_paint(do_stroke=False, do_fill=True)
        elif op == "n":
            current_rects = []
            current_subpaths = []
        elif op == "Do" and len(operands) == 1 and isinstance(xobjects, dict):
            xname = operands[0]
            xobj = _resolve_xobject(xobjects.get(xname))
            if xobj is not None and xobj.get("/Subtype") == NameObject("/Form"):
                obj_key = id(xobj)
                if obj_key not in seen_ids:
                    seen_ids.add(obj_key)
                    raw_mat = xobj.get("/Matrix")
                    form_mat = [float(v) for v in raw_mat] if raw_mat and len(raw_mat) == 6 else [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
                    sub_ctm = _mul_matrix(form_mat, state["ctm"])
                    sub_boxes, sub_segs = _collect_border_candidates(
                        reader, xobj, box_x0, box_y0, box_w, box_h, sub_ctm, depth + 1, seen_ids
                    )
                    boxes.extend(sub_boxes)
                    segments.extend(sub_segs)

    return boxes, segments


def _reconstruct_box_from_segments(
    segments: list[dict[str, Any]],
    box_x0: float,
    box_y0: float,
    box_w: float,
    box_h: float,
) -> list[dict[str, Any]]:
    horz = [
        s for s in segments
        if abs(s["y1"] - s["y2"]) <= 2.5 and abs(s["x2"] - s["x1"]) >= 0.55 * box_w
    ]
    vert = [
        s for s in segments
        if abs(s["x1"] - s["x2"]) <= 2.5 and abs(s["y2"] - s["y1"]) >= 0.55 * box_h
    ]
    if len(horz) < 2 or len(vert) < 2:
        return []

    tops = [s for s in horz if (s["y1"] + s["y2"]) / 2.0 >= box_y0 + 0.65 * box_h]
    bottoms = [s for s in horz if (s["y1"] + s["y2"]) / 2.0 <= box_y0 + 0.35 * box_h]
    lefts = [s for s in vert if (s["x1"] + s["x2"]) / 2.0 <= box_x0 + 0.35 * box_w]
    rights = [s for s in vert if (s["x1"] + s["x2"]) / 2.0 >= box_x0 + 0.65 * box_w]
    if not (tops and bottoms and lefts and rights):
        return []

    top = max(tops, key=lambda s: (s["y1"] + s["y2"]) / 2.0)
    bottom = min(bottoms, key=lambda s: (s["y1"] + s["y2"]) / 2.0)
    left = min(lefts, key=lambda s: (s["x1"] + s["x2"]) / 2.0)
    right = max(rights, key=lambda s: (s["x1"] + s["x2"]) / 2.0)

    bx0 = (left["x1"] + left["x2"]) / 2.0
    bx1 = (right["x1"] + right["x2"]) / 2.0
    by0 = (bottom["y1"] + bottom["y2"]) / 2.0
    by1 = (top["y1"] + top["y2"]) / 2.0
    if bx1 - bx0 < 0.55 * box_w or by1 - by0 < 0.55 * box_h:
        return []

    return [{
        "x": round(bx0, 2),
        "y": round(by0, 2),
        "width": round(bx1 - bx0, 2),
        "height": round(by1 - by0, 2),
        "line_width": round(float(top["lw"]), 2),
        "stroke_op": _format_stroke_op(top["kind"], top["vals"]),
        "color_hex": _to_rgb_hex(top["kind"], top["vals"]),
        "dash_array": list(top.get("dash_arr") or []),
        "dash_phase": round(float(top.get("dash_phase") or 0.0), 2),
    }]


def inspect_page_border(reader: PdfReader, page: Any, extra_pages: list[Any] | None = None) -> dict[str, Any]:
    ref_box = page.cropbox if page.get("/CropBox") is not None else page.mediabox
    box_x0 = float(ref_box.left)
    box_y0 = float(ref_box.bottom)
    box_w = float(ref_box.width)
    box_h = float(ref_box.height)
    rotate = int(page.get("/Rotate", 0)) % 360

    unique_boxes: list[dict[str, Any]] = []
    scan_pages = [page] + [p for p in (extra_pages or []) if p is not None]
    for candidate_page in scan_pages:
        c_box = candidate_page.cropbox if candidate_page.get("/CropBox") is not None else candidate_page.mediabox
        cx0, cy0 = float(c_box.left), float(c_box.bottom)
        cw, ch = float(c_box.width), float(c_box.height)
        boxes, segments = _collect_border_candidates(
            reader, candidate_page, cx0, cy0, cw, ch, [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
        )
        if not boxes and segments:
            boxes = _reconstruct_box_from_segments(segments, cx0, cy0, cw, ch)
        if boxes:
            seen_keys: set[tuple[Any, ...]] = set()
            for b in sorted(boxes, key=lambda item: item["width"] * item["height"], reverse=True):
                # Normalize proportionally onto target box if source page size differs slightly
                sx = box_w / cw if cw > 0 else 1.0
                sy = box_h / ch if ch > 0 else 1.0
                nb = {
                    **b,
                    "x": round(box_x0 + (b["x"] - cx0) * sx, 2),
                    "y": round(box_y0 + (b["y"] - cy0) * sy, 2),
                    "width": round(b["width"] * sx, 2),
                    "height": round(b["height"] * sy, 2),
                }
                key = (round(nb["x"], 1), round(nb["y"], 1), round(nb["width"], 1), round(nb["height"], 1), round(nb["line_width"], 1))
                if key not in seen_keys:
                    seen_keys.add(key)
                    unique_boxes.append(nb)
            unique_boxes = unique_boxes[:4]
            if unique_boxes:
                break

    if unique_boxes:
        return {
            "detected": True,
            "source": "detected",
            "page_x0": round(box_x0, 2),
            "page_y0": round(box_y0, 2),
            "page_width": round(box_w, 2),
            "page_height": round(box_h, 2),
            "rotate": rotate,
            "borders": unique_boxes,
        }

    return build_default_border_for_page(box_x0, box_y0, box_w, box_h, rotate)


def build_default_border_for_page(
    box_x0: float, box_y0: float, box_w: float, box_h: float, rotate: int = 0
) -> dict[str, Any]:
    margin = min(
        DEFAULT_BORDER_CONFIG["max_margin_pt"],
        max(DEFAULT_BORDER_CONFIG["min_margin_pt"], min(box_w, box_h) * DEFAULT_BORDER_CONFIG["margin_ratio"]),
    )
    r, g, b = DEFAULT_BORDER_CONFIG["stroke_rgb"]
    default_box = {
        "x": round(box_x0 + margin, 2),
        "y": round(box_y0 + margin, 2),
        "width": round(max(10.0, box_w - 2 * margin), 2),
        "height": round(max(10.0, box_h - 2 * margin), 2),
        "line_width": round(DEFAULT_BORDER_CONFIG["line_width_pt"], 2),
        "stroke_op": _format_stroke_op("rgb", (r, g, b)),
        "color_hex": _to_rgb_hex("rgb", (r, g, b)),
        "dash_array": [],
        "dash_phase": 0.0,
    }
    return {
        "detected": False,
        "source": "default",
        "page_x0": round(box_x0, 2),
        "page_y0": round(box_y0, 2),
        "page_width": round(box_w, 2),
        "page_height": round(box_h, 2),
        "rotate": rotate,
        "borders": [default_box],
    }


def build_matching_border_stream(border_info: dict[str, Any]) -> bytes:
    lines: list[str] = []
    for box in border_info.get("borders") or []:
        lines.append("q")
        lines.append(f"{float(box['line_width']):.3f} w")
        dash = box.get("dash_array") or []
        if dash:
            arr_str = " ".join(f"{float(d):.2f}" for d in dash)
            lines.append(f"[{arr_str}] {float(box.get('dash_phase', 0.0)):.2f} d")
        else:
            lines.append("[] 0 d")
        lines.append(str(box["stroke_op"]))
        lines.append(
            f"{float(box['x']):.3f} {float(box['y']):.3f} "
            f"{float(box['width']):.3f} {float(box['height']):.3f} re S"
        )
        lines.append("Q")
    return "\n".join(lines).encode("latin1")


def _scaled_frame(page: Any, border_info: dict[str, Any]) -> list[dict[str, Any]]:
    box = page.cropbox if page.get("/CropBox") is not None else page.mediabox
    bx0, by0, bw, bh = float(box.left), float(box.bottom), float(box.width), float(box.height)
    ref_w = float(border_info.get("page_width") or bw)
    ref_h = float(border_info.get("page_height") or bh)
    ref_x0 = float(border_info.get("page_x0") or 0.0)
    ref_y0 = float(border_info.get("page_y0") or 0.0)

    sx = bw / ref_w if ref_w > 0 else 1.0
    sy = bh / ref_h if ref_h > 0 else 1.0
    return [
        {
            **b,
            "x": round(bx0 + (float(b["x"]) - ref_x0) * sx, 2),
            "y": round(by0 + (float(b["y"]) - ref_y0) * sy, 2),
            "width": round(float(b["width"]) * sx, 2),
            "height": round(float(b["height"]) * sy, 2),
        }
        for b in (border_info.get("borders") or [])
    ]


def _overlay_border_on_page(page: Any, border_info: dict[str, Any]) -> None:
    scaled_borders = _scaled_frame(page, border_info)
    overlay_page = PageObject.create_blank_page(width=float(page.mediabox.width), height=float(page.mediabox.height))
    overlay_page.mediabox.lower_left = (float(page.mediabox.left), float(page.mediabox.bottom))
    overlay_page.mediabox.upper_right = (float(page.mediabox.right), float(page.mediabox.top))
    stream = DecodedStreamObject()
    stream.set_data(build_matching_border_stream({"borders": scaled_borders}))
    overlay_page[NameObject("/Contents")] = stream
    page.merge_page(overlay_page, over=False)


def transform_pdf_pages(
    pdf_bytes: bytes,
    selected_pages_expr: str | None = None,
    reverse_pages_expr: str | None = None,
    add_blank_after_page_one: bool = False,
    consistent_border: bool = False,
) -> tuple[bytes, dict[str, Any]]:
    reader = PdfReader(io.BytesIO(pdf_bytes), strict=True)
    if reader.is_encrypted:
        raise ValueError("Encrypted PDFs are not supported.")
    orig_count = len(reader.pages)
    if orig_count < 1:
        raise ValueError("PDF contains no pages.")

    chosen_pages = parse_page_selection(selected_pages_expr, orig_count)
    if reverse_pages_expr and reverse_pages_expr.strip():
        chosen_pages = apply_reverse_side_pairing(chosen_pages, reverse_pages_expr)

    first_page = reader.pages[chosen_pages[0] - 1]
    # Prefer the original front pages, before inserting a blank.
    reference_pages = [reader.pages[idx] for idx in (2,) if idx < orig_count]
    border_info = inspect_page_border(reader, first_page, extra_pages=reference_pages)

    writer = PdfWriter()
    blank_count = 0

    for pos, page_num in enumerate(chosen_pages):
        writer.add_page(reader.pages[page_num - 1])
        if consistent_border:
            source = reader.pages[page_num - 1]
            own = inspect_page_border(reader, source)
            if not own["detected"]:
                _overlay_border_on_page(writer.pages[-1], border_info)
            elif build_matching_border_stream(own) != build_matching_border_stream(
                {"borders": _scaled_frame(source, border_info)}
            ):
                # Erasing an embedded frame may erase artwork. Never stack different frames.
                raise ValueError(f"Page {page_num} has a different embedded border. Use a border-free PDF.")

        if pos == 0 and add_blank_after_page_one:
            blank_page = PageObject.create_blank_page(
                width=float(first_page.mediabox.width),
                height=float(first_page.mediabox.height),
            )
            blank_page.mediabox.lower_left = (float(first_page.mediabox.left), float(first_page.mediabox.bottom))
            blank_page.mediabox.upper_right = (float(first_page.mediabox.right), float(first_page.mediabox.top))
            if first_page.get("/CropBox") is not None:
                blank_page.cropbox.lower_left = (float(first_page.cropbox.left), float(first_page.cropbox.bottom))
                blank_page.cropbox.upper_right = (float(first_page.cropbox.right), float(first_page.cropbox.top))
            if int(first_page.get("/Rotate", 0)) % 360 != 0:
                blank_page.rotate(int(first_page.get("/Rotate", 0)) % 360)

            if "/UserUnit" in first_page:
                blank_page[NameObject("/UserUnit")] = first_page["/UserUnit"]
            writer.add_page(blank_page)
            if consistent_border:
                _overlay_border_on_page(writer.pages[-1], border_info)
            blank_count += 1

    out_buf = io.BytesIO()
    writer.write(out_buf)
    out_bytes = out_buf.getvalue()

    summary = {
        "original_page_count": orig_count,
        "selected_page_count": len(chosen_pages),
        "selected_pages": chosen_pages,
        "blank_pages_inserted": blank_count,
        "final_page_count": len(chosen_pages) + blank_count,
        "inserted_at_page": 2 if blank_count > 0 else None,
        "consistent_border": consistent_border,
        **border_info,
    }
    return out_bytes, summary


def insert_blank_back_page(pdf_bytes: bytes) -> tuple[bytes, dict[str, Any]]:
    return transform_pdf_pages(pdf_bytes, add_blank_after_page_one=True)
