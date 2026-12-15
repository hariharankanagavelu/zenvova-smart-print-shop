"""Render an A4 copy from existing records without creating or updating a bill."""
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path

from fastapi import HTTPException
from PIL import Image, ImageDraw, ImageFont
from xenova_routes import rupees_dict_to_paise


def money(paise):
    return f"{'-' if paise < 0 else ''}₹{abs(paise)//100:,}.{abs(paise)%100:02d}"


def payment(db, order):
    method = order.get("payment_method")
    status = str(order.get("payment_status") or "Not recorded").strip().lower()
    if order.get("is_simulated") or status == "simulated" or str(method).upper() == "TEST_MODE":
        return "Test mode", "Simulated / no real payment"
    if status != "paid":
        return method or "Not recorded", status
    if order.get("razorpay_payment_id") and method in (None, "razorpay", "razorpay_checkout", "razorpay_qr"):
        return method or "Razorpay", "Paid"
    if method in (None, "wallet"):
        wallets = db.table("student_wallets").select("id").eq("student_id", order["student_id"]).execute().data
        for wallet in wallets:
            transactions = (db.table("wallet_transactions").select("transaction_status,amount_paise,source")
                            .eq("wallet_id", wallet["id"]).eq("order_id", order["id"])
                            .eq("transaction_type", "debit").execute().data)
            if any(tx["transaction_status"] == "completed" and tx["amount_paise"] == order["amount_paise"]
                   and str(tx.get("source")).upper() not in ("TEST_MODE", "SIMULATED") for tx in transactions):
                return "Wallet", "Paid"
    return method or "Not recorded", "Payment not independently confirmed"


def breakdown(files, snapshot, total, calculate):
    """Only itemize amounts that reconcile to the saved order, never current prices."""
    try:
        if snapshot.get("rates_paise"):
            rates = snapshot["rates_paise"]
            printing, finishing = rates["printing"], rates["finishing"]
        else:
            printing, finishing = rupees_dict_to_paise(snapshot["rates"])
        if not printing or not finishing:
            return []
        items = []
        options = snapshot.get("document_options") or []
        for f in files:
            amount = calculate(f, printing, finishing)
            finish = finishing[f["finishing"]] * f["copies"]
            matches = [o for o in options if o["filename"] == f["original_filename"]
                       and o["page_count"] == f["page_count"]]
            flags = {o.get("add_blank_back_page") for o in matches}
            extra = None
            if flags == {True} and f["page_count"] > 1:
                before = dict(f, page_count=f["page_count"]-1)
                if f["colour_mode"] == "mixed":
                    seq = f["assembly_sequence"]
                    before["assembly_sequence"] = seq[:1] + seq[2:]
                extra = amount - calculate(before, printing, finishing)
            items.append((amount, finish, extra))
        return items if sum(i[0] for i in items) == total else []
    except (KeyError, ValueError, TypeError, IndexError, AttributeError):
        return []


def font(size, bold=False):
    for face in (("DejaVuSans-Bold.ttf", "arialbd.ttf", "segoeuib.ttf") if bold else
                 ("DejaVuSans.ttf", "arial.ttf", "segoeui.ttf")):
        try:
            face = ImageFont.truetype(face, size)
            if bytes(face.getmask("₹")) != bytes(face.getmask("\uffff")):
                return face
        except OSError:
            continue
    raise HTTPException(503, "Install DejaVu Sans and DejaVu Sans Bold on the print server.")


def render_bill(order, bill, student, method, status, calculate):
    total = order.get("amount_paise")
    if type(total) is not int or total < 0:
        raise HTTPException(409, "No verified order amount is available.")
    files = order.get("order_files") or []
    saved = bill.get("bill_data") or {}
    snapshot = order.get("price_snapshot") or saved.get("price_snapshot") or {}
    items = breakdown(files, snapshot, total, calculate)
    ref = order.get("order_code") or order["id"]
    number = bill.get("bill_number") or order.get("bill_number") or ref
    stamp = saved.get("generated_at") or order.get("created_at") or datetime.now(timezone.utc).isoformat()
    try:
        stamp = datetime.fromisoformat(stamp.replace("Z", "+00:00")).strftime("%d %b %Y, %H:%M %z")
    except (ValueError, AttributeError):
        pass
    ink, cream, blue = "#3B2418", "#F2E8DA", "#BEC5FF"
    regular, heading, large = font(24), font(26, True), font(39, True)
    logo = Image.open(Path(__file__).resolve().parents[1]/"public"/"zenvova-white.png").convert("RGB")
    logo.thumbnail((210, 144))
    pages = []

    def new_page():
        page = Image.new("RGB", (1240, 1754), "white")
        pages.append(page)
        d = ImageDraw.Draw(page)
        d.rectangle((0, 0, 1240, 212), fill=ink)
        page.paste(logo, (72, 36))
        d.text((1160, 76), "PRINT BILL", font=large, fill=cream, anchor="rm")
        d.text((1160, 142), f"ZENVOVA    /    {len(pages):02}", font=regular, fill=blue, anchor="rm")
        d.line((72, 1654, 1168, 1654), fill=ink, width=2)
        d.text((72, 1680), "ZENVOVA   /   Smart Print Shop", font=regular, fill=ink)
        return d, 250

    draw, y = new_page()

    def row(text, value="", strong=False):
        nonlocal draw, y
        face = heading if strong else regular
        text = " ".join(str(text).split())
        while text:
            if y > 1570:
                draw, y = new_page()
            n = min(100, len(text))
            while n > 1 and draw.textlength(text[:n], font=face) > (800 if value else 1060):
                n -= 1
            if strong:
                draw.rectangle((72, y, 1168, y+54), fill=cream)
            draw.text((90, y+10), text[:n], font=face, fill=ink)
            if value:
                draw.text((1150, y+10), value, font=face, fill=ink, anchor="ra")
                value = ""
            text = text[n:]
            y += 60 if strong else 46

    row(f"Bill {number}", strong=True)
    row(f"Order {ref}    /    {stamp}")
    row(f"Student    {student}")
    row(f"Method    {method}     /     Payment status    {status}")
    y += 22
    for index, f in enumerate(files):
        if y > 1350:
            draw, y = new_page()
        name = f.get("original_filename") or "Document"
        row(f"{index+1:02}    {name}", money(items[index][0]) if items else "", True)
        colour = {"bw": "B&W", "color": "Colour", "mixed": "Smart Mixed"}.get(f.get("colour_mode"), "Unknown")
        row(f"{f.get('paper_size')}   /   {colour}   /   {f.get('print_sides')}-sided   /   "
            f"{f.get('page_count')} pages   ×   {f.get('copies')} copies")
        if items:
            amount, finish, extra = items[index]
            row("Printing", money(amount - finish - (extra or 0)))
            if extra is not None:
                row("Inserted blank (included in page count)", money(extra))
            row("Finishing    " + f["finishing"].replace("_", " "), money(finish))
        y += 16
    if not items:
        row("Historical item rates unavailable or inconsistent. Only the recorded total is shown.")
    row("Order total", money(total), True)
    stream = BytesIO()
    pages[0].save(stream, "PDF", resolution=150, save_all=True, append_images=pages[1:], quality=94)
    return stream.getvalue()
