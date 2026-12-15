import hashlib
import hmac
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
    Request,
    UploadFile,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel
from PIL import Image
from pypdf import PdfReader
from supabase import create_client
from pdf_border_helper import insert_blank_back_page, transform_pdf_pages



# --------------------------------------------------
# ENVIRONMENT CONFIGURATION
# --------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env", override=False)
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
_rzp_mode = (
    "test" if RAZORPAY_KEY_ID.startswith("rzp_test_")
    else "live" if RAZORPAY_KEY_ID.startswith("rzp_live_")
    else "unknown"
)
print(
    f"[PAYMENT] Razorpay client initialized: mode={_rzp_mode}, "
    f"key_present={bool(RAZORPAY_KEY_ID)}, secret_present={bool(RAZORPAY_KEY_SECRET)}",
    flush=True,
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


DEFAULT_AUTHORIZED_SHOPKEEPER_EMAIL = "smartxeroxshop1@gmail.com"

LEGACY_DB_STATUS_MAP = {
    "CONFIRMED": "confirmed",
    "PRINTING": "printing",
    "PRINTED — OUT FOR DELIVERY": "ready_for_pickup",
    "COLLECTED": "completed",
}


def is_shopkeeper_user(user) -> bool:
    app_role = (getattr(user, "app_metadata", None) or {}).get("role")
    allowed_email = os.getenv(
        "SHOPKEEPER_EMAIL",
        DEFAULT_AUTHORIZED_SHOPKEEPER_EMAIL,
    ).strip().lower()
    user_email = (getattr(user, "email", None) or "").strip().lower()
    return app_role == "shopkeeper" or (bool(allowed_email) and user_email == allowed_email)


def get_authenticated_shopkeeper(user=Depends(get_authenticated_user)):
    app_role = (getattr(user, "app_metadata", None) or {}).get("role")
    if app_role != "shopkeeper":
        raise HTTPException(
            status_code=403,
            detail="Shopkeeper authorization is required."
        )
    allowed_email = os.getenv(
        "SHOPKEEPER_EMAIL",
        DEFAULT_AUTHORIZED_SHOPKEEPER_EMAIL,
    ).strip().lower()
    user_email = (getattr(user, "email", None) or "").strip().lower()
    if allowed_email and user_email != allowed_email:
        raise HTTPException(
            status_code=403,
            detail="Only the single authorized shopkeeper account is permitted."
        )
    return user


def get_authenticated_student(user=Depends(get_authenticated_user)):
    if is_shopkeeper_user(user):
        raise HTTPException(
            status_code=403,
            detail="The shopkeeper account cannot access the Student Portal."
        )
    return user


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


class CheckQrPaymentRequest(BaseModel):
    order_id: str


class WalletPayRequest(BaseModel):
    order_id: str


class VerifyOtpRequest(BaseModel):
    otp: str


# --------------------------------------------------
# FASTAPI APPLICATION
# --------------------------------------------------

app = FastAPI(title="ZENVOVA Smart Xerox Shop Backend")

CORS_ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv(
        "CORS_ALLOWED_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173",
    ).split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
    expose_headers=[
        "X-Original-Pages",
        "X-Selected-Pages",
        "X-Final-Pages",
        "X-Blank-Inserted",
        "X-Border-Source",
        "X-Border-Info",
    ],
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
        "message": "ZENVOVA Smart Xerox Shop Backend is running!",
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
    sides: str,
    print_rates: dict | None = None,
    bulk_rates: dict | None = None,
    order_total_pages: int | None = None,
) -> int:
    source_rates = print_rates or PRINT_RATES
    rates = source_rates[paper_size][mode]

    # Bulk rate applies strictly when total printable order pages exceed threshold (default > 100) and mode is B&W.
    if mode == "bw" and isinstance(bulk_rates, dict):
        threshold = int(bulk_rates.get("threshold_pages") or 100)
        effective_total = order_total_pages if order_total_pages is not None else page_count
        if effective_total > threshold:
            bulk_paper_bw = (bulk_rates.get(paper_size) or {}).get("bw")
            if isinstance(bulk_paper_bw, dict) and "single" in bulk_paper_bw and "double" in bulk_paper_bw:
                rates = bulk_paper_bw

    if sides == "Single-sided":
        return page_count * rates["single"]

    full_sheets = page_count // 2
    remaining_pages = page_count % 2

    return (
        full_sheets * rates["double"]
        + remaining_pages * rates["single"]
    )


