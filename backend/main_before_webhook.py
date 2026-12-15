

import io
import json
import os
import re
import secrets
import shutil
import string
import subprocess
import tempfile
import uuid
from pathlib import Path
from datetime import datetime, timezone

import razorpay
from dotenv import load_dotenv
from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    Header,
    HTTPException,
    UploadFile,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel
from PIL import Image
from pypdf import PdfReader
from supabase import create_client


# --------------------------------------------------
# ENVIRONMENT CONFIGURATION
# --------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

from supabase_client import SUPABASE_URL


# --------------------------------------------------
# RAZORPAY CONFIGURATION - TEST MODE
# --------------------------------------------------

RAZORPAY_KEY_ID = os.getenv("RAZORPAY_KEY_ID")
RAZORPAY_KEY_SECRET = os.getenv("RAZORPAY_KEY_SECRET")

if not RAZORPAY_KEY_ID or not RAZORPAY_KEY_SECRET:
    raise RuntimeError("Razorpay environment variables are missing.")

razorpay_client = razorpay.Client(
    auth=(RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET)
)


# --------------------------------------------------
# SUPABASE ADMIN CLIENT
# --------------------------------------------------

SUPABASE_SERVICE_ROLE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY")

if not SUPABASE_SERVICE_ROLE_KEY:
    raise RuntimeError("Supabase service role key is missing.")

supabase_admin = create_client(
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY
)


# --------------------------------------------------
# DATABASE TABLE NAMES
# --------------------------------------------------

ORDERS_TABLE = "orders"
ORDER_FILES_TABLE = "order_files"
QR_TABLE = "payment_qr_codes"

STORAGE_BUCKET = "print-files"


# --------------------------------------------------
# AUTHENTICATION
# --------------------------------------------------

def get_authenticated_user(
    authorization: str | None = Header(default=None)
):
    if not authorization:
        raise HTTPException(
            status_code=401,
            detail="Authentication token is required."
        )

    scheme, _, token = authorization.partition(" ")

    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(
            status_code=401,
            detail="Invalid authentication header."
        )

    try:
        response = supabase_admin.auth.get_user(token.strip())
        user = response.user if response else None

        if not user:
            raise HTTPException(
                status_code=401,
                detail="Invalid or expired login session."
            )

        return user

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=401,
            detail="Invalid or expired login session."
        )


# --------------------------------------------------
# REQUEST MODELS
# --------------------------------------------------

class CreatePaymentRequest(BaseModel):
    order_id: str


class VerifyPaymentRequest(BaseModel):
    order_id: str
    razorpay_order_id: str
    razorpay_payment_id: str
    razorpay_signature: str


class CreateQrPaymentRequest(BaseModel):
    order_id: str


class CloseQrPaymentRequest(BaseModel):
    order_id: str


# --------------------------------------------------
# FASTAPI APPLICATION
# --------------------------------------------------

app = FastAPI(title="Smart Xerox Shop Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173"],
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "Authorization"],
)


# --------------------------------------------------
# BACKEND FOLDERS
# --------------------------------------------------

UPLOAD_DIR = BASE_DIR / "uploads" / "originals"
CONVERTED_DIR = BASE_DIR / "converted"

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
CONVERTED_DIR.mkdir(parents=True, exist_ok=True)


# --------------------------------------------------
# DOCUMENT CONFIGURATION
# --------------------------------------------------

SOFFICE_PATH = (
    r"C:\Program Files\LibreOffice\program\soffice.exe"
)

MAX_FILE_SIZE = 10 * 1024 * 1024
MAX_DOCUMENTS_PER_ORDER = 20
MAX_FILES_PER_ORDER = 40
MAX_SPECIAL_INSTRUCTIONS = 2000

OFFICE_EXTENSIONS = {
    ".doc", ".docx",
    ".ppt", ".pptx",
    ".xls", ".xlsx",
}

IMAGE_EXTENSIONS = {
    ".jpg", ".jpeg", ".png",
}

SUPPORTED_EXTENSIONS = (
    OFFICE_EXTENSIONS | IMAGE_EXTENSIONS | {".pdf"}
)

ALLOWED_PAPER_SIZES = {"A4", "A3"}

ALLOWED_PRINT_MODES = {
    "Black & White",
    "Colour",
    "Mixed",
}

ALLOWED_SIDES = {
    "Single-sided",
    "Double-sided",
}

ALLOWED_FINISHING = {
    "None": "none",
    "Single staple": "single_staple",
    "Three staples": "three_staples",
    "Soft binding": "soft_binding",
    "Spiral binding": "spiral_binding",
}


# --------------------------------------------------
# PRINTING PRICING
# ALL AMOUNTS IN PAISE
# --------------------------------------------------

PRINT_RATES = {
    "A4": {
        "bw": {
            "single": 200,
            "double": 300,
        },
        "colour": {
            "single": 1000,
            "double": 1500,
        },
    },
    "A3": {
        "bw": {
            "single": 500,
            "double": 700,
        },
        "colour": {
            "single": 2000,
            "double": 3000,
        },
    },
}

FINISHING_RATES = {
    "none": 0,
    "single_staple": 0,
    "three_staples": 500,
    "soft_binding": 3000,
    "spiral_binding": 6000,
}


# --------------------------------------------------
# HEALTH CHECK
# --------------------------------------------------

