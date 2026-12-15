import copy
import os
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, Field

DEFAULT_BULK_PRICING: dict[str, Any] = {
    "threshold_pages": 100,
    "A4": {"bw": {"single": 1.5, "double": 2.0}},
    "A3": {"bw": {"single": 0.75, "double": 1.0}},
}

DEFAULT_PRICING_RATES: dict[str, Any] = {
    "printing": {
        "A4": {
            "bw": {"single": 2.0, "double": 3.0},
            "colour": {"single": 10.0, "double": 15.0},
        },
        "A3": {
            "bw": {"single": 5.0, "double": 7.0},
            "colour": {"single": 20.0, "double": 30.0},
        },
    },
    "finishing": {
        "none": 0.0,
        "single_staple": 0.0,
        "three_staples": 5.0,
        "soft_binding": 30.0,
        "spiral_binding": 60.0,
    },
    "bulk": copy.deepcopy(DEFAULT_BULK_PRICING),
}

SHARED_STATUSES = (
    "PRINTING",
    "PRINTED — OUT FOR DELIVERY",
    "COLLECTED",
)

HISTORICAL_STATUS_MAP = {
    "draft": "DRAFT",
    "confirmed": "CONFIRMED",
    "printing": "PRINTING",
    "pending": "CONFIRMED",
    "paid": "CONFIRMED",
    "processing": "PRINTING",
    "in_progress": "PRINTING",
    "pay_at_shop": "CONFIRMED",
    "printed — out for delivery": "PRINTED — OUT FOR DELIVERY",
    "printed - out for delivery": "PRINTED — OUT FOR DELIVERY",
    "ready": "PRINTED — OUT FOR DELIVERY",
    "ready_for_pickup": "PRINTED — OUT FOR DELIVERY",
    "out_for_delivery": "PRINTED — OUT FOR DELIVERY",
    "collected": "COLLECTED",
    "completed": "COLLECTED",
}


def normalize_order_status(raw_status: str | None) -> str:
    if not raw_status:
        return "CONFIRMED"
    cleaned = raw_status.strip()
    if cleaned in SHARED_STATUSES or cleaned in ("DRAFT", "CONFIRMED"):
        return cleaned
    return HISTORICAL_STATUS_MAP.get(cleaned.lower(), "CONFIRMED")


def round_paise(amount: float) -> float:
    return round(float(amount), 2)


def rupees_dict_to_paise(rates: dict[str, Any]) -> tuple[dict[str, Any], dict[str, int]]:
    printing_paise: dict[str, Any] = {}
    for paper in ("A4", "A3"):
        printing_paise[paper] = {}
        for ptype in ("bw", "colour"):
            printing_paise[paper][ptype] = {
                "single": int(round(float(rates["printing"][paper][ptype]["single"]) * 100)),
                "double": int(round(float(rates["printing"][paper][ptype]["double"]) * 100)),
            }

    finishing_paise: dict[str, int] = {
        key: int(round(float(rates["finishing"][key]) * 100))
        for key in ("none", "single_staple", "three_staples", "soft_binding", "spiral_binding")
    }
    return printing_paise, finishing_paise


def extract_bulk_paise(rates: dict[str, Any] | None) -> dict[str, Any]:
    bulk = (rates or {}).get("bulk") if isinstance(rates, dict) else None
    if not isinstance(bulk, dict):
        bulk = DEFAULT_BULK_PRICING
    threshold = int(bulk.get("threshold_pages") or 100)
    a4_bw = ((bulk.get("A4") or {}).get("bw")) or DEFAULT_BULK_PRICING["A4"]["bw"]
    a4_single_paise = int(round(float(a4_bw.get("single", 1.5)) * 100))
    a4_double_paise = int(round(float(a4_bw.get("double", 2.0)) * 100))
    a3_bw = ((bulk.get("A3") or {}).get("bw")) or {}
    a3_single_paise = int(round(float(a3_bw["single"]) * 100)) if "single" in a3_bw else int(round(a4_single_paise / 2))
    a3_double_paise = int(round(float(a3_bw["double"]) * 100)) if "double" in a3_bw else int(round(a4_double_paise / 2))
    return {
        "threshold_pages": threshold,
        "A4": {"bw": {"single": a4_single_paise, "double": a4_double_paise}},
        "A3": {"bw": {"single": a3_single_paise, "double": a3_double_paise}},
    }


def is_shop_open_safe(supabase_admin: Any) -> bool:
    try:
        res = supabase_admin.table("shop_settings").select("is_open").eq("id", "default").limit(1).execute()
        rows = getattr(res, "data", None) or []
        if rows:
            return bool(rows[0].get("is_open", True))
    except Exception:
        pass
    return True


def get_active_pricing_data(supabase_admin: Any) -> dict[str, Any]:
    try:
        res = supabase_admin.table("pricing_config").select("*").eq("id", "active").limit(1).execute()
        rows = getattr(res, "data", None) or []
        if rows and rows[0].get("rates"):
            merged_rates = copy.deepcopy(rows[0]["rates"])
            if "bulk" not in merged_rates:
                merged_rates["bulk"] = copy.deepcopy(DEFAULT_BULK_PRICING)
            return {
                "rates": merged_rates,
                "updated_at": rows[0].get("updated_at"),
                "updated_by": rows[0].get("updated_by"),
            }
    except Exception:
        pass
    return {
        "rates": copy.deepcopy(DEFAULT_PRICING_RATES),
        "updated_at": None,
        "updated_by": None,
    }


def validate_pricing_rates(rates: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(rates, dict):
        raise HTTPException(status_code=400, detail="Pricing rates must be an object.")
    printing = rates.get("printing")
    finishing = rates.get("finishing")
    if not isinstance(printing, dict) or not isinstance(finishing, dict):
        raise HTTPException(status_code=400, detail="Invalid pricing structure.")

    cleaned_printing: dict[str, Any] = {}
    for paper in ("A4", "A3"):
        paper_cfg = printing.get(paper)
        if not isinstance(paper_cfg, dict):
            raise HTTPException(status_code=400, detail=f"Missing pricing for {paper}.")
        cleaned_printing[paper] = {}
        for ptype in ("bw", "colour"):
            type_cfg = paper_cfg.get(ptype)
            if not isinstance(type_cfg, dict):
                raise HTTPException(status_code=400, detail=f"Missing {paper} {ptype} pricing.")
            cleaned_printing[paper][ptype] = {}
            for side in ("single", "double"):
                val = type_cfg.get(side)
                try:
                    num = float(val)
                except (TypeError, ValueError):
                    raise HTTPException(status_code=400, detail=f"Invalid price for {paper} {ptype} {side}.")
                if num < 0 or num > 10000:
                    raise HTTPException(status_code=400, detail=f"Price out of range for {paper} {ptype} {side}.")
                cleaned_printing[paper][ptype][side] = round_paise(num)

    cleaned_finishing: dict[str, float] = {}
    for key in ("none", "single_staple", "three_staples", "soft_binding", "spiral_binding"):
        val = finishing.get(key)
        try:
            num = float(val)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail=f"Invalid finishing price for {key}.")
        if num < 0 or num > 10000:
            raise HTTPException(status_code=400, detail=f"Finishing price out of range for {key}.")
        cleaned_finishing[key] = round_paise(num)

    raw_bulk = rates.get("bulk")
    if isinstance(raw_bulk, dict):
        threshold = int(raw_bulk.get("threshold_pages") or 100)
        if threshold < 1 or threshold > 10000:
            raise HTTPException(status_code=400, detail="Bulk threshold pages must be between 1 and 10000.")
        a4_raw = ((raw_bulk.get("A4") or {}).get("bw")) or DEFAULT_BULK_PRICING["A4"]["bw"]
        try:
            a4_s = round_paise(float(a4_raw["single"]))
            a4_d = round_paise(float(a4_raw["double"]))
        except (KeyError, TypeError, ValueError):
            raise HTTPException(status_code=400, detail="Invalid bulk A4 B&W rates.")
        if a4_s < 0 or a4_d < 0:
            raise HTTPException(status_code=400, detail="Bulk rates cannot be negative.")
        cleaned_bulk = {
            "threshold_pages": threshold,
            "A4": {"bw": {"single": a4_s, "double": a4_d}},
            "A3": {"bw": {"single": round_paise(a4_s / 2.0), "double": round_paise(a4_d / 2.0)}},
        }
    else:
        cleaned_bulk = copy.deepcopy(DEFAULT_BULK_PRICING)

    return {"printing": cleaned_printing, "finishing": cleaned_finishing, "bulk": cleaned_bulk}