def calculate_document_price(
    record: dict,
    print_rates: dict | None = None,
    finishing_rates: dict | None = None,
    bulk_rates: dict | None = None,
    order_total_pages: int | None = None,
) -> int:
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
                sides,
                print_rates=print_rates,
                bulk_rates=bulk_rates,
                order_total_pages=order_total_pages,
            )
            + calculate_group_price(
                bw_pages,
                "bw",
                paper_size,
                sides,
                print_rates=print_rates,
                bulk_rates=bulk_rates,
                order_total_pages=order_total_pages,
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
            sides,
            print_rates=print_rates,
            bulk_rates=bulk_rates,
            order_total_pages=order_total_pages,
        )

    active_finishing_rates = finishing_rates or FINISHING_RATES
    finishing_per_copy = active_finishing_rates[finishing]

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
        order_meta_resp = (
            supabase_admin
            .table(ORDERS_TABLE)
            .select("amount_paise, price_snapshot")
            .eq("id", order_id)
            .limit(1)
            .execute()
        )
        order_meta = (order_meta_resp.data or [{}])[0]
        snapshot = order_meta.get("price_snapshot") if isinstance(order_meta, dict) else None
        snapshot_print_rates = None
        snapshot_finishing_rates = None
        snapshot_bulk_rates = None
        if isinstance(snapshot, dict):
            if isinstance(snapshot.get("rates_paise"), dict):
                snapshot_print_rates = snapshot["rates_paise"].get("printing")
                snapshot_finishing_rates = snapshot["rates_paise"].get("finishing")
                snapshot_bulk_rates = snapshot["rates_paise"].get("bulk")
            elif isinstance(snapshot.get("rates"), dict):
                from xenova_routes import rupees_dict_to_paise, extract_bulk_paise
                snapshot_print_rates, snapshot_finishing_rates = rupees_dict_to_paise(snapshot["rates"])
                if isinstance(snapshot["rates"].get("bulk"), dict):
                    snapshot_bulk_rates = extract_bulk_paise(snapshot["rates"])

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

        order_total_pages = sum(
            int(r.get("page_count") or 0) * int(r.get("copies") or 1)
            for r in records
            if not isinstance(r.get("page_count"), bool) and isinstance(r.get("page_count"), int)
            and not isinstance(r.get("copies"), bool) and isinstance(r.get("copies"), int)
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

            if record["paper_size"] not in (snapshot_print_rates or PRINT_RATES):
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

            if record["finishing"] not in (snapshot_finishing_rates or FINISHING_RATES):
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

            total_amount_paise += calculate_document_price(
                record,
                print_rates=snapshot_print_rates,
                finishing_rates=snapshot_finishing_rates,
                bulk_rates=snapshot_bulk_rates,
                order_total_pages=order_total_pages,
            )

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
# STUDENT WALLET - SIMULATION MODE
# --------------------------------------------------

WALLET_SIMULATION_MODE = (
    os.getenv("WALLET_SIMULATION_MODE", "false").lower() == "true"
)


class WalletTopupRequest(BaseModel):
    amount_paise: int
    idempotency_key: str


@app.get("/wallet")
def get_wallet(user=Depends(get_authenticated_student)):
    student_id = str(user.id)

    try:
        result = supabase_admin.rpc(
            "wallet_get_or_create",
            {"p_student_id": student_id}
        ).execute()

        return {
            "success": True,
            "simulation_mode": WALLET_SIMULATION_MODE,
            "wallet": result.data
        }

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Unable to retrieve wallet."
        )


@app.get("/wallet/transactions")
def get_wallet_transactions(
    user=Depends(get_authenticated_student)
):
    student_id = str(user.id)

    try:
        wallet_result = supabase_admin.table(
            "student_wallets"
        ).select(
            "id"
        ).eq(
            "student_id", student_id
        ).limit(1).execute()

        if not wallet_result.data:
            return {"success": True, "transactions": []}

        wallet_id = wallet_result.data[0]["id"]

        try:
            transaction_result = supabase_admin.table(
                "wallet_transactions"
            ).select(
                "id,transaction_type,source,amount_paise,"
                "balance_after_paise,transaction_status,"
                "idempotency_key,description,created_at,order_id"
            ).eq(
                "wallet_id", wallet_id
            ).order(
                "created_at", desc=True
            ).limit(50).execute()
        except Exception:
            transaction_result = supabase_admin.table(
                "wallet_transactions"
            ).select(
                "id,transaction_type,source,amount_paise,"
                "balance_after_paise,transaction_status,"
                "description,created_at,order_id"
            ).eq(
                "wallet_id", wallet_id
            ).order(
                "created_at", desc=True
            ).limit(50).execute()

        enriched = []
        for row in (transaction_result.data or []):
            tx = dict(row)
            source_val = str(tx.get("source") or "").strip()
            desc_val = str(tx.get("description") or "").strip()
            tx_type = str(tx.get("transaction_type") or "").lower()
            is_sim = (
                source_val.upper() in ("SIMULATED", "TEST_MODE")
                or "TEST_MODE" in desc_val.upper()
                or "NOT REAL MONEY" in desc_val.upper()
                or "SIMULATED" in desc_val.upper()
            )
            if is_sim:
                pm = "TEST_MODE"
                lbl = "Test Credit — Not Real Money"
            elif source_val == "razorpay_qr":
                pm = "razorpay_qr"
                lbl = "Dynamic QR Wallet Credit"
            elif source_val == "razorpay_checkout":
                pm = "razorpay_checkout"
                lbl = "Razorpay Online Credit"
            elif tx_type == "debit":
                pm = "wallet_order"
                lbl = "Order Payment"
            else:
                pm = source_val or "wallet"
                lbl = "Wallet Credit"
            tx["is_simulated"] = is_sim
            tx["payment_method"] = pm
            tx["display_label"] = lbl
            tx["transaction_ref"] = tx.get("idempotency_key") or tx.get("order_id") or tx.get("id")
            enriched.append(tx)

        return {
            "success": True,
            "transactions": enriched
        }

    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Unable to retrieve wallet transactions."
        )


def get_authenticated_test_admin(user=Depends(get_authenticated_user)):
    app_role = (getattr(user, "app_metadata", None) or {}).get("role")
    if app_role not in ("admin", "test_admin"):
        raise HTTPException(
            status_code=403,
            detail="Test/admin authorization is required for simulated wallet top-ups."
        )
    return user


@app.post("/wallet/simulated-topup")
def simulated_wallet_topup(
    request: WalletTopupRequest,
    user=Depends(get_authenticated_test_admin)
):
    if not WALLET_SIMULATION_MODE:
        raise HTTPException(
            status_code=403,
            detail="Wallet simulation mode is disabled."
        )

    if request.amount_paise < 100 or request.amount_paise > 1000000:
        raise HTTPException(
            status_code=400,
            detail="Enter a simulated amount between ₹1 and ₹10,000."
        )

    try:
        result = supabase_admin.rpc(
            "wallet_credit_simulated",
            {
                "p_student_id": str(user.id),
                "p_amount_paise": request.amount_paise,
                "p_idempotency_key": request.idempotency_key,
                "p_description": "Simulated test wallet top-up"
            }
        ).execute()

        return {
            "success": True,
            "simulation_mode": True,
            "result": result.data
        }

    except Exception:
        raise HTTPException(
            status_code=400,
            detail="Simulated wallet top-up could not be completed."
        )