@app.get("/")
def home():
    return {
        "message": "Smart Xerox Shop Backend is running!",
        "status": "success",
    }


@app.get("/payment/health")
def payment_health():
    return {
        "message": "Payment configuration initialized.",
        "razorpay": "configured",
        "supabase": "configured",
        "mode": "test",
        "qr_table": QR_TABLE,
    }


# --------------------------------------------------
# ORDER HELPERS
# --------------------------------------------------

def generate_order_code():
    letters = "".join(
        secrets.choice(string.ascii_uppercase)
        for _ in range(2)
    )

    digits = "".join(
        secrets.choice(string.digits)
        for _ in range(4)
    )

    return letters + digits


def safe_pdf_filename(filename: str) -> str:
    original_name = Path(filename).name
    stem = Path(original_name).stem

    safe_stem = re.sub(
        r"[^A-Za-z0-9_-]+",
        "_",
        stem
    ).strip("_")

    if not safe_stem:
        safe_stem = "document"

    return f"{safe_stem[:80]}.pdf"


def get_pdf_page_count(content: bytes) -> int:
    try:
        reader = PdfReader(
            io.BytesIO(content),
            strict=True
        )

        if reader.is_encrypted:
            raise ValueError("Encrypted PDFs are not supported.")

        page_count = len(reader.pages)

        if page_count < 1:
            raise ValueError("PDF contains no pages.")

        return page_count

    except Exception:
        raise HTTPException(
            status_code=400,
            detail="One of the uploaded PDFs is invalid or unreadable."
        )


def validate_file_index(value, file_count: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise HTTPException(
            status_code=400,
            detail="Invalid PDF file reference."
        )

    if value < 0 or value >= file_count:
        raise HTTPException(
            status_code=400,
            detail="PDF file reference is out of range."
        )

    return value


def validate_assembly_sequence(
    sequence,
    colour_page_count: int,
    bw_page_count: int
):
    if not isinstance(sequence, list):
        raise HTTPException(
            status_code=400,
            detail="Mixed Printing assembly sequence is invalid."
        )

    total_pages = colour_page_count + bw_page_count

    if len(sequence) != total_pages:
        raise HTTPException(
            status_code=400,
            detail="Assembly sequence page count does not match the PDFs."
        )

    seen_pages = set()
    colour_count = 0
    bw_count = 0

    for entry in sequence:
        if not isinstance(entry, dict):
            raise HTTPException(
                status_code=400,
                detail="Invalid assembly sequence entry."
            )

        page = entry.get("originalPage")
        printer = entry.get("printer")

        if (
            isinstance(page, bool)
            or not isinstance(page, int)
            or page < 1
            or page > total_pages
        ):
            raise HTTPException(
                status_code=400,
                detail="Invalid original page number in assembly sequence."
            )

        if page in seen_pages:
            raise HTTPException(
                status_code=400,
                detail="Duplicate page in assembly sequence."
            )

        seen_pages.add(page)

        if printer == "Colour":
            colour_count += 1
        elif printer == "Black & White":
            bw_count += 1
        else:
            raise HTTPException(
                status_code=400,
                detail="Invalid printer assignment in assembly sequence."
            )

    if seen_pages != set(range(1, total_pages + 1)):
        raise HTTPException(
            status_code=400,
            detail="Assembly sequence is missing original pages."
        )

    if (
        colour_count != colour_page_count
        or bw_count != bw_page_count
    ):
        raise HTTPException(
            status_code=400,
            detail="Assembly sequence does not match the PDF page counts."
        )

    return sequence


# --------------------------------------------------
# SERVER-SIDE PRICE CALCULATION
# ALL RETURNED AMOUNTS ARE IN PAISE
# --------------------------------------------------

def calculate_group_price(
    page_count: int,
    mode: str,
    paper_size: str,
    sides: str
) -> int:
    rates = PRINT_RATES[paper_size][mode]

    if sides == "Single-sided":
        return page_count * rates["single"]

    full_sheets = page_count // 2
    remaining_pages = page_count % 2

    return (
        full_sheets * rates["double"]
        + remaining_pages * rates["single"]
    )


def calculate_document_price(record: dict) -> int:
    paper_size = record["paper_size"]

    sides = (
        "Double-sided"
        if record["print_sides"] == "double"
        else "Single-sided"
    )

    copies = record["copies"]
    finishing = record["finishing"]

    if record["colour_mode"] == "mixed":
        sequence = record["assembly_sequence"]

        colour_pages = sum(
            1
            for entry in sequence
            if entry["printer"] == "Colour"
        )

        bw_pages = sum(
            1
            for entry in sequence
            if entry["printer"] == "Black & White"
        )

        printing_per_copy = (
            calculate_group_price(
                colour_pages,
                "colour",
                paper_size,
                sides
            )
            + calculate_group_price(
                bw_pages,
                "bw",
                paper_size,
                sides
            )
        )

    else:
        mode = (
            "colour"
            if record["colour_mode"] == "color"
            else "bw"
        )

        printing_per_copy = calculate_group_price(
            record["page_count"],
            mode,
            paper_size,
            sides
        )

    finishing_per_copy = FINISHING_RATES[finishing]

    return (
        printing_per_copy + finishing_per_copy
    ) * copies


# --------------------------------------------------
# PAYMENT HELPERS
# --------------------------------------------------

def get_student_order(order_id: str, student_id: str):
    try:
        response = (
            supabase_admin
            .table("orders")
            .select("*")
            .eq("id", order_id)
            .eq("student_id", student_id)
            .limit(1)
            .execute()
        )

        if not response.data:
            raise HTTPException(
                status_code=404,
                detail="Order not found."
            )

        return response.data[0]

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Unable to retrieve the order."
        )