def ensure_order_bill(
    supabase_admin: Any,
    orders_table: str,
    order_files_table: str,
    order_id: str,
    collection_status_override: str | None = None,
) -> dict[str, Any] | None:
    order_res = supabase_admin.table(orders_table).select("*").eq("id", order_id).limit(1).execute()
    order_rows = getattr(order_res, "data", None) or []
    if not order_rows:
        return None
    order = order_rows[0]

    # Return existing bill idempotently (updating collection_status if needed)
    existing_bill_res = supabase_admin.table("bills").select("*").eq("order_id", order_id).limit(1).execute()
    existing_bills = getattr(existing_bill_res, "data", None) or []
    if existing_bills:
        bill = existing_bills[0]
        bill_data = dict(bill.get("bill_data") or {})
        desired_collection_status = collection_status_override or normalize_order_status(order.get("status"))
        if bill_data.get("collection_status") != desired_collection_status:
            bill_data["collection_status"] = desired_collection_status
            try:
                supabase_admin.table("bills").update({"bill_data": bill_data}).eq("order_id", order_id).execute()
                supabase_admin.table(orders_table).update({"bill_data": bill_data}).eq("id", order_id).execute()
                bill["bill_data"] = bill_data
            except Exception:
                pass
        return bill

    files_res = supabase_admin.table(order_files_table).select("*").eq("order_id", order_id).execute()
    order_files = getattr(files_res, "data", None) or []

    now_iso = datetime.now(timezone.utc).isoformat()
    bill_number = f"ZNV-{datetime.now(timezone.utc).strftime('%Y%m%d')}-{str(uuid.uuid4())[:6].upper()}"

    payment_method = order.get("payment_method") or (
        "razorpay" if order.get("razorpay_payment_id") else "wallet" if order.get("payment_status") == "paid" else "unpaid"
    )
    is_simulated = bool(order.get("is_simulated")) or payment_method == "TEST_MODE" or order.get("payment_status") == "simulated"

    if is_simulated:
        payment_status_display = "TEST MODE — SIMULATED (NO REAL MONEY RECEIVED)"
    elif order.get("payment_status") == "paid":
        payment_status_display = "PAID"
    else:
        payment_status_display = "Pay at Shop / Unpaid"

    amount_paise = order.get("amount_paise")
    if amount_paise is not None:
        total_amount = round(int(amount_paise) / 100, 2)
    else:
        total_amount = float(order.get("total_amount") or order.get("amount") or 0)

    first_file = order_files[0] if order_files else {}
    filenames = ", ".join(f.get("original_filename", "") for f in order_files if f.get("original_filename"))
    total_pages = sum(int(f.get("page_count") or 0) for f in order_files) if order_files else order.get("page_count")

    collection_status = collection_status_override or normalize_order_status(order.get("status"))

    bill_data = {
        "shop_name": "ZENVOVA",
        "bill_number": bill_number,
        "order_id": order_id,
        "order_number": order.get("order_code") or order.get("order_number") or order_id,
        "generated_at": now_iso,
        "student_name": order.get("student_name") or order.get("student_email") or "Student",
        "original_filename": filenames or order.get("original_filename") or order.get("file_name") or "Document.pdf",
        "documents": [
            {
                "original_filename": f.get("original_filename"),
                "paper_size": f.get("paper_size"),
                "colour_mode": f.get("colour_mode"),
                "print_sides": f.get("print_sides"),
                "copies": f.get("copies"),
                "page_count": f.get("page_count"),
                "finishing": f.get("finishing"),
            }
            for f in order_files
        ],
        "paper_size": first_file.get("paper_size") or order.get("paper_size") or "A4",
        "print_type": first_file.get("colour_mode") or order.get("print_type") or "bw",
        "sides": first_file.get("print_sides") or order.get("sides") or "single",
        "copies": first_file.get("copies") or order.get("copies") or 1,
        "page_count": total_pages,
        "finishing": first_file.get("finishing") or order.get("finishing") or "none",
        "special_instructions": order.get("special_instructions") or "",
        "price_snapshot": order.get("price_snapshot") or {},
        "total_amount": total_amount,
        "amount_paise": amount_paise,
        "payment_method": payment_method,
        "is_simulated": is_simulated,
        "payment_status": order.get("payment_status") or "unpaid",
        "payment_status_display": payment_status_display,
        "collection_status": collection_status,
        "thank_you_message": "Thank you for choosing ZENVOVA. We sincerely appreciate your business and look forward to serving you again!",
    }

    bill_row_payload = {
        "order_id": order_id,
        "bill_number": bill_number,
        "student_id": str(order.get("student_id") or ""),
        "payment_method": payment_method,
        "is_simulated": is_simulated,
        "bill_data": bill_data,
    }

    try:
        insert_res = supabase_admin.table("bills").insert(bill_row_payload).execute()
        bill_row = (getattr(insert_res, "data", None) or [bill_row_payload])[0]
    except Exception:
        # Handle race condition / duplicate insert cleanly
        retry_res = supabase_admin.table("bills").select("*").eq("order_id", order_id).limit(1).execute()
        retry_rows = getattr(retry_res, "data", None) or []
        if retry_rows:
            return retry_rows[0]
        return {"order_id": order_id, "bill_number": bill_number, "bill_data": bill_data, "is_simulated": is_simulated}

    try:
        supabase_admin.table(orders_table).update({
            "bill_number": bill_number,
            "bill_generated_at": now_iso,
            "bill_data": bill_data,
        }).eq("id", order_id).execute()
    except Exception:
        pass

    return bill_row


NOTIFICATION_TEMPLATES = {
    "PRINTING": ("Printing Started", "Printing has started for your order #{order_code}."),
    "PRINTED — OUT FOR DELIVERY": ("Ready for Pickup / Delivery", "Your order #{order_code} is printed and out for delivery."),
    "COLLECTED": ("Order Collected", "Your order #{order_code} has been collected."),
}


def create_order_notification_idempotent(
    supabase_admin: Any,
    orders_table: str,
    order_id: str,
    event_type: str,
) -> dict[str, Any] | None:
    if event_type not in NOTIFICATION_TEMPLATES:
        return None
    try:
        existing_res = (
            supabase_admin
            .table("notifications")
            .select("*")
            .eq("order_id", order_id)
            .eq("event_type", event_type)
            .limit(1)
            .execute()
        )
        existing_rows = getattr(existing_res, "data", None) or []
        if existing_rows:
            return existing_rows[0]

        order_res = supabase_admin.table(orders_table).select("id,student_id,order_code").eq("id", order_id).limit(1).execute()
        order_rows = getattr(order_res, "data", None) or []
        if not order_rows:
            return None
        order = order_rows[0]
        order_code = order.get("order_code") or order_id
        title, msg_tpl = NOTIFICATION_TEMPLATES[event_type]
        payload = {
            "student_id": str(order.get("student_id") or ""),
            "order_id": order_id,
            "order_code": order_code,
            "event_type": event_type,
            "title": title,
            "message": msg_tpl.format(order_code=order_code),
            "is_read": False,
        }
        ins_res = supabase_admin.table("notifications").insert(payload).execute()
        return (getattr(ins_res, "data", None) or [payload])[0]
    except Exception:
        return None


class ShopStatusUpdateRequest(BaseModel):
    is_open: bool


class PricingUpdateRequest(BaseModel):
    rates: dict[str, Any]


class ShopkeeperStatusUpdateRequest(BaseModel):
    status: str = Field(..., min_length=1)


class TestModePaymentRequest(BaseModel):
    order_id: str


class WalletTopupCreateRequest(BaseModel):
    amount_paise: int
    idempotency_key: str


class WalletTopupVerifyCheckoutRequest(BaseModel):
    razorpay_order_id: str
    razorpay_payment_id: str
    razorpay_signature: str


class WalletTopupQrActionRequest(BaseModel):
    qr_code_id: str