def generate_and_store_collection_otp(order_id: str, student_id: str) -> str | None:
    order = get_student_order(order_id, student_id)
    now = datetime.now(timezone.utc)

    existing_hash = order.get("otp_hash")
    existing_expires = order.get("otp_expires_at")
    if existing_hash and not order.get("otp_verified_at") and existing_expires:
        try:
            expires_dt = datetime.fromisoformat(existing_expires.replace("Z", "+00:00"))
            if expires_dt > now:
                return None
        except ValueError:
            pass

    otp = str(secrets.randbelow(900000) + 100000)
    salt = secrets.token_hex(16)
    otp_hash = hashlib.sha256(f"{salt}:{otp}".encode("utf-8")).hexdigest()
    expires_at = datetime.fromtimestamp(
        now.timestamp() + 24 * 60 * 60,
        tz=timezone.utc
    ).isoformat()

    supabase_admin.table(ORDERS_TABLE).update({
        "otp_hash": otp_hash,
        "otp_salt": salt,
        "otp_expires_at": expires_at,
        "otp_attempts": 0,
        "otp_max_attempts": 5,
    }).eq("id", order_id).eq("student_id", student_id).execute()

    return otp


OTP_REGEN_COOLDOWN_SECONDS = 60


def safe_generate_collection_otp(order_id: str, student_id: str) -> str | None:
    try:
        return generate_and_store_collection_otp(order_id, student_id)
    except Exception:
        return None


def safe_create_order_notification(order_id: str, event_type: str):
    try:
        from xenova_routes import create_order_notification_idempotent
        return create_order_notification_idempotent(supabase_admin, ORDERS_TABLE, order_id, event_type)
    except Exception:
        return None


def safe_ensure_order_bill(order_id: str, collection_status_override: str | None = None):
    try:
        from xenova_routes import ensure_order_bill
        return ensure_order_bill(
            supabase_admin,
            ORDERS_TABLE,
            ORDER_FILES_TABLE,
            order_id,
            collection_status_override=collection_status_override,
        )
    except Exception:
        return None


def safe_update_order_fields(order_id: str, base_fields: dict, extended_fields: dict | None = None):
    payload = {**base_fields, **(extended_fields or {})}
    try:
        return supabase_admin.table(ORDERS_TABLE).update(payload).eq("id", order_id).execute()
    except Exception:
        return supabase_admin.table(ORDERS_TABLE).update(base_fields).eq("id", order_id).execute()


def update_order_status_resilient(
    order_id: str,
    target_status: str,
    base_extra: dict | None = None,
    extended_extra: dict | None = None,
):
    base = {"status": target_status, **(base_extra or {})}
    ext = {**(extended_extra or {})}
    try:
        res = supabase_admin.table(ORDERS_TABLE).update({**base, **ext}).eq("id", order_id).execute()
        if getattr(res, "data", None):
            return res
    except Exception:
        pass

    try:
        res = supabase_admin.table(ORDERS_TABLE).update(base).eq("id", order_id).execute()
        if getattr(res, "data", None):
            return res
    except Exception:
        pass

    legacy_status = LEGACY_DB_STATUS_MAP.get(target_status, target_status)
    legacy_base = {"status": legacy_status, **(base_extra or {})}
    try:
        return supabase_admin.table(ORDERS_TABLE).update({**legacy_base, **ext}).eq("id", order_id).execute()
    except Exception:
        return supabase_admin.table(ORDERS_TABLE).update(legacy_base).eq("id", order_id).execute()


OTP_VERIFY_COOLDOWN_SECONDS = 2
_OTP_VERIFY_LAST_ATTEMPT: dict[str, float] = {}


def _audit_otp_attempt(actor_id: str, order_id: str, outcome: str, details: dict | None = None):
    try:
        supabase_admin.table("audit_logs").insert({
            "actor_id": actor_id,
            "actor_role": "shopkeeper",
            "action": f"otp_verify_{outcome}",
            "target_id": order_id,
            "details": details or {},
        }).execute()
    except Exception:
        pass


@app.post("/orders/{order_id}/regenerate-otp")
def regenerate_collection_otp(
    order_id: str,
    user=Depends(get_authenticated_student)
):
    student_id = str(user.id)
    now = datetime.now(timezone.utc)

    otp = str(secrets.randbelow(900000) + 100000)
    salt = secrets.token_hex(16)
    otp_hash = hashlib.sha256(f"{salt}:{otp}".encode("utf-8")).hexdigest()
    expires_at = datetime.fromtimestamp(
        now.timestamp() + 24 * 60 * 60,
        tz=timezone.utc
    ).isoformat()

    try:
        supabase_admin.rpc(
            "orders_regenerate_otp",
            {
                "p_order_id": order_id,
                "p_student_id": student_id,
                "p_otp_hash": otp_hash,
                "p_otp_salt": salt,
                "p_expires_at": expires_at,
                "p_cooldown_seconds": OTP_REGEN_COOLDOWN_SECONDS,
            }
        ).execute()
    except Exception as error:
        message = str(error).lower()
        if (
            "not paid" in message
            or "could not find" in message
            or "does not exist" in message
            or "schema cache" in message
        ):
            # Support simulated TEST_MODE orders (and paid orders if RPC is not deployed)
            # while enforcing cooldown & reissue limits.
            order = get_student_order(order_id, student_id)
            if order.get("payment_status") in ("paid", "simulated"):
                if order.get("otp_verified_at") or order.get("status") in ("COLLECTED", "completed"):
                    raise HTTPException(status_code=409, detail="This order has already been collected.")
                regen_count = int(order.get("otp_regen_count") or 0)
                if regen_count >= 5:
                    raise HTTPException(status_code=429, detail="Maximum OTP reissue limit reached for this order.")
                last_sent = order.get("otp_last_sent_at")
                if last_sent:
                    try:
                        last_dt = datetime.fromisoformat(last_sent.replace("Z", "+00:00"))
                        if (now - last_dt).total_seconds() < OTP_REGEN_COOLDOWN_SECONDS:
                            raise HTTPException(status_code=429, detail="Please wait before requesting another collection OTP.")
                    except ValueError:
                        pass
                supabase_admin.table(ORDERS_TABLE).update({
                    "otp_hash": otp_hash,
                    "otp_salt": salt,
                    "otp_expires_at": expires_at,
                    "otp_attempts": 0,
                    "otp_regen_count": regen_count + 1,
                    "otp_last_sent_at": now.isoformat(),
                }).eq("id", order_id).eq("student_id", student_id).execute()
                return {
                    "success": True,
                    "message": "Collection OTP generated successfully.",
                    "collection_otp": otp,
                }
            raise HTTPException(status_code=400, detail="Collection OTP can only be generated for paid or simulated orders.")
        if "not found" in message:
            raise HTTPException(status_code=404, detail="Order not found.")
        if "already collected" in message or "already verified" in message:
            raise HTTPException(status_code=409, detail="This order has already been collected.")
        if "reissue limit" in message or "maximum" in message:
            raise HTTPException(status_code=429, detail="Maximum OTP reissue limit reached for this order.")
        if "cooldown" in message or "wait" in message:
            raise HTTPException(status_code=429, detail="Please wait before requesting another collection OTP.")
        raise HTTPException(
            status_code=500,
            detail="Unable to generate collection OTP. Please try again."
        )

    return {
        "success": True,
        "message": "Collection OTP generated successfully.",
        "collection_otp": otp,
    }