def calculate_saved_order_total(order_id: str) -> int:
    try:
        response = (
            supabase_admin
            .table(ORDER_FILES_TABLE)
            .select("*")
            .eq("order_id", order_id)
            .execute()
        )

        records = response.data or []

        if not records:
            raise HTTPException(
                status_code=400,
                detail="No documents were found for this order."
            )

        total_amount_paise = 0

        for record in records:
            required_fields = {
                "paper_size",
                "print_sides",
                "colour_mode",
                "page_count",
                "copies",
                "finishing",
            }

            if not required_fields.issubset(record.keys()):
                raise HTTPException(
                    status_code=500,
                    detail="Saved order information is incomplete."
                )

            if record["paper_size"] not in PRINT_RATES:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid saved paper size."
                )

            if record["print_sides"] not in {"single", "double"}:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid saved printing sides."
                )

            if record["colour_mode"] not in {"bw", "color", "mixed"}:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid saved printing mode."
                )

            if record["finishing"] not in FINISHING_RATES:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid saved finishing option."
                )

            if (
                isinstance(record["page_count"], bool)
                or not isinstance(record["page_count"], int)
                or record["page_count"] < 1
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Invalid saved page count."
                )

            if (
                isinstance(record["copies"], bool)
                or not isinstance(record["copies"], int)
                or not 1 <= record["copies"] <= 100
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Invalid saved copy count."
                )

            if record["colour_mode"] == "mixed":
                sequence = record.get("assembly_sequence")

                if isinstance(sequence, str):
                    try:
                        sequence = json.loads(sequence)
                    except json.JSONDecodeError:
                        raise HTTPException(
                            status_code=400,
                            detail="Saved Mixed Printing sequence is invalid."
                        )

                if not isinstance(sequence, list):
                    raise HTTPException(
                        status_code=400,
                        detail="Saved Mixed Printing sequence is invalid."
                    )

                colour_pages = sum(
                    1 for entry in sequence
                    if isinstance(entry, dict)
                    and entry.get("printer") == "Colour"
                )

                bw_pages = sum(
                    1 for entry in sequence
                    if isinstance(entry, dict)
                    and entry.get("printer") == "Black & White"
                )

                if colour_pages + bw_pages != record["page_count"]:
                    raise HTTPException(
                        status_code=400,
                        detail="Saved Mixed Printing page count is inconsistent."
                    )

                validate_assembly_sequence(
                    sequence,
                    colour_pages,
                    bw_pages
                )

                record["assembly_sequence"] = sequence

            total_amount_paise += calculate_document_price(record)

        if total_amount_paise <= 0:
            raise HTTPException(
                status_code=400,
                detail="The order amount must be greater than zero."
            )

        return total_amount_paise

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Unable to calculate the saved order amount."
        )


def get_active_qr(order_id: str):
    try:
        response = (
            supabase_admin
            .table(QR_TABLE)
            .select("*")
            .eq("order_id", order_id)
            .eq("status", "active")
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )

        records = response.data or []
        return records[0] if records else None

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Unable to check the existing QR payment."
        )


