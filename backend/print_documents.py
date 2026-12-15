"""Read-only print exports. Source files and database records are never updated."""
import hashlib
import io
import json
import tempfile
import threading
import time
from pathlib import Path

from fastapi import Depends, HTTPException, Response
from pydantic import BaseModel, Field
from pypdf import PdfReader, PdfWriter, PageObject
from pypdf.generic import NameObject

from xenova_routes import HISTORICAL_STATUS_MAP


class BatchRequest(BaseModel):
    file_ids: list[str | int] = Field(min_length=2, max_length=100)
    expected: list[list[str | int]] = Field(min_length=2, max_length=100)


def check_shop(order, user):
    # Single-shop installation. Never infer access to a tenant-scoped record.
    shop = order.get("shop_id")
    if shop is not None and (not shop or str(shop) != str((user.app_metadata or {}).get("shop_id", ""))):
        raise HTTPException(403, "Order belongs to another shop.")
    if order.get("shopkeeper_id") is not None and str(order["shopkeeper_id"]) != str(user.id):
        raise HTTPException(403, "Order belongs to another shop.")


def load_order(db, oid):
    rows = db.table("orders").select("*,order_files(*)").eq("id", oid).limit(1).execute().data
    if not rows or str(rows[0]["id"]) != oid:
        raise HTTPException(404, "Order unavailable.")
    return rows[0]


def resolve_files(db, user, request):
    ids = list(map(str, request.file_ids))
    if any(not fid.isascii() or not fid.replace("-", "").isalnum() or len(fid)>64 for fid in ids):
        raise HTTPException(422, "Invalid file reference.")
    if len(set(ids)) != len(ids) or len(ids) != len(request.expected):
        raise HTTPException(422, "Choose distinct files.")
    links = db.table("order_files").select("id,order_id").in_("id", ids).execute().data
    lookup = {str(row["id"]): str(row["order_id"]) for row in links}
    orders, jobs, paths = {}, [], set()
    config = None
    for fid, expected in zip(ids, request.expected):
        if fid not in lookup:
            raise HTTPException(404, "File unavailable.")
        oid = lookup[fid]
        if oid not in orders:
            orders[oid] = load_order(db, oid)
        order = orders[oid]
        check_shop(order, user)
        files = order.get("order_files") or []
        file = next((f for f in files if str(f["id"]) == fid and str(f["order_id"]) == oid), None)
        if not file:
            raise HTTPException(404, "Order file unavailable.")
        name = file.get("original_filename") or fid
        if any(f.get("colour_mode") not in ("bw", "color") or f.get("colour_storage_path")
               or f.get("assembly_sequence") for f in files):
            raise HTTPException(422, f"{name}: use individual printing.")
        path = file.get("converted_storage_path") or file.get("storage_path") or ""
        parts = path.split("/")
        if (not order.get("student_id") or not order.get("order_code") or len(parts) != 3
                or parts[:2] != [str(order["student_id"]), order["order_code"]]
                or any(x in path for x in ("\\", "%", "?", "#")) or not path.lower().endswith(".pdf")
                or path in paths or (file.get("student_id") and file["student_id"] != order["student_id"])):
            raise HTTPException(403, f"{name}: cannot verify source ownership.")
        paths.add(path)
        paper, mode, sides, finish, count, copies = (file.get(k) for k in
            ("paper_size", "colour_mode", "print_sides", "finishing", "page_count", "copies"))
        instructions = order.get("special_instructions") or ""
        settings = (paper, mode, sides, finish, instructions)
        if (paper not in ("A3", "A4") or sides not in ("single", "double") or not finish
                or type(count) is not int or count < 1 or type(copies) is not int or not 1 <= copies <= 100
                or (config and settings != config)):
            raise HTTPException(422, f"{name}: incompatible print settings.")
        if not expected or [str(expected[0]), *expected[1:]] != [oid, paper, mode, sides, finish, count, copies, instructions]:
            raise HTTPException(409, f"{name}: settings changed. Refresh the queue.")
        config = settings
        jobs.append((path, name, count, copies, sides))
    for order in orders.values():
        status = HISTORICAL_STATUS_MAP.get(str(order.get("status")).lower())
        if status not in ("CONFIRMED", "PRINTING") or order.get("payment_status") not in ("paid", "simulated"):
            raise HTTPException(409, f"Order {order.get('order_code')}: no longer in the pending queue.")
    return jobs