@app.post("/payment/wallet")
def pay_with_wallet(
    request: WalletPayRequest,
    user=Depends(get_authenticated_student)
):
    student_id = str(user.id)
    order = get_student_order(request.order_id, student_id)

    if order.get("payment_status") in ("paid", "simulated"):
        raise HTTPException(
            status_code=409,
            detail="This order has already been paid."
        )

    if order.get("status") != "draft":
        raise HTTPException(
            status_code=400,
            detail="Only draft orders can be paid for."
        )

    if get_active_qr(request.order_id):
        raise HTTPException(
            status_code=409,
            detail="An active QR payment already exists. Close it before paying with wallet."
        )

    amount_paise = calculate_saved_order_total(request.order_id)
    if isinstance(amount_paise, bool) or not isinstance(amount_paise, int) or amount_paise <= 0:
        raise HTTPException(
            status_code=400,
            detail="The calculated payment amount is invalid."
        )

    try:
        supabase_admin.rpc(
            "wallet_pay_order",
            {
                "p_student_id": student_id,
                "p_order_id": request.order_id,
                "p_amount_paise": amount_paise,
            }
        ).execute()
    except Exception as error:
        message = str(error)
        if "insufficient" in message.lower():
            raise HTTPException(status_code=400, detail="Insufficient wallet balance.")
        if "already paid" in message.lower():
            raise HTTPException(status_code=409, detail="This order has already been paid.")
        raise HTTPException(
            status_code=400,
            detail="Wallet payment could not be completed."
        )

    safe_update_order_fields(
        request.order_id,
        {"status": "confirmed"},
        {
            "payment_method": "wallet",
            "is_simulated": False,
            "status_updated_at": datetime.now(timezone.utc).isoformat(),
        },
    )
    collection_otp = safe_generate_collection_otp(request.order_id, student_id)
    bill = safe_ensure_order_bill(request.order_id, collection_status_override="CONFIRMED")

    return {
        "success": True,
        "message": "Wallet payment verified successfully.",
        "collection_otp": collection_otp,
        "bill": bill,
        "order": {
            "id": request.order_id,
            "order_code": order["order_code"],
            "status": "CONFIRMED",
            "payment_status": "paid",
            "payment_method": "wallet",
            "is_simulated": False,
            "bill_number": (bill or {}).get("bill_number"),
        },
    }


@app.post("/orders/{order_id}/verify-otp")
def verify_order_collection_otp(
    order_id: str,
    request: VerifyOtpRequest,
    shopkeeper=Depends(get_authenticated_shopkeeper)
):
    shopkeeper_id = str(shopkeeper.id)
    now_dt = datetime.now(timezone.utc)
    now_ts = now_dt.timestamp()

    last_ts = _OTP_VERIFY_LAST_ATTEMPT.get(order_id)
    if last_ts is not None and (now_ts - last_ts) < OTP_VERIFY_COOLDOWN_SECONDS:
        _audit_otp_attempt(shopkeeper_id, order_id, "rate_limited")
        raise HTTPException(
            status_code=429,
            detail="Please wait a moment before retrying OTP verification.",
        )

    otp_value = request.otp.strip()
    if not re.fullmatch(r"\d{6}", otp_value):
        _audit_otp_attempt(shopkeeper_id, order_id, "invalid_format")
        raise HTTPException(status_code=400, detail="Enter a valid 6-digit OTP.")

    order_resp = (
        supabase_admin
        .table(ORDERS_TABLE)
        .select("*")
        .eq("id", order_id)
        .limit(1)
        .execute()
    )
    if not order_resp.data:
        raise HTTPException(status_code=404, detail="Order not found.")

    order = order_resp.data[0]
    if order.get("payment_status") not in ("paid", "simulated"):
        _audit_otp_attempt(shopkeeper_id, order_id, "unpaid")
        raise HTTPException(status_code=409, detail="Order payment is not verified.")

    if order.get("otp_verified_at") or order.get("status") in ("completed", "COLLECTED"):
        _audit_otp_attempt(shopkeeper_id, order_id, "already_used")
        raise HTTPException(status_code=409, detail="Order collection OTP has already been used.")

    saved_hash = order.get("otp_hash")
    saved_salt = order.get("otp_salt")
    if not saved_hash or not saved_salt:
        _audit_otp_attempt(shopkeeper_id, order_id, "missing")
        raise HTTPException(status_code=400, detail="No collection OTP found for this order.")

    expires_at = order.get("otp_expires_at")
    if expires_at:
        expires_dt = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
        if now_dt > expires_dt:
            _audit_otp_attempt(shopkeeper_id, order_id, "expired")
            raise HTTPException(status_code=400, detail="Collection OTP has expired.")

    attempts = int(order.get("otp_attempts") or 0)
    max_attempts = int(order.get("otp_max_attempts") or 5)
    if attempts >= max_attempts:
        _audit_otp_attempt(shopkeeper_id, order_id, "locked", {"attempts": attempts})
        raise HTTPException(status_code=429, detail="Maximum OTP verification attempts exceeded.")

    _OTP_VERIFY_LAST_ATTEMPT[order_id] = now_ts
    candidate_hash = hashlib.sha256(f"{saved_salt}:{otp_value}".encode("utf-8")).hexdigest()
    if not hmac.compare_digest(candidate_hash, saved_hash):
        supabase_admin.table(ORDERS_TABLE).update({
            "otp_attempts": attempts + 1
        }).eq("id", order_id).execute()
        _audit_otp_attempt(shopkeeper_id, order_id, "failed", {"attempts": attempts + 1})
        raise HTTPException(status_code=400, detail="Invalid collection OTP.")

    verified_at = now_dt.isoformat()
    update_order_status_resilient(
        order_id,
        "COLLECTED",
        base_extra={"otp_verified_at": verified_at},
        extended_extra={"collected_at": verified_at, "status_updated_at": verified_at},
    )
    bill = safe_ensure_order_bill(order_id, collection_status_override="COLLECTED")
    safe_create_order_notification(order_id, "COLLECTED")
    _audit_otp_attempt(shopkeeper_id, order_id, "success", {"bill_number": (bill or {}).get("bill_number")})

    return {
        "success": True,
        "message": "Order collection verified and marked as COLLECTED.",
        "order_id": order_id,
        "status": "COLLECTED",
        "bill": bill,
    }