def update_qr_status(qr_record_id: str, status: str):
    if status not in {"active", "paid", "closed", "expired"}:
        raise ValueError("Invalid QR status.")

    return (
        supabase_admin
        .table(QR_TABLE)
        .update({
            "status": status,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        .eq("id", qr_record_id)
        .execute()
    )


def close_razorpay_qr(qr_id: str):
    try:
        razorpay_client.qrcode.close(qr_id)
    except Exception:
        # Fetch the QR to check whether it is already closed.
        try:
            qr = razorpay_client.qrcode.fetch(qr_id)
            if qr.get("status") == "active":
                raise
        except Exception:
            raise


# --------------------------------------------------
# CREATE RAZORPAY ORDER
# EXISTING ONLINE CHECKOUT
# --------------------------------------------------

@app.post("/payment/create-order")
def create_payment_order(
    request: CreatePaymentRequest,
    user=Depends(get_authenticated_user)
):
    order = get_student_order(
        request.order_id,
        str(user.id)
    )

    if order["status"] != "draft":
        raise HTTPException(
            status_code=400,
            detail="Only draft orders can be paid for."
        )

    if order.get("payment_status") == "paid":
        raise HTTPException(
            status_code=409,
            detail="This order has already been paid."
        )

    # Do not allow online checkout while a QR is active.
    active_qr = get_active_qr(request.order_id)

    if active_qr:
        raise HTTPException(
            status_code=409,
            detail="An active QR payment already exists. Close it before using online checkout."
        )

    amount_paise = calculate_saved_order_total(
        request.order_id
    )

    existing_razorpay_order_id = order.get("razorpay_order_id")

    if existing_razorpay_order_id:
        try:
            existing_payment_order = razorpay_client.order.fetch(
                existing_razorpay_order_id
            )

            if (
                int(existing_payment_order["amount"]) != amount_paise
                or existing_payment_order["currency"] != "INR"
            ):
                raise HTTPException(
                    status_code=409,
                    detail="The saved payment amount does not match the current order amount."
                )

            return {
                "success": True,
                "key_id": RAZORPAY_KEY_ID,
                "razorpay_order_id": existing_razorpay_order_id,
                "amount": amount_paise,
                "currency": "INR",
                "order_id": request.order_id,
            }

        except HTTPException:
            raise

        except Exception:
            raise HTTPException(
                status_code=502,
                detail="Unable to retrieve the existing payment order."
            )

    try:
        razorpay_order = razorpay_client.order.create({
            "amount": amount_paise,
            "currency": "INR",
            "receipt": order["order_code"],
            "notes": {
                "order_id": request.order_id,
                "student_id": str(user.id),
            },
        })

        razorpay_order_id = razorpay_order["id"]

        update_response = (
            supabase_admin
            .table(ORDERS_TABLE)
            .update({
                "amount_paise": amount_paise,
                "currency": "INR",
                "payment_status": "pending",
                "razorpay_order_id": razorpay_order_id,
            })
            .eq("id", request.order_id)
            .eq("student_id", str(user.id))
            .eq("status", "draft")
            .execute()
        )

        if not update_response.data:
            raise HTTPException(
                status_code=409,
                detail="Order changed. Please refresh."
            )

        return {
            "success": True,
            "key_id": RAZORPAY_KEY_ID,
            "razorpay_order_id": razorpay_order_id,
            "amount": amount_paise,
            "currency": "INR",
            "order_id": request.order_id,
        }

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=502,
            detail="Unable to create the Razorpay payment order."
        )


# --------------------------------------------------
# CREATE DYNAMIC UPI QR PAYMENT
# USES payment_qr_codes TABLE
# --------------------------------------------------

@app.post("/payment/create-qr")
def create_qr_payment(
    request: CreateQrPaymentRequest,
    user=Depends(get_authenticated_user)
):
    order_id = request.order_id
    student_id = str(user.id)

    order = get_student_order(order_id, student_id)

    if order["status"] != "draft":
        raise HTTPException(
            status_code=400,
            detail="Only draft orders can be paid for."
        )

    if order.get("payment_status") == "paid":
        raise HTTPException(
            status_code=409,
            detail="This order has already been paid."
        )

    # Prevent simultaneous Razorpay Checkout and QR payment.
    if order.get("razorpay_order_id"):
        raise HTTPException(
            status_code=409,
            detail="An online payment session already exists for this order. Use that payment session instead."
        )

    amount_paise = calculate_saved_order_total(order_id)

    saved_amount = order.get("amount_paise")

    if saved_amount is not None and int(saved_amount) != amount_paise:
        raise HTTPException(
            status_code=409,
            detail="Order amount changed. Please refresh the order."
        )

    # Check an existing QR for this order.
    existing = get_active_qr(order_id)

    if existing:
        existing_qr_id = existing.get("razorpay_qr_code_id")

        if not existing_qr_id:
            raise HTTPException(
                status_code=409,
                detail="Existing QR information is incomplete."
            )

        try:
            existing_qr = razorpay_client.qrcode.fetch(
                existing_qr_id
            )

            received_amount = int(
                existing_qr.get("payments_amount_received", 0)
            )

            if received_amount > 0:
                raise HTTPException(
                    status_code=409,
                    detail="A payment has been received through this QR. Please wait for payment verification."
                )

            existing_status = existing_qr.get("status")

            if (
                existing_status == "active"
                and int(existing.get("amount_paise", 0)) == amount_paise
            ):
                return {
                    "success": True,
                    "message": "Existing QR payment retrieved.",
                    "order_id": order_id,
                    "qr_code_id": existing_qr_id,
                    "image_url": existing_qr.get("image_url") or existing.get("image_url"),
                    "amount": amount_paise,
                    "currency": "INR",
                    "status": "active",
                    "expires_at": existing.get("expires_at"),
                }

            if existing_status == "active":
                close_razorpay_qr(existing_qr_id)

            new_status = (
                "expired"
                if existing_status == "expired"
                else "closed"
            )

            update_qr_status(existing["id"], new_status)

        except HTTPException:
            raise

        except Exception:
            raise HTTPException(
                status_code=502,
                detail="Unable to check the previous QR payment. Please retry later."
            )

    # Create a new QR with a 30-minute expiry.
    close_by = int(
        datetime.now(timezone.utc).timestamp()
    ) + (30 * 60)

    expires_at = datetime.fromtimestamp(
        close_by,
        timezone.utc
    ).isoformat()

    # Update the order's server-calculated amount.
    try:
        order_update = (
            supabase_admin
            .table(ORDERS_TABLE)
            .update({
                "amount_paise": amount_paise,
                "currency": "INR",
                "payment_status": "pending",
            })
            .eq("id", order_id)
            .eq("student_id", student_id)
            .eq("status", "draft")
            .execute()
        )

        if not order_update.data:
            raise HTTPException(
                status_code=409,
                detail="Order changed. Please refresh."
            )

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Unable to prepare the order for QR payment."
        )

    # Create a fixed-amount, single-use UPI QR.
    try:
        qr = razorpay_client.qrcode.create({
            "type": "upi_qr",
            "name": "Smart Xerox Shop",
            "usage": "single_use",
            "fixed_amount": True,
            "payment_amount": amount_paise,
            "description": f"Print Order {order['order_code']}",
            "close_by": close_by,
            "notes": {
                "order_id": order_id,
                "student_id": student_id,
                "order_code": order["order_code"],
            },
        })

    except Exception:
        raise HTTPException(
            status_code=502,
            detail="Unable to create a Razorpay QR code."
        )

    qr_id = qr.get("id")
    image_url = qr.get("image_url")

    if not qr_id or not image_url:
        if qr_id:
            try:
                close_razorpay_qr(qr_id)
            except Exception:
                pass

        raise HTTPException(
            status_code=502,
            detail="Razorpay did not return complete QR information."
        )

    # Save using the actual payment_qr_codes schema.
    try:
        qr_response = (
            supabase_admin
            .table(QR_TABLE)
            .insert({
                "order_id": order_id,
                "razorpay_qr_code_id": qr_id,
                "image_url": image_url,
                "amount_paise": amount_paise,
                "status": "active",
                "expires_at": expires_at,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            })
            .execute()
        )

        if not qr_response.data:
            raise RuntimeError("QR information was not saved.")

    except Exception:
        # Avoid leaving an untracked active QR at Razorpay.
        try:
            close_razorpay_qr(qr_id)
        except Exception:
            pass

        raise HTTPException(
            status_code=500,
            detail="QR was created but could not be saved in the database. Please contact support before retrying."
        )

    return {
        "success": True,
        "message": "Dynamic QR created successfully.",
        "order_id": order_id,
        "order_code": order["order_code"],
        "qr_code_id": qr_id,
        "image_url": image_url,
        "amount": amount_paise,
        "currency": "INR",
        "status": qr.get("status", "active"),
        "expires_at": expires_at,
    }