def assemble(sources, filename):
    writer = PdfWriter()
    for data, name, count, copies, sides in sources:
        try:
            reader = PdfReader(io.BytesIO(data), strict=True)
            if reader.is_encrypted or len(reader.pages) != count:
                raise ValueError()
            for page in reader.pages:
                page.get_contents()
            for _ in range(copies):
                for page in reader.pages:
                    writer.add_page(page)
                if sides == "double" and count % 2:
                    last = reader.pages[-1]
                    blank = PageObject.create_blank_page(width=last.mediabox.width, height=last.mediabox.height)
                    for key in ("/MediaBox", "/CropBox", "/Rotate", "/UserUnit"):
                        if key in last:
                            blank[NameObject(key)] = last[key]
                    writer.add_page(blank)
        except Exception as exc:
            raise HTTPException(422, f"{name}: unreadable, protected or incorrect page count.") from exc
    writer.add_metadata({"/Title": filename})
    stream = io.BytesIO()
    writer.write(stream)
    stream.seek(0)
    if len(PdfReader(stream, strict=True).pages) != len(writer.pages):
        raise HTTPException(500, "Batch integrity check failed.")
    return stream.getvalue()


# Private, short-lived local files, outside all public and source storage paths.
_cache = tempfile.TemporaryDirectory(prefix="zenvova-")
_lock = threading.Lock()


def batch_pdf(db, bucket, user, request):
    jobs = resolve_files(db, user, request)
    if sum((n + (n % 2 if side == "double" else 0))*c for _, _, n, c, side in jobs) > 5000:
        raise HTTPException(413, "Split this selection into smaller batches (5,000 pages each).")
    sources, size = [], 0
    digest = hashlib.sha256(json.dumps([str(user.id), jobs]).encode())
    for path, name, count, copies, sides in jobs:
        try:
            data = db.storage.from_(bucket).download(path)
        except Exception as exc:
            raise HTTPException(422, f"{name}: source download failed.") from exc
        size += len(data)
        if size > 100 * 1024 * 1024:
            raise HTTPException(413, f"{name}: selection exceeds 100 MB.")
        digest.update(hashlib.sha256(data).digest())
        sources.append((data, name, count, copies, sides))
    filename = f"ZENVOVA-{digest.hexdigest()[:24]}.pdf"
    dest = Path(_cache.name) / filename
    with _lock:
        for old in dest.parent.glob("*.pdf"):
            if time.time() - old.stat().st_mtime > 900:
                old.unlink()
        if not dest.exists():
            cached = sorted(dest.parent.glob("*.pdf"), key=lambda p: p.stat().st_mtime)
            for stale in cached[:-7]:
                stale.unlink()
            pdf = assemble(sources, filename)
            tmp = dest.with_suffix(".tmp")
            try:
                tmp.write_bytes(pdf)
                tmp.replace(dest)
            finally:
                tmp.unlink(missing_ok=True)
        return attachment(dest.read_bytes(), filename)


def attachment(content, filename):
    return Response(content, media_type="application/pdf", headers={
        "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "private, no-store"})


def register_documents(app, db, bucket, require_shopkeeper, require_user, require_student, calculate):
    @app.post("/shopkeeper/print-batches")
    def print_batch(request: BatchRequest, shopkeeper=Depends(require_shopkeeper)):
        return batch_pdf(db, bucket, shopkeeper, request)

    @app.get("/orders/{order_id}/bill.pdf")
    def download_bill(order_id: str, user=Depends(require_user)):
        from bill_pdf import payment, render_bill

        if not order_id.isascii() or not order_id.replace("-", "").isalnum() or len(order_id) > 64:
            raise HTTPException(404, "Order unavailable.")

        if (user.app_metadata or {}).get("role") == "shopkeeper":
            require_shopkeeper(user)
            order = load_order(db, order_id)
            check_shop(order, user)
        else:
            require_student(user)
            order = load_order(db, order_id)
            if not order.get("student_id") or str(order["student_id"]) != str(user.id):
                raise HTTPException(403, "This bill is private.")
        bills = db.table("bills").select("*").eq("order_id", order_id).limit(1).execute().data
        bill = bills[0] if bills else {}
        if bill.get("student_id") and str(bill["student_id"]) != str(order["student_id"]):
            raise HTTPException(409, "Bill ownership mismatch.")
        student = order.get("student_name") or (bill.get("bill_data") or {}).get("student_name")
        if not student or student == "Student":
            try:
                account = user if str(user.id) == str(order["student_id"]) else db.auth.admin.get_user_by_id(order["student_id"]).user
                student = (account.user_metadata or {}).get("full_name")
            except Exception:
                student = None
        method, status = payment(db, order)
        data = render_bill(order, bill, student or order["student_id"], method, status, calculate)
        return attachment(data, "ZENVOVA-bill.pdf")