# --------------------------------------------------
# CREATE RAZORPAY ORDER
# EXISTING ONLINE CHECKOUT
# --------------------------------------------------

@app.post("/payment/create-order")
def create_payment_order(
    request: CreatePaymentRequest,
    user=Depends(get_authenticated_student)
):
    print("[PAYMENT] create-order route reached", flush=True)

    student_id = str(user.id)

    # 1. Retrieve and validate the student's order.
    order = get_student_order(request.order_id, student_id)

    if order.get("status") != "draft":
        raise HTTPException(
            status_code=400,
            detail="Only draft orders can be paid for."
        )

    if order.get("payment_status") == "paid":
        raise HTTPException(
            status_code=409,
            detail="This order has already been paid."
        )

    # 2. Prevent online checkout while a QR payment is active.
    active_qr = get_active_qr(request.order_id)
    if active_qr:
        raise HTTPException(
            status_code=409,
            detail="An active QR payment already exists. Close it before using online checkout."
        )

    # 3. Always calculate the amount from saved database records.
    amount_paise = calculate_saved_order_total(request.order_id)
    if isinstance(amount_paise, bool) or not isinstance(amount_paise, int) or amount_paise <= 0:
        raise HTTPException(
            status_code=400,
            detail="The calculated payment amount is invalid."
        )

    # 4. Reuse an existing Razorpay order if one was already created.
    existing_razorpay_order_id = order.get("razorpay_order_id")
    if existing_razorpay_order_id:
        try:
            print("[PAYMENT] Checking existing Razorpay order", flush=True)
            existing_payment_order = razorpay_client.order.fetch(
                existing_razorpay_order_id
            )

            if (
                int(existing_payment_order.get("amount", -1)) != amount_paise
                or existing_payment_order.get("currency") != "INR"
            ):
                raise HTTPException(
                    status_code=409,
                    detail="The saved payment amount does not match the current order amount."
                )

            print("[PAYMENT] Existing Razorpay order is valid", flush=True)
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
        except Exception as error:
            print(
                "[PAYMENT] Existing Razorpay order fetch failed:",
                type(error).__name__,
                str(error),
                flush=True,
            )
            raise HTTPException(
                status_code=502,
                detail="Unable to retrieve the existing payment order. Please retry."
            )

    # 5. Create the order with Razorpay. Keep this separate from the DB update
    # so the terminal tells us exactly which operation failed.
    razorpay_payload = {
        "amount": amount_paise,
        "currency": "INR",
        "receipt": order["order_code"],
        "notes": {
            "order_id": request.order_id,
            "student_id": student_id,
        },
    }

    try:
        print(
            f"[PAYMENT] Creating Razorpay order; amount_paise={amount_paise}",
            flush=True,
        )
        razorpay_order = razorpay_client.order.create(razorpay_payload)

        if not isinstance(razorpay_order, dict) or not razorpay_order.get("id"):
            raise RuntimeError("Razorpay response did not contain an order ID.")

        razorpay_order_id = razorpay_order["id"]
        print(
            f"[PAYMENT] Razorpay order created: {razorpay_order_id}",
            flush=True,
        )

    except Exception as error:
        err_msg = str(error)
        err_lower = err_msg.lower()
        if "authentication" in err_lower or "unauthorized" in err_lower:
            category = "auth_failure"
        elif "access denied" in err_lower:
            category = "account_access_denied"
        else:
            category = "provider_error"
        print(
            "[PAYMENT] RAZORPAY ORDER CREATE FAILED:",
            f"type={type(error).__name__}",
            f"category={category}",
            f"mode={_rzp_mode}",
            f"detail={err_msg}",
            flush=True,
        )
        raise HTTPException(
            status_code=502,
            detail="Razorpay could not create the payment order. Check the backend terminal for the payment diagnostic."
        )

    # 6. Save the Razorpay order ID in Supabase before returning to the browser.
    try:
        print("[PAYMENT] Saving Razorpay order ID in Supabase", flush=True)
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
            .eq("student_id", student_id)
            .eq("status", "draft")
            .execute()
        )

        if not update_response.data:
            print(
                "[PAYMENT] Supabase update returned no matching order row",
                flush=True,
            )
            raise HTTPException(
                status_code=409,
                detail="Order changed while preparing payment. Refresh your orders and retry."
            )

    except HTTPException:
        raise
    except Exception as error:
        print(
            "[PAYMENT] SUPABASE ORDER UPDATE FAILED:",
            type(error).__name__,
            str(error),
            flush=True,
        )
        raise HTTPException(
            status_code=500,
            detail="Razorpay created the payment session, but the order could not be updated in the database. Contact the shop before retrying."
        )

    print("[PAYMENT] create-order completed successfully", flush=True)
    return {
        "success": True,
        "key_id": RAZORPAY_KEY_ID,
        "razorpay_order_id": razorpay_order_id,
        "amount": amount_paise,
        "currency": "INR",
        "order_id": request.order_id,
    }