# --------------------------------------------------
# CLOSE DYNAMIC QR PAYMENT
# --------------------------------------------------

@app.post("/payment/close-qr")
def close_qr_payment(
    request: CloseQrPaymentRequest,
    user=Depends(get_authenticated_user)
):
    order = get_student_order(
        request.order_id,
        str(user.id)
    )

    if order.get("payment_status") == "paid":
        raise HTTPException(
            status_code=409,
            detail="This order has already been paid."
        )

    existing = get_active_qr(request.order_id)

    if not existing:
        return {
            "success": True,
            "message": "There is no active QR payment for this order.",
        }

    qr_id = existing.get("razorpay_qr_code_id")

    if not qr_id:
        raise HTTPException(
            status_code=500,
            detail="QR payment information is incomplete."
        )

    try:
        qr = razorpay_client.qrcode.fetch(qr_id)

        received_amount = int(
            qr.get("payments_amount_received", 0)
        )

        if received_amount > 0:
            raise HTTPException(
                status_code=409,
                detail="Payment has already been received. Wait for payment verification."
            )

        if qr.get("status") == "active":
            close_razorpay_qr(qr_id)

        update_qr_status(existing["id"], "closed")

        return {
            "success": True,
            "message": "QR payment closed successfully.",
            "order_id": request.order_id,
            "status": "closed",
        }

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=502,
            detail="Unable to close the QR payment. Please retry."
        )


# --------------------------------------------------
# VERIFY RAZORPAY ONLINE CHECKOUT PAYMENT
# --------------------------------------------------