def register_xenova_routes(
    app: FastAPI,
    *,
    supabase_admin: Any,
    orders_table: str,
    order_files_table: str,
    qr_table: str,
    storage_bucket: str,
    get_authenticated_user: Callable,
    get_authenticated_student: Callable,
    get_authenticated_shopkeeper: Callable,
    get_authenticated_test_admin: Callable,
    is_shopkeeper_user: Callable | None = None,
    get_student_order: Callable,
    safe_generate_collection_otp: Callable,
    calculate_saved_order_total: Callable,
    get_active_qr: Callable,
    close_razorpay_qr: Callable,
    update_order_status_resilient: Callable,
    razorpay_client: Any = None,
    razorpay_key_id: str | None = None,
) -> None:
    def _is_payment_test_mode_enabled() -> bool:
        return os.getenv("PAYMENT_TEST_MODE", "false").lower() == "true"

    def _log_audit(actor_id: str, actor_role: str, action: str, target_id: str | None = None, details: dict | None = None) -> None:
        try:
            supabase_admin.table("audit_logs").insert({
                "actor_id": actor_id,
                "actor_role": actor_role,
                "action": action,
                "target_id": target_id,
                "details": details or {},
            }).execute()
        except Exception:
            pass

    def _get_shop_status() -> dict[str, Any]:
        try:
            res = supabase_admin.table("shop_settings").select("*").eq("id", "default").limit(1).execute()
            rows = getattr(res, "data", None) or []
            if rows:
                row = rows[0]
                return {
                    "is_open": bool(row.get("is_open", True)),
                    "status": "OPEN" if row.get("is_open", True) else "CLOSED",
                    "updated_at": row.get("updated_at"),
                }
        except Exception:
            pass
        return {"is_open": True, "status": "OPEN", "updated_at": None}

    @app.get("/shop/status")
    def get_shop_status():
        return _get_shop_status()

    @app.put("/shop/status")
    def update_shop_status(
        payload: ShopStatusUpdateRequest,
        shopkeeper=Depends(get_authenticated_shopkeeper),
    ):
        now_iso = datetime.now(timezone.utc).isoformat()
        try:
            supabase_admin.table("shop_settings").upsert({
                "id": "default",
                "is_open": payload.is_open,
                "updated_at": now_iso,
                "updated_by": str(shopkeeper.id),
            }).execute()
        except Exception as exc:
            raise HTTPException(status_code=500, detail="Unable to update shop availability.") from exc

        _log_audit(str(shopkeeper.id), "shopkeeper", "shop_status_update", "default", {"is_open": payload.is_open})
        return {
            "is_open": payload.is_open,
            "status": "OPEN" if payload.is_open else "CLOSED",
            "updated_at": now_iso,
        }

    @app.get("/pricing")
    def get_pricing():
        return get_active_pricing_data(supabase_admin)

    @app.put("/pricing")
    def update_pricing(
        payload: PricingUpdateRequest,
        shopkeeper=Depends(get_authenticated_shopkeeper),
    ):
        cleaned = validate_pricing_rates(payload.rates)
        now_iso = datetime.now(timezone.utc).isoformat()
        try:
            supabase_admin.table("pricing_config").upsert({
                "id": "active",
                "rates": cleaned,
                "updated_at": now_iso,
                "updated_by": str(shopkeeper.id),
            }).execute()
        except Exception as exc:
            raise HTTPException(status_code=500, detail="Unable to save pricing configuration.") from exc

        _log_audit(str(shopkeeper.id), "shopkeeper", "pricing_update", "active", cleaned)
        return {"rates": cleaned, "updated_at": now_iso, "updated_by": str(shopkeeper.id)}

    @app.post("/pricing/restore-defaults")
    def restore_default_pricing(shopkeeper=Depends(get_authenticated_shopkeeper)):
        now_iso = datetime.now(timezone.utc).isoformat()
        defaults = copy.deepcopy(DEFAULT_PRICING_RATES)
        try:
            supabase_admin.table("pricing_config").upsert({
                "id": "active",
                "rates": defaults,
                "updated_at": now_iso,
                "updated_by": str(shopkeeper.id),
            }).execute()
        except Exception as exc:
            raise HTTPException(status_code=500, detail="Unable to restore default pricing.") from exc

        _log_audit(str(shopkeeper.id), "shopkeeper", "pricing_restore_defaults", "active", {})
        return {"rates": defaults, "updated_at": now_iso, "updated_by": str(shopkeeper.id)}

    @app.get("/payment/config")
    def get_payment_config(authorization: str | None = Header(default=None)):
        test_flag = _is_payment_test_mode_enabled()
        user_authorized_for_test = False
        if test_flag and authorization:
            scheme, _, token = authorization.partition(" ")
            if scheme.lower() == "bearer" and token.strip():
                try:
                    resp = supabase_admin.auth.get_user(token.strip())
                    user = resp.user if resp else None
                    if user:
                        if callable(is_shopkeeper_user):
                            user_authorized_for_test = not is_shopkeeper_user(user)
                        else:
                            app_role = (getattr(user, "app_metadata", None) or {}).get("role")
                            user_authorized_for_test = app_role != "shopkeeper"
                except Exception:
                    user_authorized_for_test = False

        return {
            "real_payment_enabled": True,
            "test_mode_enabled": test_flag,
            "test_mode_available": bool(test_flag and user_authorized_for_test),
            "pay_at_shop_enabled": False,
        }

    @app.post("/payment/test-mode")
    def pay_with_test_mode(
        payload: TestModePaymentRequest,
        user=Depends(get_authenticated_student),
    ):
        if not _is_payment_test_mode_enabled():
            raise HTTPException(
                status_code=403,
                detail="Payment Test Mode is disabled in this environment.",
            )

        student_id = str(user.id)
        order = get_student_order(payload.order_id, student_id)

        if order.get("payment_status") in ("paid", "simulated"):
            raise HTTPException(
                status_code=409,
                detail="This order already has a verified or simulated payment.",
            )

        if order.get("status") != "draft":
            raise HTTPException(
                status_code=400,
                detail="Only draft orders can enter Test Mode payment.",
            )

        active_qr = get_active_qr(payload.order_id)
        if active_qr and active_qr.get("razorpay_qr_code_id"):
            try:
                close_razorpay_qr(active_qr["razorpay_qr_code_id"])
            except Exception:
                raise HTTPException(
                    status_code=409,
                    detail="Close the active QR code before running Test Mode.",
                )

        amount_paise = calculate_saved_order_total(payload.order_id)
        now_iso = datetime.now(timezone.utc).isoformat()
        active_pricing = get_active_pricing_data(supabase_admin)
        snapshot = order.get("price_snapshot") or {
            "rates": active_pricing["rates"],
            "total_amount_paise": amount_paise,
            "captured_at": now_iso,
        }

        try:
            claim_res = (
                supabase_admin
                .table(orders_table)
                .update({
                    "status": "confirmed",
                    "payment_status": "simulated",
                    "payment_verified_at": now_iso,
                    "amount_paise": amount_paise,
                })
                .eq("id", payload.order_id)
                .eq("student_id", student_id)
                .eq("status", "draft")
                .execute()
            )
            if not getattr(claim_res, "data", None):
                raise HTTPException(
                    status_code=409,
                    detail="This order already has a verified or simulated payment.",
                )
            try:
                supabase_admin.table(orders_table).update({
                    "payment_method": "TEST_MODE",
                    "is_simulated": True,
                    "price_snapshot": snapshot,
                    "status_updated_at": now_iso,
                }).eq("id", payload.order_id).eq("student_id", student_id).execute()
            except Exception:
                # Fallback if optional extended columns are not yet present in DB schema
                pass
        except HTTPException:
            raise
        except Exception as exc:
            err_msg = str(exc).lower()
            if "payment_status_check" in err_msg:
                raise HTTPException(
                    status_code=500,
                    detail="Database constraint orders_payment_status_check rejects 'simulated'. Execute backend/migrations/003_orders_test_mode_constraints.sql in Supabase SQL Editor.",
                ) from exc
            if "orders_status_check" in err_msg:
                raise HTTPException(
                    status_code=500,
                    detail="Database constraint orders_status_check rejects the order status. Execute backend/migrations/003_orders_test_mode_constraints.sql in Supabase SQL Editor.",
                ) from exc
            raise HTTPException(status_code=500, detail="Unable to record Test Mode payment.") from exc

        collection_otp = safe_generate_collection_otp(payload.order_id, student_id)
        bill = ensure_order_bill(
            supabase_admin,
            orders_table,
            order_files_table,
            payload.order_id,
            collection_status_override="CONFIRMED",
        )
        _log_audit(
            student_id,
            "student",
            "payment_test_mode",
            payload.order_id,
            {"amount_paise": amount_paise, "is_simulated": True},
        )

        return {
            "success": True,
            "simulated": True,
            "payment_method": "TEST_MODE",
            "message": "SIMULATED / TEST PAYMENT: Payment simulated for testing only (no real money was transferred).",
            "collection_otp": collection_otp,
            "bill": bill,
            "order": {
                "id": payload.order_id,
                "order_code": order.get("order_code"),
                "status": "CONFIRMED",
                "payment_status": "simulated",
                "payment_method": "TEST_MODE",
                "is_simulated": True,
                "amount_paise": amount_paise,
                "bill_number": (bill or {}).get("bill_number"),
            },
        }

    @app.post("/orders/{order_id}/pay-at-shop")
    def skip_payment_pay_at_shop_disabled(
        order_id: str,
        user=Depends(get_authenticated_student),
    ):
        raise HTTPException(
            status_code=410,
            detail="Physical/cash payment has been removed. Please use Wallet Payment, QR Code Payment, or Razorpay Checkout.",
        )

    @app.get("/student/verify")
    def verify_student_session(student=Depends(get_authenticated_student)):
        return {
            "authorized": True,
            "role": (getattr(student, "app_metadata", None) or {}).get("role") or "student",
            "email": getattr(student, "email", None),
        }

    @app.get("/shopkeeper/verify")
    def verify_shopkeeper_session(shopkeeper=Depends(get_authenticated_shopkeeper)):
        return {
            "authorized": True,
            "role": "shopkeeper",
            "email": getattr(shopkeeper, "email", None),
        }

    def _enrich_and_sanitize_orders(rows: list[dict]) -> list[dict]:
        qr_by_order: dict[str, dict] = {}
        try:
            qr_res = supabase_admin.table(qr_table).select("*").order("created_at", desc=True).limit(300).execute()
            for qr in (getattr(qr_res, "data", None) or []):
                oid = str(qr.get("order_id") or "")
                if oid and oid not in qr_by_order:
                    qr_by_order[oid] = qr
        except Exception:
            pass

        now_dt = datetime.now(timezone.utc)
        sanitized = []
        for row in rows:
            item = dict(row)
            expires_at = item.get("otp_expires_at")
            otp_expired = False
            if expires_at:
                try:
                    otp_expired = now_dt > datetime.fromisoformat(str(expires_at).replace("Z", "+00:00"))
                except ValueError:
                    otp_expired = False

            item["otp_present"] = bool(item.get("otp_hash") and item.get("otp_salt"))
            item["otp_verified"] = bool(item.get("otp_verified_at"))
            item["otp_expired"] = otp_expired

            # Never expose OTP secrets to shopkeeper
            for secret_key in ("otp_hash", "otp_salt", "collection_otp"):
                item.pop(secret_key, None)

            item["status"] = normalize_order_status(item.get("status"))
            qr_info = qr_by_order.get(str(item.get("id") or ""))
            if qr_info:
                item["qr_info"] = {
                    "qr_code_id": qr_info.get("razorpay_qr_code_id"),
                    "qr_status": qr_info.get("status"),
                    "amount_paise": qr_info.get("amount_paise"),
                    "expires_at": qr_info.get("expires_at"),
                }
            sanitized.append(item)
        return sanitized

    @app.get("/shopkeeper/orders")
    def list_shopkeeper_orders(shopkeeper=Depends(get_authenticated_shopkeeper)):
        try:
            res = (
                supabase_admin
                .table(orders_table)
                .select(f"*, {order_files_table}(*)")
                .order("created_at", desc=True)
                .limit(200)
                .execute()
            )
            rows = getattr(res, "data", None) or []
        except Exception:
            res = supabase_admin.table(orders_table).select("*").order("created_at", desc=True).limit(200).execute()
            rows = getattr(res, "data", None) or []

        return {"orders": _enrich_and_sanitize_orders(rows)}

    @app.get("/shopkeeper/orders/search")
    def search_shopkeeper_orders(
        q: str = Query(default="", max_length=100),
        shopkeeper=Depends(get_authenticated_shopkeeper),
    ):
        term = q.strip().lower()
        try:
            res = (
                supabase_admin
                .table(orders_table)
                .select(f"*, {order_files_table}(*)")
                .order("created_at", desc=True)
                .limit(200)
                .execute()
            )
            rows = getattr(res, "data", None) or []
        except Exception:
            res = supabase_admin.table(orders_table).select("*").order("created_at", desc=True).limit(200).execute()
            rows = getattr(res, "data", None) or []

        enriched = _enrich_and_sanitize_orders(rows)
        if not term:
            return {"orders": enriched[:25]}

        matched = []
        for item in enriched:
            code = str(item.get("order_code") or item.get("order_number") or "").lower()
            oid = str(item.get("id") or "").lower()
            fname = str(item.get("original_filename") or "").lower()
            file_names = " ".join(
                str(f.get("original_filename") or "").lower()
                for f in (item.get("order_files") or [])
                if isinstance(f, dict)
            )
            if term in code or term in oid or term in fname or term in file_names:
                matched.append(item)

        return {"orders": matched[:50]}

    @app.put("/shopkeeper/orders/{order_id}/status")
    def update_order_status_shopkeeper(
        order_id: str,
        payload: ShopkeeperStatusUpdateRequest,
        shopkeeper=Depends(get_authenticated_shopkeeper),
    ):
        target_status = normalize_order_status(payload.status)
        if target_status not in SHARED_STATUSES:
            raise HTTPException(status_code=400, detail="Invalid order status.")

        res = supabase_admin.table(orders_table).select("*").eq("id", order_id).limit(1).execute()
        rows = getattr(res, "data", None) or []
        if not rows:
            raise HTTPException(status_code=404, detail="Order not found.")
        order = rows[0]
        current_status = normalize_order_status(order.get("status"))

        if order.get("payment_status") not in ("paid", "simulated") and current_status == "DRAFT":
            raise HTTPException(
                status_code=400,
                detail="Unpaid draft orders cannot be moved into printing or delivery.",
            )

        if target_status == "COLLECTED" and not order.get("otp_verified_at"):
            raise HTTPException(
                status_code=400,
                detail="OTP must be verified before marking the order as COLLECTED.",
            )

        if current_status == target_status:
            # Ensure notification exists idempotently without creating duplicates
            notif = create_order_notification_idempotent(supabase_admin, orders_table, order_id, target_status)
            return {
                "order_id": order_id,
                "status": target_status,
                "notification_created": False,
                "notification": notif,
            }

        now_iso = datetime.now(timezone.utc).isoformat()
        extended_extra: dict[str, Any] = {"status_updated_at": now_iso}
        if target_status == "PRINTED — OUT FOR DELIVERY":
            extended_extra["ready_for_delivery_at"] = now_iso

        try:
            update_res = update_order_status_resilient(
                order_id,
                target_status,
                extended_extra=extended_extra,
            )
            if not getattr(update_res, "data", None):
                raise HTTPException(status_code=500, detail="Order status update did not persist in database.")
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=500, detail="Unable to update order status in database.") from exc

        ensure_order_bill(
            supabase_admin,
            orders_table,
            order_files_table,
            order_id,
            collection_status_override=target_status,
        )
        notif = create_order_notification_idempotent(supabase_admin, orders_table, order_id, target_status)
        _log_audit(
            str(shopkeeper.id),
            "shopkeeper",
            "order_status_update",
            order_id,
            {"status": target_status, "status_updated_at": now_iso},
        )
        return {
            "order_id": order_id,
            "status": target_status,
            "status_updated_at": now_iso,
            "notification_created": bool(notif),
            "notification": notif,
        }

    @app.post("/shopkeeper/orders/{order_id}/confirm-collection")
    def confirm_collection_and_generate_bill(
        order_id: str,
        shopkeeper=Depends(get_authenticated_shopkeeper),
    ):
        res = supabase_admin.table(orders_table).select("*").eq("id", order_id).limit(1).execute()
        rows = getattr(res, "data", None) or []
        if not rows:
            raise HTTPException(status_code=404, detail="Order not found.")
        order = rows[0]

        if not order.get("otp_verified_at"):
            raise HTTPException(status_code=400, detail="Verify the student's 6-digit OTP first.")

        now_iso = datetime.now(timezone.utc).isoformat()
        update_order_status_resilient(
            order_id,
            "COLLECTED",
            extended_extra={"collected_at": order.get("collected_at") or now_iso, "status_updated_at": now_iso},
        )

        bill = ensure_order_bill(
            supabase_admin,
            orders_table,
            order_files_table,
            order_id,
            collection_status_override="COLLECTED",
        )
        create_order_notification_idempotent(supabase_admin, orders_table, order_id, "COLLECTED")
        _log_audit(
            str(shopkeeper.id),
            "shopkeeper",
            "confirm_collection",
            order_id,
            {"bill_number": (bill or {}).get("bill_number")},
        )
        return {"order_id": order_id, "status": "COLLECTED", "bill": bill}

    @app.get("/student/notifications")
    def get_student_notifications(student=Depends(get_authenticated_student)):
        student_id = str(student.id)
        try:
            res = (
                supabase_admin
                .table("notifications")
                .select("*")
                .eq("student_id", student_id)
                .order("created_at", desc=True)
                .limit(100)
                .execute()
            )
            return {"notifications": getattr(res, "data", None) or []}
        except Exception:
            # Graceful fallback if notifications table migration hasn't been executed yet:
            # Only derive notifications from actual PRINTING / PRINTED — OUT FOR DELIVERY / COLLECTED statuses.
            orders_res = (
                supabase_admin
                .table(orders_table)
                .select("id,order_code,status,created_at,status_updated_at")
                .eq("student_id", student_id)
                .order("created_at", desc=True)
                .limit(50)
                .execute()
            )
            derived = []
            for o in (getattr(orders_res, "data", None) or []):
                st = normalize_order_status(o.get("status"))
                if st in NOTIFICATION_TEMPLATES:
                    title, tpl = NOTIFICATION_TEMPLATES[st]
                    code = o.get("order_code") or o.get("id")
                    derived.append({
                        "id": f"derived-{o.get('id')}-{st}",
                        "student_id": student_id,
                        "order_id": o.get("id"),
                        "order_code": code,
                        "event_type": st,
                        "title": title,
                        "message": tpl.format(order_code=code),
                        "is_read": False,
                        "created_at": o.get("status_updated_at") or o.get("created_at"),
                    })
            return {"notifications": derived}

    @app.post("/student/notifications/{notification_id}/read")
    def mark_student_notification_read(
        notification_id: str,
        student=Depends(get_authenticated_student),
    ):
        student_id = str(student.id)
        try:
            lookup = (
                supabase_admin
                .table("notifications")
                .select("id,student_id")
                .eq("id", notification_id)
                .limit(1)
                .execute()
            )
            rows = getattr(lookup, "data", None) or []
            if not rows:
                raise HTTPException(status_code=404, detail="Notification not found.")
            if str(rows[0].get("student_id") or "") != student_id:
                raise HTTPException(status_code=403, detail="Unauthorized access.")
            supabase_admin.table("notifications").update({"is_read": True}).eq("id", notification_id).eq("student_id", student_id).execute()
        except HTTPException:
            raise
        except Exception as exc:
            if notification_id.startswith("derived-"):
                return {"success": True, "id": notification_id}
            raise HTTPException(status_code=500, detail="Unable to update notification.") from exc
        return {"success": True, "id": notification_id}

    @app.post("/shopkeeper/orders/{order_id}/mark-paid")
    def mark_order_paid_physically_disabled(
        order_id: str,
        shopkeeper=Depends(get_authenticated_shopkeeper),
    ):
        raise HTTPException(
            status_code=410,
            detail="Physical/cash payment has been removed. Historical payment records are preserved.",
        )

    @app.get("/orders/{order_id}/bill")
    def get_order_bill(order_id: str, user=Depends(get_authenticated_user)):
        app_role = (getattr(user, "app_metadata", None) or {}).get("role")
        res = supabase_admin.table("bills").select("*").eq("order_id", order_id).limit(1).execute()
        rows = getattr(res, "data", None) or []
        if not rows:
            # Safely generate bill idempotently if payment/OTP is already complete
            order_res = supabase_admin.table(orders_table).select("*").eq("id", order_id).limit(1).execute()
            order_rows = getattr(order_res, "data", None) or []
            if not order_rows:
                raise HTTPException(status_code=404, detail="Order not found.")
            order = order_rows[0]
            if app_role != "shopkeeper" and str(order.get("student_id")) != str(user.id):
                raise HTTPException(status_code=403, detail="You are not authorized to view this bill.")
            if order.get("payment_status") not in ("paid", "simulated") and normalize_order_status(order.get("status")) != "COLLECTED":
                raise HTTPException(status_code=404, detail="Bill is generated after payment and OTP verification.")
            bill = ensure_order_bill(supabase_admin, orders_table, order_files_table, order_id)
            if not bill:
                raise HTTPException(status_code=404, detail="Bill not found for this order.")
            return {"bill": bill}

        bill = rows[0]
        if app_role != "shopkeeper" and str(bill.get("student_id")) != str(user.id):
            raise HTTPException(status_code=403, detail="You are not authorized to view this bill.")
        return {"bill": bill}

    @app.get("/orders/{order_id}/final-pdf")
    def get_final_pdf_signed_url(
        order_id: str,
        file_id: str | None = Query(default=None),
        variant: str | None = Query(default=None),
        user=Depends(get_authenticated_user),
    ):
        app_role = (getattr(user, "app_metadata", None) or {}).get("role")
        res = supabase_admin.table(orders_table).select("*").eq("id", order_id).limit(1).execute()
        rows = getattr(res, "data", None) or []
        if not rows:
            raise HTTPException(status_code=404, detail="Order not found.")
        order = rows[0]
        if app_role != "shopkeeper" and str(order.get("student_id")) != str(user.id):
            raise HTTPException(status_code=403, detail="You are not authorized to access this PDF.")

        pdf_path = order.get("final_pdf_path") or order.get("pdf_path") or order.get("storage_path")
        original_filename = order.get("original_filename")

        if not pdf_path or file_id:
            files_q = supabase_admin.table(order_files_table).select("*").eq("order_id", order_id)
            if file_id:
                files_q = files_q.eq("id", file_id)
            files_res = files_q.execute()
            file_rows = getattr(files_res, "data", None) or []
            if file_rows:
                chosen = file_rows[0]
                if variant == "colour" and chosen.get("colour_storage_path"):
                    pdf_path = chosen.get("colour_storage_path")
                else:
                    pdf_path = chosen.get("converted_storage_path") or chosen.get("storage_path")
                original_filename = chosen.get("original_filename") or original_filename

        if not pdf_path:
            raise HTTPException(status_code=404, detail="Final converted PDF is not available.")

        try:
            signed = supabase_admin.storage.from_(storage_bucket).create_signed_url(pdf_path, 300)
            url = signed.get("signedURL") or signed.get("signedUrl") if isinstance(signed, dict) else None
            if not url:
                raise HTTPException(status_code=500, detail="Could not generate PDF access URL.")
            return {"signed_url": url, "expires_in": 300, "original_filename": original_filename}
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=500, detail="Unable to access final PDF.") from exc

    # ==================================================
    # STUDENT WALLET ADD MONEY (QR, RAZORPAY, TEST MODE)
    # ==================================================

    def _validate_topup_amount_and_key(amount_paise: Any, idempotency_key: str) -> tuple[int, str]:
        if isinstance(amount_paise, bool) or not isinstance(amount_paise, int):
            raise HTTPException(status_code=400, detail="Enter a valid top-up amount.")
        if amount_paise < 100 or amount_paise > 1000000:
            raise HTTPException(status_code=400, detail="Amount must be between ₹1.00 and ₹10,000.00.")
        clean_key = (idempotency_key or "").strip()
        if len(clean_key) < 4 or len(clean_key) > 120:
            raise HTTPException(status_code=400, detail="A valid transaction idempotency key is required.")
        return amount_paise, clean_key

    def _ensure_student_wallet_row(student_id: str) -> dict[str, Any]:
        try:
            rpc_res = supabase_admin.rpc("wallet_get_or_create", {"p_student_id": student_id}).execute()
            data = getattr(rpc_res, "data", None)
            if isinstance(data, dict) and data.get("id"):
                return data
            if isinstance(data, list) and data and isinstance(data[0], dict):
                return data[0]
        except Exception:
            pass
        w_res = supabase_admin.table("student_wallets").select("*").eq("student_id", student_id).limit(1).execute()
        rows = getattr(w_res, "data", None) or []
        if rows:
            return rows[0]
        ins = supabase_admin.table("student_wallets").insert({"student_id": student_id, "balance_paise": 0}).execute()
        ins_rows = getattr(ins, "data", None) or []
        if ins_rows:
            return ins_rows[0]
        raise HTTPException(status_code=500, detail="Unable to access student wallet.")

    def _credit_student_wallet_idempotent(
        student_id: str,
        amount_paise: int,
        source: str,
        scoped_idem_key: str,
        description: str,
    ) -> dict[str, Any]:
        wallet = _ensure_student_wallet_row(student_id)
        wallet_id = str(wallet.get("id") or "")

        # 1. Pre-check wallet_transactions for idempotency
        try:
            existing_tx = (
                supabase_admin
                .table("wallet_transactions")
                .select("id,amount_paise,balance_after_paise,source,created_at,description,idempotency_key")
                .eq("wallet_id", wallet_id)
                .eq("idempotency_key", scoped_idem_key)
                .limit(1)
                .execute()
            )
            existing_rows = getattr(existing_tx, "data", None) or []
            if existing_rows:
                refreshed = _ensure_student_wallet_row(student_id)
                return {
                    "wallet": refreshed,
                    "transaction": existing_rows[0],
                    "already_credited": True,
                }
        except Exception:
            pass

        # 2. Prefer atomic wallet_credit_topup RPC (from 002_wallet_topups.sql)
        try:
            rpc_res = supabase_admin.rpc(
                "wallet_credit_topup",
                {
                    "p_student_id": student_id,
                    "p_amount_paise": amount_paise,
                    "p_source": source,
                    "p_idempotency_key": scoped_idem_key,
                    "p_description": description,
                },
            ).execute()
            rpc_data = getattr(rpc_res, "data", None)
            if isinstance(rpc_data, dict):
                refreshed = _ensure_student_wallet_row(student_id)
                return {
                    "wallet": refreshed,
                    "transaction_id": rpc_data.get("transaction_id"),
                    "already_credited": bool(rpc_data.get("already_credited", False)),
                }
        except Exception as exc:
            err_lower = str(exc).lower()
            if "could not find" not in err_lower and "does not exist" not in err_lower and "schema cache" not in err_lower:
                # Re-check whether concurrent duplicate succeeded
                try:
                    dup_check = (
                        supabase_admin.table("wallet_transactions")
                        .select("id,amount_paise,balance_after_paise")
                        .eq("wallet_id", wallet_id)
                        .eq("idempotency_key", scoped_idem_key)
                        .limit(1)
                        .execute()
                    )
                    if getattr(dup_check, "data", None):
                        return {"wallet": _ensure_student_wallet_row(student_id), "already_credited": True}
                except Exception:
                    pass
                raise HTTPException(status_code=500, detail="Unable to credit student wallet.") from exc

        # 3. Pre-migration fallback for TEST_MODE using existing wallet_credit_simulated RPC
        if source == "TEST_MODE":
            try:
                sim_res = supabase_admin.rpc(
                    "wallet_credit_simulated",
                    {
                        "p_student_id": student_id,
                        "p_amount_paise": amount_paise,
                        "p_idempotency_key": scoped_idem_key,
                        "p_description": description,
                    },
                ).execute()
                refreshed = _ensure_student_wallet_row(student_id)
                return {
                    "wallet": refreshed,
                    "result": getattr(sim_res, "data", None),
                    "already_credited": False,
                }
            except Exception as sim_exc:
                if "duplicate" in str(sim_exc).lower() or "already" in str(sim_exc).lower() or "unique" in str(sim_exc).lower():
                    return {"wallet": _ensure_student_wallet_row(student_id), "already_credited": True}
                raise HTTPException(status_code=500, detail="Unable to record Test Mode wallet credit.") from sim_exc

        # 4. Pre-migration optimistic fallback for verified Razorpay/QR credits
        current_balance = int(wallet.get("balance_paise") or 0)
        new_balance = current_balance + amount_paise
        now_iso = datetime.now(timezone.utc).isoformat()
        try:
            upd = (
                supabase_admin
                .table("student_wallets")
                .update({"balance_paise": new_balance, "updated_at": now_iso})
                .eq("id", wallet_id)
                .eq("balance_paise", current_balance)
                .execute()
            )
            if not getattr(upd, "data", None):
                raise HTTPException(status_code=409, detail="Wallet balance updated concurrently. Please retry.")
            tx_ins = supabase_admin.table("wallet_transactions").insert({
                "wallet_id": wallet_id,
                "transaction_type": "credit",
                "source": source,
                "amount_paise": amount_paise,
                "balance_after_paise": new_balance,
                "transaction_status": "completed",
                "idempotency_key": scoped_idem_key,
                "description": description,
            }).execute()
            tx_rows = getattr(tx_ins, "data", None) or []
            refreshed = _ensure_student_wallet_row(student_id)
            return {
                "wallet": refreshed,
                "transaction": tx_rows[0] if tx_rows else None,
                "already_credited": False,
            }
        except HTTPException:
            raise
        except Exception as exc:
            if "duplicate" in str(exc).lower() or "unique" in str(exc).lower():
                return {"wallet": _ensure_student_wallet_row(student_id), "already_credited": True}
            raise HTTPException(status_code=500, detail="Unable to record verified wallet credit.") from exc

    def _record_topup_session_safe(payload: dict[str, Any]) -> None:
        try:
            supabase_admin.table("wallet_topup_sessions").insert(payload).execute()
        except Exception:
            pass

    def _update_topup_session_safe(filter_col: str, filter_val: str, patch: dict[str, Any]) -> None:
        try:
            supabase_admin.table("wallet_topup_sessions").update({
                **patch,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }).eq(filter_col, filter_val).execute()
        except Exception:
            pass

    @app.post("/wallet/topup/test-mode")
    def wallet_topup_test_mode(
        payload: WalletTopupCreateRequest,
        user=Depends(get_authenticated_student),
    ):
        if not _is_payment_test_mode_enabled():
            raise HTTPException(
                status_code=403,
                detail="Payment Test Mode is disabled in this environment.",
            )

        amount_paise, clean_key = _validate_topup_amount_and_key(payload.amount_paise, payload.idempotency_key)
        student_id = str(user.id)
        scoped_idem = f"wt_test_{student_id}_{clean_key}"
        now_iso = datetime.now(timezone.utc).isoformat()

        credit_res = _credit_student_wallet_idempotent(
            student_id=student_id,
            amount_paise=amount_paise,
            source="TEST_MODE",
            scoped_idem_key=scoped_idem,
            description="TEST_MODE: Test Credit — Not Real Money (Simulated)",
        )
        _record_topup_session_safe({
            "student_id": student_id,
            "wallet_id": credit_res["wallet"].get("id"),
            "amount_paise": amount_paise,
            "payment_method": "TEST_MODE",
            "is_simulated": True,
            "status": "credited",
            "idempotency_key": scoped_idem,
            "transaction_ref": scoped_idem,
            "credited_at": now_iso,
        })
        _log_audit(
            student_id,
            "student",
            "wallet_topup_test_mode",
            credit_res["wallet"].get("id"),
            {"amount_paise": amount_paise, "is_simulated": True, "already_credited": credit_res.get("already_credited", False)},
        )
        return {
            "success": True,
            "credited": True,
            "already_credited": bool(credit_res.get("already_credited", False)),
            "simulated": True,
            "payment_method": "TEST_MODE",
            "label": "Test Credit — Not Real Money",
            "message": "TEST MODE — SIMULATED PAYMENT: Test credit added to wallet (not real money).",
            "transaction_ref": scoped_idem,
            "wallet": credit_res["wallet"],
        }

    @app.post("/wallet/topup/create-order")
    def wallet_topup_create_razorpay_order(
        payload: WalletTopupCreateRequest,
        user=Depends(get_authenticated_student),
    ):
        if not razorpay_client or not razorpay_key_id:
            raise HTTPException(status_code=503, detail="Razorpay is not configured on the server.")
        amount_paise, clean_key = _validate_topup_amount_and_key(payload.amount_paise, payload.idempotency_key)
        student_id = str(user.id)
        wallet = _ensure_student_wallet_row(student_id)
        scoped_idem = f"wt_rzp_{student_id}_{clean_key}"

        try:
            rzp_order = razorpay_client.order.create({
                "amount": amount_paise,
                "currency": "INR",
                "receipt": f"wlt_{uuid.uuid4().hex[:12]}",
                "notes": {
                    "purpose": "wallet_topup",
                    "student_id": student_id,
                    "amount_paise": str(amount_paise),
                    "idempotency_key": scoped_idem,
                },
            })
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Unable to initiate Razorpay Checkout top-up.") from exc

        rzp_order_id = rzp_order.get("id")
        if not rzp_order_id:
            raise HTTPException(status_code=502, detail="Razorpay returned an invalid order.")

        _record_topup_session_safe({
            "student_id": student_id,
            "wallet_id": wallet.get("id"),
            "amount_paise": amount_paise,
            "payment_method": "razorpay_checkout",
            "is_simulated": False,
            "status": "pending",
            "razorpay_order_id": rzp_order_id,
            "idempotency_key": scoped_idem,
        })
        return {
            "success": True,
            "key_id": razorpay_key_id,
            "razorpay_order_id": rzp_order_id,
            "amount": amount_paise,
            "currency": "INR",
            "idempotency_key": scoped_idem,
        }

    @app.post("/wallet/topup/verify")
    def wallet_topup_verify_razorpay(
        payload: WalletTopupVerifyCheckoutRequest,
        user=Depends(get_authenticated_student),
    ):
        if not razorpay_client:
            raise HTTPException(status_code=503, detail="Razorpay is not configured on the server.")
        student_id = str(user.id)

        try:
            razorpay_client.utility.verify_payment_signature({
                "razorpay_order_id": payload.razorpay_order_id,
                "razorpay_payment_id": payload.razorpay_payment_id,
                "razorpay_signature": payload.razorpay_signature,
            })
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Payment signature verification failed.") from exc

        try:
            payment = razorpay_client.payment.fetch(payload.razorpay_payment_id)
            rzp_order = razorpay_client.order.fetch(payload.razorpay_order_id)
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Unable to verify payment details with Razorpay.") from exc

        notes = rzp_order.get("notes") if isinstance(rzp_order.get("notes"), dict) else {}
        if notes.get("purpose") != "wallet_topup" or str(notes.get("student_id") or "") != student_id:
            raise HTTPException(status_code=403, detail="This payment session does not belong to your wallet.")

        if payment.get("order_id") != payload.razorpay_order_id:
            raise HTTPException(status_code=400, detail="Payment order mismatch.")
        if payment.get("currency") != "INR" or str(payment.get("status") or "").lower() != "captured":
            raise HTTPException(status_code=400, detail="Payment has not been captured by Razorpay.")

        expected_amount = int(rzp_order.get("amount") or 0)
        paid_amount = int(payment.get("amount") or 0)
        if expected_amount < 100 or paid_amount != expected_amount:
            raise HTTPException(status_code=400, detail="Captured payment amount does not match the top-up order.")

        idem_key = f"rzp_wlt_pay_{payload.razorpay_payment_id}"
        credit_res = _credit_student_wallet_idempotent(
            student_id=student_id,
            amount_paise=expected_amount,
            source="razorpay_checkout",
            scoped_idem_key=idem_key,
            description=f"Razorpay Online Credit ({payload.razorpay_payment_id})",
        )
        _update_topup_session_safe(
            "razorpay_order_id",
            payload.razorpay_order_id,
            {
                "status": "credited",
                "razorpay_payment_id": payload.razorpay_payment_id,
                "transaction_ref": payload.razorpay_payment_id,
                "credited_at": datetime.now(timezone.utc).isoformat(),
            },
        )
        _log_audit(
            student_id,
            "student",
            "wallet_topup_razorpay",
            credit_res["wallet"].get("id"),
            {"amount_paise": expected_amount, "razorpay_payment_id": payload.razorpay_payment_id, "is_simulated": False},
        )
        return {
            "success": True,
            "credited": True,
            "already_credited": bool(credit_res.get("already_credited", False)),
            "simulated": False,
            "payment_method": "razorpay_checkout",
            "message": "Wallet credited successfully via Razorpay.",
            "transaction_ref": payload.razorpay_payment_id,
            "wallet": credit_res["wallet"],
        }

    @app.post("/wallet/topup/create-qr")
    def wallet_topup_create_qr(
        payload: WalletTopupCreateRequest,
        user=Depends(get_authenticated_student),
    ):
        if not razorpay_client:
            raise HTTPException(status_code=503, detail="Razorpay is not configured on the server.")
        amount_paise, clean_key = _validate_topup_amount_and_key(payload.amount_paise, payload.idempotency_key)
        student_id = str(user.id)
        wallet = _ensure_student_wallet_row(student_id)
        scoped_idem = f"wt_qr_{student_id}_{clean_key}"
        close_by = int(datetime.now(timezone.utc).timestamp()) + (30 * 60)
        expires_at = datetime.fromtimestamp(close_by, timezone.utc).isoformat()

        try:
            qr = razorpay_client.qrcode.create({
                "type": "upi_qr",
                "name": "ZENVOVA Student Wallet",
                "usage": "single_use",
                "fixed_amount": True,
                "payment_amount": amount_paise,
                "description": "ZENVOVA Wallet Add Money",
                "close_by": close_by,
                "notes": {
                    "purpose": "wallet_topup",
                    "student_id": student_id,
                    "amount_paise": str(amount_paise),
                    "idempotency_key": scoped_idem,
                },
            })
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Unable to create Dynamic QR for wallet top-up.") from exc

        qr_id = qr.get("id")
        image_url = qr.get("image_url")
        if not qr_id or not image_url:
            raise HTTPException(status_code=502, detail="Payment provider returned incomplete QR data.")

        _record_topup_session_safe({
            "student_id": student_id,
            "wallet_id": wallet.get("id"),
            "amount_paise": amount_paise,
            "payment_method": "razorpay_qr",
            "is_simulated": False,
            "status": "pending",
            "razorpay_qr_code_id": qr_id,
            "image_url": image_url,
            "expires_at": expires_at,
            "idempotency_key": scoped_idem,
        })
        return {
            "success": True,
            "qr_code_id": qr_id,
            "image_url": image_url,
            "amount": amount_paise,
            "currency": "INR",
            "status": "active",
            "expires_at": expires_at,
        }

    @app.post("/wallet/topup/check-qr")
    def wallet_topup_check_qr(
        payload: WalletTopupQrActionRequest,
        user=Depends(get_authenticated_student),
    ):
        if not razorpay_client:
            raise HTTPException(status_code=503, detail="Razorpay is not configured on the server.")
        student_id = str(user.id)
        qr_id = (payload.qr_code_id or "").strip()
        if not qr_id:
            raise HTTPException(status_code=400, detail="QR code ID is required.")

        try:
            qr = razorpay_client.qrcode.fetch(qr_id)
            qr_status = str(qr.get("status") or "active").lower()
            notes = qr.get("notes") if isinstance(qr.get("notes"), dict) else {}
            if notes.get("purpose") != "wallet_topup" or str(notes.get("student_id") or "") != student_id:
                raise HTTPException(status_code=403, detail="Unauthorized QR top-up check.")

            expected_amount = int(qr.get("payment_amount") or notes.get("amount_paise") or 0)
            received_amount = int(qr.get("payments_amount_received") or 0)
            payment_collection = razorpay_client.qrcode.fetch_all_payments(qr_id)
            payments = payment_collection.get("items", []) if isinstance(payment_collection, dict) else []
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Unable to check QR payment with Razorpay.") from exc

        if expected_amount < 100:
            raise HTTPException(status_code=400, detail="Saved QR amount is invalid.")

        verified_payment = None
        for listed in (payments or []):
            pid = listed.get("id") if isinstance(listed, dict) else None
            if not pid:
                continue
            try:
                p_obj = razorpay_client.payment.fetch(pid)
            except Exception:
                continue
            if (
                str(p_obj.get("status") or "").lower() == "captured"
                and p_obj.get("currency") == "INR"
                and int(p_obj.get("amount", -1)) == expected_amount
                and p_obj.get("qr_code_id") == qr_id
            ):
                verified_payment = p_obj
                break

        if verified_payment:
            if received_amount != expected_amount:
                raise HTTPException(status_code=409, detail="QR payment amount is still reconciling. Please retry.")
            payment_id = verified_payment["id"]
            idem_key = f"rzp_wlt_qr_{payment_id}"
            credit_res = _credit_student_wallet_idempotent(
                student_id=student_id,
                amount_paise=expected_amount,
                source="razorpay_qr",
                scoped_idem_key=idem_key,
                description=f"Dynamic QR Wallet Credit ({payment_id})",
            )
            _update_topup_session_safe(
                "razorpay_qr_code_id",
                qr_id,
                {
                    "status": "credited",
                    "razorpay_payment_id": payment_id,
                    "transaction_ref": payment_id,
                    "credited_at": datetime.now(timezone.utc).isoformat(),
                },
            )
            _log_audit(
                student_id,
                "student",
                "wallet_topup_qr",
                credit_res["wallet"].get("id"),
                {"amount_paise": expected_amount, "razorpay_payment_id": payment_id, "qr_code_id": qr_id, "is_simulated": False},
            )
            return {
                "success": True,
                "paid": True,
                "credited": True,
                "already_credited": bool(credit_res.get("already_credited", False)),
                "simulated": False,
                "payment_method": "razorpay_qr",
                "message": "Dynamic QR payment verified and wallet credited.",
                "transaction_ref": payment_id,
                "wallet": credit_res["wallet"],
            }

        if qr_status in ("expired", "closed"):
            _update_topup_session_safe("razorpay_qr_code_id", qr_id, {"status": qr_status})
            return {
                "success": True,
                "paid": False,
                "credited": False,
                "status": qr_status,
                "message": "QR code expired or closed without verified payment.",
            }

        return {
            "success": True,
            "paid": False,
            "credited": False,
            "status": "active",
            "message": "Waiting for verified UPI QR payment confirmation.",
        }

    @app.post("/wallet/topup/close-qr")
    def wallet_topup_close_qr(
        payload: WalletTopupQrActionRequest,
        user=Depends(get_authenticated_student),
    ):
        if not razorpay_client:
            raise HTTPException(status_code=503, detail="Razorpay is not configured on the server.")
        student_id = str(user.id)
        qr_id = (payload.qr_code_id or "").strip()
        if not qr_id:
            raise HTTPException(status_code=400, detail="QR code ID is required.")
        try:
            qr = razorpay_client.qrcode.fetch(qr_id)
            notes = qr.get("notes") if isinstance(qr.get("notes"), dict) else {}
            if notes.get("purpose") != "wallet_topup" or str(notes.get("student_id") or "") != student_id:
                raise HTTPException(status_code=403, detail="Unauthorized QR close action.")
            if int(qr.get("payments_amount_received") or 0) > 0:
                raise HTTPException(status_code=409, detail="Payment already received on this QR. Checking verification instead.")
            close_razorpay_qr(qr_id)
            _update_topup_session_safe("razorpay_qr_code_id", qr_id, {"status": "closed"})
            return {"success": True, "status": "closed"}
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Unable to close wallet top-up QR.") from exc

    def _parse_dt_utc(raw_value: Any) -> datetime | None:
        if not raw_value:
            return None
        try:
            text = str(raw_value).strip()
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            dt = datetime.fromisoformat(text)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except Exception:
            return None

    def _is_simulated_order_row(row: dict[str, Any]) -> bool:
        return (
            bool(row.get("is_simulated"))
            or str(row.get("payment_status") or "").strip().lower() == "simulated"
            or str(row.get("payment_method") or "").strip().upper() == "TEST_MODE"
        )

    def _is_verified_real_paid(row: dict[str, Any]) -> bool:
        if _is_simulated_order_row(row):
            return False
        p_status = str(row.get("payment_status") or "").strip().lower()
        return p_status in ("paid", "captured", "succeeded")

    @app.get("/shopkeeper/analytics")
    def get_shopkeeper_analytics(
        start_date: str | None = Query(default=None, max_length=10),
        end_date: str | None = Query(default=None, max_length=10),
        shopkeeper=Depends(get_authenticated_shopkeeper),
    ):
        ist_tz = timezone(timedelta(hours=5, minutes=30))
        now_ist = datetime.now(ist_tz)
        today_str = now_ist.strftime("%Y-%m-%d")
        week_cutoff = now_ist - timedelta(days=6)
        month_start = now_ist.replace(day=1, hour=0, minute=0, second=0, microsecond=0)

        try:
            res = (
                supabase_admin
                .table(orders_table)
                .select(f"*, {order_files_table}(*)")
                .order("created_at", desc=True)
                .limit(1000)
                .execute()
            )
            rows = getattr(res, "data", None) or []
        except Exception:
            res = supabase_admin.table(orders_table).select("*").order("created_at", desc=True).limit(1000).execute()
            rows = getattr(res, "data", None) or []

        files_by_order: dict[str, list[dict[str, Any]]] = {}
        try:
            f_res = supabase_admin.table(order_files_table).select("*").limit(2000).execute()
            for f_row in (getattr(f_res, "data", None) or []):
                oid = str(f_row.get("order_id") or "")
                if oid:
                    files_by_order.setdefault(oid, []).append(f_row)
        except Exception:
            pass

        start_dt_filter: datetime | None = None
        end_dt_filter: datetime | None = None
        if start_date:
            try:
                start_dt_filter = datetime.strptime(start_date.strip(), "%Y-%m-%d").replace(tzinfo=ist_tz)
            except ValueError:
                raise HTTPException(status_code=400, detail="Invalid start_date format. Use YYYY-MM-DD.")
        if end_date:
            try:
                end_dt_filter = datetime.strptime(end_date.strip(), "%Y-%m-%d").replace(
                    hour=23, minute=59, second=59, microsecond=999999, tzinfo=ist_tz
                )
            except ValueError:
                raise HTTPException(status_code=400, detail="Invalid end_date format. Use YYYY-MM-DD.")

        real_today_paise = 0
        real_week_paise = 0
        real_month_paise = 0
        total_pages_today = 0

        filtered_rows: list[dict[str, Any]] = []
        for raw_row in rows:
            row = dict(raw_row)
            oid = str(row.get("id") or "")
            if not row.get(order_files_table) and oid in files_by_order:
                row[order_files_table] = files_by_order[oid]
            created_utc = _parse_dt_utc(row.get("created_at"))
            created_ist = created_utc.astimezone(ist_tz) if created_utc else None
            amt = int(row.get("amount_paise") or 0)
            norm_status = normalize_order_status(row.get("status"))

            if created_ist and _is_verified_real_paid(row):
                if created_ist.strftime("%Y-%m-%d") == today_str:
                    real_today_paise += amt
                if created_ist >= week_cutoff.replace(hour=0, minute=0, second=0, microsecond=0):
                    real_week_paise += amt
                if created_ist >= month_start:
                    real_month_paise += amt

            if created_ist and created_ist.strftime("%Y-%m-%d") == today_str and norm_status != "DRAFT":
                for f_item in (row.get(order_files_table) or []):
                    total_pages_today += int(f_item.get("page_count") or 0) * int(f_item.get("copies") or 1)

            if start_dt_filter or end_dt_filter:
                if not created_ist:
                    continue
                if start_dt_filter and created_ist < start_dt_filter:
                    continue
                if end_dt_filter and created_ist > end_dt_filter:
                    continue

            row["_norm_status"] = norm_status
            row["_created_ist"] = created_ist
            filtered_rows.append(row)

        status_counts = {
            "DRAFT": 0,
            "CONFIRMED": 0,
            "PRINTING": 0,
            "PRINTED — OUT FOR DELIVERY": 0,
            "COLLECTED": 0,
        }
        paper_pages = {"A4": 0, "A3": 0}
        mode_pages = {"bw": 0, "color": 0, "mixed": 0}
        sides_docs = {"single": 0, "double": 0}
        method_breakdown: dict[str, dict[str, Any]] = {}
        daily_map: dict[str, dict[str, Any]] = {}
        hour_buckets: dict[int, dict[str, Any]] = {
            h: {"hour": h, "label": f"{h:02d}:00", "orders": 0, "pages": 0}
            for h in range(24)
        }

        real_total_paise = 0
        real_paid_count = 0
        simulated_total_paise = 0
        simulated_count = 0
        total_pages_period = 0
        recent_verified: list[dict[str, Any]] = []
        recent_simulated: list[dict[str, Any]] = []

        for row in filtered_rows:
            norm_status = row["_norm_status"]
            created_ist = row["_created_ist"]
            status_counts[norm_status] = status_counts.get(norm_status, 0) + 1
            amt = int(row.get("amount_paise") or 0)
            simulated = _is_simulated_order_row(row)
            real_paid = _is_verified_real_paid(row)

            order_pages = 0
            for f_item in (row.get(order_files_table) or []):
                p_cnt = int(f_item.get("page_count") or 0) * int(f_item.get("copies") or 1)
                if norm_status != "DRAFT":
                    order_pages += p_cnt
                    p_size = str(f_item.get("paper_size") or "A4").upper()
                    if p_size in paper_pages:
                        paper_pages[p_size] += p_cnt
                    else:
                        paper_pages[p_size] = paper_pages.get(p_size, 0) + p_cnt
                    c_mode = str(f_item.get("colour_mode") or "bw").lower()
                    if c_mode == "colour":
                        c_mode = "color"
                    mode_pages[c_mode] = mode_pages.get(c_mode, 0) + p_cnt
                    p_side = str(f_item.get("print_sides") or "single").lower()
                    sides_docs[p_side] = sides_docs.get(p_side, 0) + 1

            if norm_status != "DRAFT":
                total_pages_period += order_pages

            if real_paid:
                real_total_paise += amt
                real_paid_count += 1
                method_key = str(row.get("payment_method") or "razorpay").upper()
                entry = method_breakdown.setdefault(
                    method_key,
                    {"method": method_key, "count": 0, "amount_paise": 0, "is_simulated": False},
                )
                entry["count"] += 1
                entry["amount_paise"] += amt
                if len(recent_verified) < 15:
                    recent_verified.append({
                        "id": row.get("id"),
                        "order_code": row.get("order_code") or row.get("order_number"),
                        "amount_paise": amt,
                        "payment_method": method_key,
                        "payment_status": row.get("payment_status"),
                        "status": norm_status,
                        "is_simulated": False,
                        "created_at": row.get("created_at"),
                    })
            elif simulated and norm_status != "DRAFT":
                simulated_total_paise += amt
                simulated_count += 1
                entry = method_breakdown.setdefault(
                    "TEST_MODE",
                    {"method": "TEST_MODE", "count": 0, "amount_paise": 0, "is_simulated": True},
                )
                entry["count"] += 1
                entry["amount_paise"] += amt
                if len(recent_simulated) < 10:
                    recent_simulated.append({
                        "id": row.get("id"),
                        "order_code": row.get("order_code") or row.get("order_number"),
                        "amount_paise": amt,
                        "payment_method": "TEST_MODE",
                        "payment_status": row.get("payment_status") or "simulated",
                        "status": norm_status,
                        "is_simulated": True,
                        "created_at": row.get("created_at"),
                    })

            if created_ist and norm_status != "DRAFT":
                day_key = created_ist.strftime("%Y-%m-%d")
                day_entry = daily_map.setdefault(
                    day_key,
                    {
                        "date": day_key,
                        "label": created_ist.strftime("%d %b"),
                        "orders": 0,
                        "pages": 0,
                        "real_revenue_paise": 0,
                        "simulated_paise": 0,
                    },
                )
                day_entry["orders"] += 1
                day_entry["pages"] += order_pages
                if real_paid:
                    day_entry["real_revenue_paise"] += amt
                elif simulated:
                    day_entry["simulated_paise"] += amt

                hr = created_ist.hour
                hour_buckets[hr]["orders"] += 1
                hour_buckets[hr]["pages"] += order_pages

        daily_trends = [daily_map[k] for k in sorted(daily_map.keys())[-14:]]
        active_hours = [b for b in hour_buckets.values() if b["orders"] > 0]
        busiest_bucket = max(active_hours, key=lambda b: (b["orders"], b["pages"]), default=None)
        avg_real_order_paise = int(round(real_total_paise / real_paid_count)) if real_paid_count > 0 else 0

        return {
            "timezone": "Asia/Kolkata",
            "date_filter": {"start_date": start_date, "end_date": end_date},
            "summary": {
                "total_orders": len(filtered_rows),
                "non_draft_orders": sum(v for k, v in status_counts.items() if k != "DRAFT"),
                "confirmed_count": status_counts["CONFIRMED"],
                "printing_count": status_counts["PRINTING"],
                "printed_out_count": status_counts["PRINTED — OUT FOR DELIVERY"],
                "collected_count": status_counts["COLLECTED"],
                "draft_count": status_counts["DRAFT"],
                "total_pages_today": total_pages_today,
                "total_pages_period": total_pages_period,
                "real_revenue_today_paise": real_today_paise,
                "real_revenue_week_paise": real_week_paise,
                "real_revenue_month_paise": real_month_paise,
                "real_revenue_period_paise": real_total_paise,
                "real_paid_orders_count": real_paid_count,
                "average_real_order_paise": avg_real_order_paise,
                "simulated_volume_period_paise": simulated_total_paise,
                "simulated_orders_count": simulated_count,
            },
            "paper_breakdown": paper_pages,
            "mode_breakdown": mode_pages,
            "sides_breakdown": sides_docs,
            "payment_method_breakdown": list(method_breakdown.values()),
            "daily_trends": daily_trends,
            "peak_hours": active_hours,
            "busiest_hour": busiest_bucket["label"] if busiest_bucket else None,
            "recent_verified_transactions": recent_verified,
            "recent_simulated_transactions": recent_simulated,
        }

    @app.get("/student/queue-summary")
    def get_student_queue_summary(user=Depends(get_authenticated_student)):
        student_id = str(user.id)
        shop_open = is_shop_open_safe(supabase_admin)
        try:
            res = (
                supabase_admin
                .table(orders_table)
                .select("id, student_id, order_code, status, created_at")
                .order("created_at", desc=False)
                .limit(300)
                .execute()
            )
            rows = getattr(res, "data", None) or []
        except Exception:
            rows = []

        active_queue: list[dict[str, Any]] = []
        printing_count = 0
        confirmed_count = 0
        my_active: list[dict[str, Any]] = []

        for row in rows:
            norm = normalize_order_status(row.get("status"))
            if norm in ("CONFIRMED", "PRINTING"):
                active_queue.append((row, norm))
                if norm == "PRINTING":
                    printing_count += 1
                else:
                    confirmed_count += 1

        total_active = len(active_queue)
        estimated_wait_minutes = 0 if total_active == 0 else max(5, confirmed_count * 4 + printing_count * 2)

        for idx, (row, norm) in enumerate(active_queue, start=1):
            if str(row.get("student_id") or "") == student_id:
                my_active.append({
                    "order_id": row.get("id"),
                    "order_code": row.get("order_code"),
                    "status": norm,
                    "queue_position": idx,
                    "estimated_minutes": max(3, idx * 4 if norm == "CONFIRMED" else idx * 2),
                })

        for row in rows:
            norm = normalize_order_status(row.get("status"))
            if norm == "PRINTED — OUT FOR DELIVERY" and str(row.get("student_id") or "") == student_id:
                my_active.append({
                    "order_id": row.get("id"),
                    "order_code": row.get("order_code"),
                    "status": norm,
                    "queue_position": 0,
                    "estimated_minutes": 0,
                })

        return {
            "shop_is_open": shop_open,
            "active_queue_count": total_active,
            "confirmed_count": confirmed_count,
            "printing_count": printing_count,
            "rush_hour": total_active >= 5,
            "estimated_wait_minutes": estimated_wait_minutes,
            "my_active_orders": my_active,
        }