# --------------------------------------------------
# CREATE DYNAMIC UPI QR PAYMENT
# USES payment_qr_codes TABLE
# --------------------------------------------------

@app.post("/payment/create-qr")
def create_qr_payment(
    request: CreateQrPaymentRequest,
    user=Depends(get_authenticated_student)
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
            "name": "ZENVOVA Smart Xerox Shop",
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
    user=Depends(get_authenticated_student)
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
# CHECK / VERIFY DYNAMIC QR PAYMENT
# --------------------------------------------------

@app.post("/payment/check-qr")
def check_qr_payment(
    request: CheckQrPaymentRequest,
    user=Depends(get_authenticated_student)
):
    student_id = str(user.id)
    order = get_student_order(request.order_id, student_id)

    # Idempotent response when this QR payment was already recorded.
    if order.get("payment_status") == "paid":
        return {
            "success": True,
            "paid": True,
            "message": "Payment is already verified.",
            "order": {
                "id": request.order_id,
                "order_code": order.get("order_code"),
                "status": order.get("status"),
                "payment_status": "paid",
            },
        }

    if order.get("status") != "draft":
        raise HTTPException(
            status_code=409,
            detail="This order is not awaiting payment."
        )

    # Read the QR record, including non-active records, so repeated polling
    # can correctly report closed/expired states.
    try:
        qr_response = (
            supabase_admin
            .table(QR_TABLE)
            .select("*")
            .eq("order_id", request.order_id)
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )
        qr_records = qr_response.data or []
        qr_record = qr_records[0] if qr_records else None
    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Unable to retrieve QR payment information."
        )

    if not qr_record:
        raise HTTPException(
            status_code=404,
            detail="No QR payment has been created for this order."
        )

    qr_id = qr_record.get("razorpay_qr_code_id")
    if not qr_id:
        raise HTTPException(
            status_code=500,
            detail="QR payment information is incomplete."
        )

    try:
        qr = razorpay_client.qrcode.fetch(qr_id)
        qr_status = str(qr.get("status", "active")).lower()
        expected_amount = int(qr_record.get("amount_paise", 0))
        received_amount = int(qr.get("payments_amount_received", 0) or 0)

        # Razorpay's QR payment list is the source for the actual payment ID.
        payment_collection = razorpay_client.qrcode.fetch_all_payments(qr_id)
        if isinstance(payment_collection, dict):
            payments = payment_collection.get("items", []) or []
        else:
            payments = []

    except Exception:
        raise HTTPException(
            status_code=502,
            detail="Unable to check the QR payment with Razorpay. Please retry."
        )

    if expected_amount <= 0:
        raise HTTPException(
            status_code=500,
            detail="The saved QR amount is invalid."
        )

    # Verify each candidate payment directly with Razorpay. Never trust a
    # payment ID or paid flag supplied by the browser.
    verified_payment = None
    for listed_payment in payments:
        payment_id = listed_payment.get("id") if isinstance(listed_payment, dict) else None
        if not payment_id:
            continue

        try:
            payment = razorpay_client.payment.fetch(payment_id)
        except Exception:
            # A temporary provider lookup failure should not mark the order paid.
            continue

        if (
            payment.get("status") == "captured"
            and payment.get("currency") == "INR"
            and int(payment.get("amount", -1)) == expected_amount
            and payment.get("qr_code_id") == qr_id
        ):
            verified_payment = payment
            break

    if verified_payment:
        payment_id = verified_payment["id"]
        verified_at = datetime.now(timezone.utc).isoformat()

        # QR was created for this order's fixed amount. Also cross-check the
        # aggregate amount reported by the QR before recording the payment.
        if received_amount != expected_amount:
            raise HTTPException(
                status_code=409,
                detail="The QR payment amount is not yet fully reconciled. Please retry shortly."
            )

        try:
            update_response = (
                supabase_admin
                .table(ORDERS_TABLE)
                .update({
                    "payment_status": "paid",
                    "razorpay_payment_id": payment_id,
                    "payment_verified_at": verified_at,
                    "status": "confirmed",
                })
                .eq("id", request.order_id)
                .eq("student_id", student_id)
                .eq("status", "draft")
                .eq("payment_status", "pending")
                .execute()
            )

            if not update_response.data:
                latest_order = get_student_order(request.order_id, student_id)
                if (
                    latest_order.get("payment_status") == "paid"
                    and latest_order.get("razorpay_payment_id") == payment_id
                ):
                    update_qr_status(qr_record["id"], "paid")
                    bill = safe_ensure_order_bill(request.order_id)
                    return {
                        "success": True,
                        "paid": True,
                        "message": "Payment was already verified.",
                        "bill": bill,
                        "order": {
                            "id": request.order_id,
                            "order_code": latest_order.get("order_code"),
                            "status": latest_order.get("status"),
                            "payment_status": "paid",
                            "bill_number": (bill or {}).get("bill_number"),
                        },
                    }

                raise HTTPException(
                    status_code=409,
                    detail="Order payment status changed. Please refresh."
                )

            safe_update_order_fields(
                request.order_id,
                {"status": "confirmed"},
                {"payment_method": "razorpay_qr", "is_simulated": False},
            )
            update_qr_status(qr_record["id"], "paid")
            collection_otp = safe_generate_collection_otp(request.order_id, student_id)
            bill = safe_ensure_order_bill(request.order_id, collection_status_override="CONFIRMED")

            return {
                "success": True,
                "paid": True,
                "message": "QR payment verified successfully.",
                "collection_otp": collection_otp,
                "bill": bill,
                "order": {
                    "id": request.order_id,
                    "order_code": order.get("order_code"),
                    "status": "CONFIRMED",
                    "payment_status": "paid",
                    "payment_method": "razorpay_qr",
                    "is_simulated": False,
                    "bill_number": (bill or {}).get("bill_number"),
                },
            }

        except HTTPException:
            raise
        except Exception:
            raise HTTPException(
                status_code=500,
                detail="Payment was verified but the order update failed. Please contact the shop."
            )

    # If no captured payment is available yet, report the provider's QR state.
    # Do not close a QR merely because the aggregate amount is non-zero.
    if qr_status == "expired":
        try:
            update_qr_status(qr_record["id"], "expired")
        except Exception:
            pass
        return {
            "success": True,
            "paid": False,
            "status": "expired",
            "message": "This QR code has expired. Create a new payment QR."
        }

    if qr_status in {"closed", "cancelled"}:
        try:
            update_qr_status(qr_record["id"], "closed")
        except Exception:
            pass
        return {
            "success": True,
            "paid": False,
            "status": "closed",
            "message": "This QR code is closed. Create a new payment QR."
        }

    return {
        "success": True,
        "paid": False,
        "status": "active",
        "message": "Payment has not been confirmed yet."
    }