@app.post("/payment/verify")
def verify_payment(
    request: VerifyPaymentRequest,
    user=Depends(get_authenticated_user)
):
    order = get_student_order(
        request.order_id,
        str(user.id)
    )

    if (
        order["status"] != "draft"
        and order["payment_status"] != "paid"
    ):
        raise HTTPException(
            status_code=409,
            detail="This order cannot be confirmed."
        )

    saved_razorpay_order_id = order.get("razorpay_order_id")

    if (
        not saved_razorpay_order_id
        or saved_razorpay_order_id != request.razorpay_order_id
    ):
        raise HTTPException(
            status_code=400,
            detail="Payment order does not match."
        )

    try:
        razorpay_client.utility.verify_payment_signature({
            "razorpay_order_id": request.razorpay_order_id,
            "razorpay_payment_id": request.razorpay_payment_id,
            "razorpay_signature": request.razorpay_signature,
        })

    except Exception:
        raise HTTPException(
            status_code=400,
            detail="Payment signature verification failed."
        )

    try:
        payment = razorpay_client.payment.fetch(
            request.razorpay_payment_id
        )

    except Exception:
        raise HTTPException(
            status_code=502,
            detail="Unable to retrieve payment details from Razorpay."
        )

    if payment.get("order_id") != saved_razorpay_order_id:
        raise HTTPException(
            status_code=400,
            detail="Payment belongs to a different order."
        )

    if payment.get("currency") != "INR":
        raise HTTPException(
            status_code=400,
            detail="Unexpected payment currency."
        )

    saved_amount = order.get("amount_paise")

    if saved_amount is None:
        raise HTTPException(
            status_code=400,
            detail="Saved payment amount is missing."
        )

    if int(payment.get("amount", -1)) != int(saved_amount):
        raise HTTPException(
            status_code=400,
            detail="Payment amount does not match the order."
        )

    if payment.get("status") != "captured":
        raise HTTPException(
            status_code=409,
            detail="Payment has not been captured yet. Please check the payment status before retrying."
        )

    if order.get("payment_status") == "paid":
        if (
            order.get("razorpay_payment_id")
            == request.razorpay_payment_id
        ):
            return {
                "success": True,
                "message": "Payment was already verified.",
                "order": {
                    "id": request.order_id,
                    "order_code": order["order_code"],
                    "status": order["status"],
                    "payment_status": "paid",
                },
            }

        raise HTTPException(
            status_code=409,
            detail="A different payment has already been recorded."
        )

    verified_at = datetime.now(timezone.utc).isoformat()

    try:
        update_response = (
            supabase_admin
            .table(ORDERS_TABLE)
            .update({
                "payment_status": "paid",
                "razorpay_payment_id": request.razorpay_payment_id,
                "payment_verified_at": verified_at,
                "status": "confirmed",
            })
            .eq("id", request.order_id)
            .eq("student_id", str(user.id))
            .eq("status", "draft")
            .eq("payment_status", "pending")
            .eq("razorpay_order_id", saved_razorpay_order_id)
            .execute()
        )

        if not update_response.data:
            latest_order = get_student_order(
                request.order_id,
                str(user.id)
            )

            if (
                latest_order.get("payment_status") == "paid"
                and latest_order.get("razorpay_payment_id")
                == request.razorpay_payment_id
            ):
                return {
                    "success": True,
                    "message": "Payment was already verified.",
                    "order": {
                        "id": request.order_id,
                        "order_code": latest_order["order_code"],
                        "status": latest_order["status"],
                        "payment_status": "paid",
                    },
                }

            raise HTTPException(
                status_code=409,
                detail="Order payment status changed. Please refresh."
            )

        return {
            "success": True,
            "message": "Payment verified successfully.",
            "order": {
                "id": request.order_id,
                "order_code": order["order_code"],
                "status": "confirmed",
                "payment_status": "paid",
            },
        }

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Payment was verified but the order update failed. Contact support."
        )


# --------------------------------------------------
# ORDER SUBMISSION
# FINAL PDFs ONLY
# --------------------------------------------------

@app.post("/orders")
async def create_order(
    metadata: str = Form(...),
    files: list[UploadFile] = File(...),
    user=Depends(get_authenticated_user)
):
    uploaded_storage_paths = []
    created_order_id = None

    try:
        try:
            order_data = json.loads(metadata)
        except (json.JSONDecodeError, TypeError):
            raise HTTPException(
                status_code=400,
                detail="Order metadata must contain valid JSON."
            )

        if not isinstance(order_data, dict):
            raise HTTPException(
                status_code=400,
                detail="Invalid order metadata."
            )

        documents = order_data.get("documents")
        special_instructions = order_data.get(
            "special_instructions",
            ""
        )

        if not isinstance(documents, list) or not documents:
            raise HTTPException(
                status_code=400,
                detail="At least one document is required."
            )

        if len(documents) > MAX_DOCUMENTS_PER_ORDER:
            raise HTTPException(
                status_code=400,
                detail="Too many documents in one order."
            )

        if not isinstance(special_instructions, str):
            raise HTTPException(
                status_code=400,
                detail="Invalid special instructions."
            )

        if len(special_instructions) > MAX_SPECIAL_INSTRUCTIONS:
            raise HTTPException(
                status_code=400,
                detail="Special instructions are too long."
            )

        if not files or len(files) > MAX_FILES_PER_ORDER:
            raise HTTPException(
                status_code=400,
                detail="Invalid number of PDF files."
            )

        pdf_files = []
        pdf_page_counts = []

        for uploaded_file in files:
            content = await uploaded_file.read()

            if not content:
                raise HTTPException(
                    status_code=400,
                    detail="An uploaded PDF is empty."
                )

            if len(content) > MAX_FILE_SIZE:
                raise HTTPException(
                    status_code=413,
                    detail="Each final PDF must not exceed 10 MB."
                )

            page_count = get_pdf_page_count(content)

            pdf_files.append({
                "content": content,
                "size": len(content),
            })

            pdf_page_counts.append(page_count)

        used_file_indexes = set()
        file_records = []

        for document in documents:
            if not isinstance(document, dict):
                raise HTTPException(
                    status_code=400,
                    detail="Invalid document information."
                )

            original_filename = document.get("filename")

            if (
                not isinstance(original_filename, str)
                or not original_filename.strip()
                or len(original_filename) > 255
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Invalid document filename."
                )

            paper_size = document.get("paper_size")
            print_color = document.get("print_color")
            sides = document.get("sides")
            finishing_label = document.get("finishing")
            copies = document.get("copies")

            if paper_size not in ALLOWED_PAPER_SIZES:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid paper size."
                )

            if print_color not in ALLOWED_PRINT_MODES:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid printing mode."
                )

            if sides not in ALLOWED_SIDES:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid printing sides."
                )

            if finishing_label not in ALLOWED_FINISHING:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid finishing option."
                )

            if (
                isinstance(copies, bool)
                or not isinstance(copies, int)
                or copies < 1
                or copies > 100
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Copies must be between 1 and 100."
                )

            if print_color != "Mixed":
                file_index = validate_file_index(
                    document.get("file_index"),
                    len(pdf_files)
                )

                if file_index in used_file_indexes:
                    raise HTTPException(
                        status_code=400,
                        detail="A PDF file cannot be reused."
                    )

                used_file_indexes.add(file_index)

                page_count = pdf_page_counts[file_index]

                file_records.append({
                    "original_filename": Path(
                        original_filename
                    ).name,
                    "storage_file_indexes": [file_index],
                    "storage_filename": safe_pdf_filename(
                        original_filename
                    ),
                    "file_size_bytes": pdf_files[file_index]["size"],
                    "page_count": page_count,
                    "paper_size": paper_size,
                    "colour_mode": (
                        "color"
                        if print_color == "Colour"
                        else "bw"
                    ),
                    "print_sides": (
                        "double"
                        if sides == "Double-sided"
                        else "single"
                    ),
                    "finishing": ALLOWED_FINISHING[
                        finishing_label
                    ],
                    "copies": copies,
                    "colour_storage_index": None,
                    "assembly_sequence": None,
                })

            else:
                bw_index = validate_file_index(
                    document.get("bw_file_index"),
                    len(pdf_files)
                )

                colour_index = validate_file_index(
                    document.get("colour_file_index"),
                    len(pdf_files)
                )

                if bw_index == colour_index:
                    raise HTTPException(
                        status_code=400,
                        detail="Mixed Printing requires two separate PDFs."
                    )

                if (
                    bw_index in used_file_indexes
                    or colour_index in used_file_indexes
                ):
                    raise HTTPException(
                        status_code=400,
                        detail="A PDF file cannot be reused."
                    )

                used_file_indexes.add(bw_index)
                used_file_indexes.add(colour_index)

                bw_page_count = pdf_page_counts[bw_index]
                colour_page_count = pdf_page_counts[colour_index]

                sequence = validate_assembly_sequence(
                    document.get("assembly_sequence"),
                    colour_page_count,
                    bw_page_count
                )

                file_records.append({
                    "original_filename": Path(
                        original_filename
                    ).name,
                    "storage_file_indexes": [
                        bw_index,
                        colour_index
                    ],
                    "storage_filename": safe_pdf_filename(
                        original_filename
                    ),
                    "file_size_bytes": (
                        pdf_files[bw_index]["size"]
                        + pdf_files[colour_index]["size"]
                    ),
                    "page_count": (
                        bw_page_count + colour_page_count
                    ),
                    "paper_size": paper_size,
                    "colour_mode": "mixed",
                    "print_sides": (
                        "double"
                        if sides == "Double-sided"
                        else "single"
                    ),
                    "finishing": ALLOWED_FINISHING[
                        finishing_label
                    ],
                    "copies": copies,
                    "colour_storage_index": colour_index,
                    "assembly_sequence": sequence,
                })

        if used_file_indexes != set(range(len(pdf_files))):
            raise HTTPException(
                status_code=400,
                detail="Some uploaded PDFs are not associated with a document."
            )

        total_amount_paise = sum(
            calculate_document_price(record)
            for record in file_records
        )

        total_amount_rupees = total_amount_paise / 100

        order_response = None

        for attempt in range(10):
            order_code = generate_order_code()

            try:
                order_response = (
                    supabase_admin
                    .table(ORDERS_TABLE)
                    .insert({
                        "student_id": str(user.id),
                        "order_code": order_code,
                        "status": "draft",
                        "special_instructions": (
                            special_instructions.strip() or None
                        ),
                    })
                    .execute()
                )

                if order_response.data:
                    break

            except Exception as error:
                error_message = str(error).lower()

                if (
                    "duplicate" in error_message
                    or "unique" in error_message
                    or "23505" in error_message
                ):
                    continue

                raise

        if not order_response or not order_response.data:
            raise HTTPException(
                status_code=500,
                detail="Unable to create a unique order code."
            )

        order = order_response.data[0]
        created_order_id = order["id"]
        order_code = order["order_code"]

        # Upload final PDFs to private storage.
        for document_number, record in enumerate(
            file_records,
            start=1
        ):
            indexes = record["storage_file_indexes"]
            bw_index = indexes[0]

            original_storage_filename = record["storage_filename"]
            filename_stem = Path(
                original_storage_filename
            ).stem

            document_prefix = f"{document_number:02d}"
            colour_index = record["colour_storage_index"]

            if colour_index is not None:
                bw_filename = (
                    f"{document_prefix}_{filename_stem}_BW.pdf"
                )
                colour_filename = (
                    f"{document_prefix}_{filename_stem}_Colour.pdf"
                )
            else:
                bw_filename = (
                    f"{document_prefix}_{filename_stem}.pdf"
                )

            bw_path = (
                f"{user.id}/{order_code}/{bw_filename}"
            )

            supabase_admin.storage.from_(
                STORAGE_BUCKET
            ).upload(
                bw_path,
                pdf_files[bw_index]["content"],
                file_options={
                    "content-type": "application/pdf",
                    "upsert": "false",
                }
            )

            uploaded_storage_paths.append(bw_path)
            record["storage_path"] = bw_path

            if colour_index is not None:
                colour_path = (
                    f"{user.id}/{order_code}/{colour_filename}"
                )

                supabase_admin.storage.from_(
                    STORAGE_BUCKET
                ).upload(
                    colour_path,
                    pdf_files[colour_index]["content"],
                    file_options={
                        "content-type": "application/pdf",
                        "upsert": "false",
                    }
                )

                uploaded_storage_paths.append(colour_path)
                record["colour_storage_path"] = colour_path
            else:
                record["colour_storage_path"] = None

        database_records = []

        for record in file_records:
            database_records.append({
                "order_id": created_order_id,
                "original_filename": record["original_filename"],
                "storage_path": record["storage_path"],
                "file_size_bytes": record["file_size_bytes"],
                "page_count": record["page_count"],
                "paper_size": record["paper_size"],
                "colour_mode": record["colour_mode"],
                "print_sides": record["print_sides"],
                "finishing": record["finishing"],
                "copies": record["copies"],
                "mime_type": "application/pdf",
                "conversion_status": "completed",
                "converted_storage_path": None,
                "colour_storage_path": record["colour_storage_path"],
                "assembly_sequence": record["assembly_sequence"],
            })

        (
            supabase_admin
            .table(ORDER_FILES_TABLE)
            .insert(database_records)
            .execute()
        )

        return {
            "success": True,
            "message": "Order submitted successfully.",
            "order": {
                "id": created_order_id,
                "order_code": order_code,
                "status": "draft",
                "document_count": len(database_records),
                "total_amount_paise": total_amount_paise,
                "total_amount_rupees": total_amount_rupees,
            },
        }

    except HTTPException:
        raise

    except Exception:
        if created_order_id:
            try:
                supabase_admin.table(
                    ORDER_FILES_TABLE
                ).delete().eq(
                    "order_id",
                    created_order_id
                ).execute()

                supabase_admin.table(
                    ORDERS_TABLE
                ).delete().eq(
                    "id",
                    created_order_id
                ).execute()

            except Exception:
                pass

        if uploaded_storage_paths:
            try:
                supabase_admin.storage.from_(
                    STORAGE_BUCKET
                ).remove(uploaded_storage_paths)

            except Exception:
                pass

        raise HTTPException(
            status_code=500,
            detail="Unable to submit your order. Please try again."
        )

    finally:
        for uploaded_file in files:
            await uploaded_file.close()