# --------------------------------------------------
# VERIFY RAZORPAY ONLINE CHECKOUT PAYMENT
# --------------------------------------------------

@app.post("/payment/verify")
def verify_payment(
    request: VerifyPaymentRequest,
    user=Depends(get_authenticated_student)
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
                bill = safe_ensure_order_bill(request.order_id)
                return {
                    "success": True,
                    "message": "Payment was already verified.",
                    "bill": bill,
                    "order": {
                        "id": request.order_id,
                        "order_code": latest_order["order_code"],
                        "status": latest_order["status"],
                        "payment_status": "paid",
                        "bill_number": (bill or {}).get("bill_number"),
                    },
                }

            raise HTTPException(
                status_code=409,
                detail="Order payment status changed. Please refresh."
            )

        safe_update_order_fields(
            request.order_id,
            {"status": "confirmed"},
            {"payment_method": "razorpay_checkout", "is_simulated": False},
        )
        collection_otp = safe_generate_collection_otp(request.order_id, str(user.id))
        bill = safe_ensure_order_bill(request.order_id, collection_status_override="CONFIRMED")

        return {
            "success": True,
            "message": "Payment verified successfully.",
            "collection_otp": collection_otp,
            "bill": bill,
            "order": {
                "id": request.order_id,
                "order_code": order["order_code"],
                "status": "CONFIRMED",
                "payment_status": "paid",
                "payment_method": "razorpay_checkout",
                "is_simulated": False,
                "bill_number": (bill or {}).get("bill_number"),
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
    user=Depends(get_authenticated_student)
):
    uploaded_storage_paths = []
    created_order_id = None

    try:
        from xenova_routes import is_shop_open_safe, get_active_pricing_data, rupees_dict_to_paise, extract_bulk_paise
        if not is_shop_open_safe(supabase_admin):
            raise HTTPException(
                status_code=403,
                detail="The shop is currently CLOSED. New orders cannot be placed right now."
            )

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

            add_blank_back_page = bool(document.get("add_blank_back_page", False))
            add_blank_page = bool(document.get("add_blank_page", False))
            blank_back_applied = bool(document.get("blank_back_applied", False))
            selected_pages_expr = str(document.get("selected_pages") or "").strip()
            reverse_pages_expr = str(document.get("reverse_pages") or "").strip()
            consistent_border = bool(document.get("consistent_border", False))
            transform_applied = bool(document.get("transform_applied", blank_back_applied))
            if add_blank_back_page and sides != "Double-sided":
                raise HTTPException(
                    status_code=400,
                    detail="Blank Back Page is only supported for Double-sided printing."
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

                needs_transform = (
                    (not transform_applied)
                    and (
                        bool(selected_pages_expr)
                        or bool(reverse_pages_expr)
                        or add_blank_back_page
                        or add_blank_page
                        or consistent_border
                    )
                )
                if needs_transform:
                    try:
                        transformed_bytes, _summary = transform_pdf_pages(
                            pdf_files[file_index]["content"],
                            selected_pages_expr=selected_pages_expr or None,
                            reverse_pages_expr=reverse_pages_expr or None,
                            add_blank_after_page_one=(add_blank_back_page or add_blank_page),
                            consistent_border=consistent_border,
                        )
                        pdf_files[file_index] = {
                            "content": transformed_bytes,
                            "size": len(transformed_bytes),
                        }
                        pdf_page_counts[file_index] = _summary["final_page_count"]
                    except ValueError as err:
                        raise HTTPException(status_code=400, detail=str(err))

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
                    "add_blank_back_page": (add_blank_back_page or add_blank_page),
                    "selected_pages": selected_pages_expr,
                    "reverse_pages": reverse_pages_expr,
                    "consistent_border": consistent_border,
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
                    "add_blank_back_page": (add_blank_back_page or add_blank_page),
                    "selected_pages": selected_pages_expr,
                    "reverse_pages": reverse_pages_expr,
                    "consistent_border": consistent_border,
                })

        if used_file_indexes != set(range(len(pdf_files))):
            raise HTTPException(
                status_code=400,
                detail="Some uploaded PDFs are not associated with a document."
            )

        active_pricing = get_active_pricing_data(supabase_admin)
        active_print_paise, active_finishing_paise = rupees_dict_to_paise(active_pricing["rates"])
        active_bulk_paise = extract_bulk_paise(active_pricing["rates"])
        total_order_printable_pages = sum(
            r["page_count"] * r["copies"]
            for r in file_records
        )
        bulk_threshold = int(active_bulk_paise.get("threshold_pages") or 100)
        bulk_applied = total_order_printable_pages > bulk_threshold

        total_amount_paise = sum(
            calculate_document_price(
                record,
                print_rates=active_print_paise,
                finishing_rates=active_finishing_paise,
                bulk_rates=active_bulk_paise,
                order_total_pages=total_order_printable_pages,
            )
            for record in file_records
        )

        total_amount_rupees = total_amount_paise / 100
        price_snapshot = {
            "rates": active_pricing["rates"],
            "rates_paise": {
                "printing": active_print_paise,
                "finishing": active_finishing_paise,
                "bulk": active_bulk_paise,
            },
            "bulk_applied": bulk_applied,
            "bulk_threshold_pages": bulk_threshold,
            "total_printable_pages": total_order_printable_pages,
            "document_options": [
                {
                    "filename": r["original_filename"],
                    "page_count": r["page_count"],
                    "add_blank_back_page": bool(r.get("add_blank_back_page", False)),
                    "selected_pages": r.get("selected_pages") or "",
                    "reverse_pages": r.get("reverse_pages") or "",
                    "consistent_border": bool(r.get("consistent_border", False)),
                }
                for r in file_records
            ],
            "total_amount_paise": total_amount_paise,
            "captured_at": datetime.now(timezone.utc).isoformat(),
        }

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

        safe_update_order_fields(
            created_order_id,
            {"amount_paise": total_amount_paise},
            {
                "price_snapshot": price_snapshot,
                "original_filename": ", ".join(r["original_filename"] for r in file_records)[:255],
            },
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
                "price_snapshot": price_snapshot,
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

@app.post("/pdf/process-pages")
async def process_pdf_pages_endpoint(
    file: UploadFile = File(...),
    selected_pages: str = Form(default=""),
    reverse_pages: str = Form(default=""),
    add_blank_after_page_one: bool = Form(default=False),
    consistent_border: bool = Form(default=False),
    user=Depends(get_authenticated_student),
):
    try:
        if not file.filename:
            raise HTTPException(status_code=400, detail="Filename is missing.")
        extension = Path(file.filename).suffix.lower()
        if extension != ".pdf":
            raise HTTPException(status_code=400, detail="Only PDF files are accepted for page processing.")
        content = await file.read()
        if not content:
            raise HTTPException(status_code=400, detail="The uploaded PDF is empty.")
        if len(content) > MAX_FILE_SIZE:
            raise HTTPException(status_code=413, detail="PDF file must not exceed 10 MB.")

        try:
            out_bytes, summary = transform_pdf_pages(
                content,
                selected_pages_expr=selected_pages.strip() or None,
                reverse_pages_expr=reverse_pages.strip() or None,
                add_blank_after_page_one=add_blank_after_page_one,
                consistent_border=consistent_border,
            )
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))

        return Response(
            content=out_bytes,
            media_type="application/pdf",
            headers={
                "X-Original-Pages": str(summary["original_page_count"]),
                "X-Selected-Pages": str(summary["selected_page_count"]),
                "X-Final-Pages": str(summary["final_page_count"]),
                "X-Blank-Inserted": "true" if summary.get("blank_pages_inserted", 0) > 0 else "false",
                "X-Border-Source": str(summary.get("source", "default")),
                "X-Border-Info": json.dumps(summary),
            },
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail="Unable to process PDF page options.") from exc
    finally:
        await file.close()


@app.post("/pdf/blank-back-page")
async def generate_blank_back_page_pdf(
    file: UploadFile = File(...),
    user=Depends(get_authenticated_student),
):
    try:
        if not file.filename:
            raise HTTPException(status_code=400, detail="Filename is missing.")
        extension = Path(file.filename).suffix.lower()
        if extension != ".pdf":
            raise HTTPException(status_code=400, detail="Only PDF files are accepted for Blank Back Page processing.")
        content = await file.read()
        if not content:
            raise HTTPException(status_code=400, detail="The uploaded PDF is empty.")
        if len(content) > MAX_FILE_SIZE:
            raise HTTPException(status_code=413, detail="PDF file must not exceed 10 MB.")

        try:
            out_bytes, summary = insert_blank_back_page(content)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err))

        return Response(
            content=out_bytes,
            media_type="application/pdf",
            headers={
                "X-Original-Pages": str(summary["original_page_count"]),
                "X-Final-Pages": str(summary["final_page_count"]),
                "X-Border-Source": str(summary["source"]),
                "X-Border-Info": json.dumps(summary),
            },
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail="Unable to insert Blank Back Page into PDF.") from exc
    finally:
        await file.close()


@app.post("/convert")
async def convert_file(
    file: UploadFile = File(...),
    add_blank_back_page: bool = Form(default=False),
):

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

        response_headers = {}
        if add_blank_back_page:
            try:
                converted_bytes = output_path.read_bytes()
                out_bytes, summary = insert_blank_back_page(converted_bytes)
                output_path.write_bytes(out_bytes)
                response_headers = {
                    "X-Original-Pages": str(summary["original_page_count"]),
                    "X-Final-Pages": str(summary["final_page_count"]),
                    "X-Border-Source": str(summary["source"]),
                    "X-Border-Info": json.dumps(summary),
                }
            except ValueError as err:
                raise HTTPException(status_code=400, detail=str(err))

        return FileResponse(
            path=str(output_path),
            media_type="application/pdf",
            filename="converted.pdf",
            headers=response_headers,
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


from xenova_routes import register_xenova_routes

register_xenova_routes(
    app,
    supabase_admin=supabase_admin,
    orders_table=ORDERS_TABLE,
    order_files_table=ORDER_FILES_TABLE,
    qr_table=QR_TABLE,
    storage_bucket=os.getenv("SUPABASE_STORAGE_BUCKET", "print-files"),
    get_authenticated_user=get_authenticated_user,
    get_authenticated_student=get_authenticated_student,
    get_authenticated_shopkeeper=get_authenticated_shopkeeper,
    get_authenticated_test_admin=get_authenticated_test_admin,
    is_shopkeeper_user=is_shopkeeper_user,
    get_student_order=get_student_order,
    safe_generate_collection_otp=safe_generate_collection_otp,
    calculate_saved_order_total=calculate_saved_order_total,
    get_active_qr=get_active_qr,
    close_razorpay_qr=close_razorpay_qr,
    update_order_status_resilient=update_order_status_resilient,
    razorpay_client=razorpay_client,
    razorpay_key_id=RAZORPAY_KEY_ID,
)