# --------------------------------------------------
# DOCUMENT CONVERSION
# --------------------------------------------------

@app.post("/convert")
async def convert_file(file: UploadFile = File(...)):

    original_path = None
    output_path = None

    try:
        if not file.filename:
            raise HTTPException(
                status_code=400,
                detail="Filename is missing.",
            )

        extension = Path(file.filename).suffix.lower()

        if extension not in SUPPORTED_EXTENSIONS:
            raise HTTPException(
                status_code=400,
                detail="Unsupported file format.",
            )

        file_content = await file.read()

        if not file_content:
            raise HTTPException(
                status_code=400,
                detail="The uploaded file is empty.",
            )

        if len(file_content) > MAX_FILE_SIZE:
            raise HTTPException(
                status_code=413,
                detail="File size must not exceed 10 MB.",
            )

        unique_id = str(uuid.uuid4())

        original_path = UPLOAD_DIR / f"{unique_id}{extension}"
        output_path = CONVERTED_DIR / f"{unique_id}.pdf"

        with open(original_path, "wb") as buffer:
            buffer.write(file_content)

        if extension == ".pdf":
            shutil.copy2(original_path, output_path)

        elif extension in IMAGE_EXTENSIONS:
            with Image.open(original_path) as image:
                if image.mode != "RGB":
                    image = image.convert("RGB")

                image.save(
                    output_path,
                    "PDF",
                    resolution=150.0,
                )

        elif extension in OFFICE_EXTENSIONS:
            if not os.path.isfile(SOFFICE_PATH):
                raise HTTPException(
                    status_code=500,
                    detail="LibreOffice was not found. Check its installation path.",
                )

            with tempfile.TemporaryDirectory() as profile_dir:
                profile_uri = (
                    Path(profile_dir).resolve().as_uri()
                )

                command = [
                    SOFFICE_PATH,
                    f"-env:UserInstallation={profile_uri}",
                    "--headless",
                    "--convert-to",
                    "pdf",
                    "--outdir",
                    str(CONVERTED_DIR),
                    str(original_path),
                ]

                try:
                    result = subprocess.run(
                        command,
                        capture_output=True,
                        text=True,
                        timeout=90,
                        check=False,
                    )

                except subprocess.TimeoutExpired:
                    raise HTTPException(
                        status_code=504,
                        detail="Document conversion timed out.",
                    )

                generated_path = (
                    CONVERTED_DIR / f"{unique_id}.pdf"
                )

                default_output = (
                    CONVERTED_DIR /
                    f"{original_path.stem}.pdf"
                )

                if default_output.exists():
                    default_output.replace(generated_path)

                if (
                    result.returncode != 0
                    or not generated_path.exists()
                ):
                    raise HTTPException(
                        status_code=500,
                        detail="Unable to convert this document. Please check the file and try again.",
                    )

        if not output_path.exists():
            raise HTTPException(
                status_code=500,
                detail="PDF conversion failed.",
            )

        return FileResponse(
            path=str(output_path),
            media_type="application/pdf",
            filename="converted.pdf",
        )

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Something went wrong while processing the file.",
        )

    finally:
        await file.close()
