"""Provider response checks shared by print orders and wallet top-ups."""
from fastapi import HTTPException


def qr_state(qr):
    if qr.get("close_reason") == "on_demand":
        return "closed"
    if qr.get("close_reason") == "expired":
        return "expired"
    return str(qr.get("status") or "active").lower()


def captured_qr_payment(client, qr_id, payments, expected, received):
    # The IDs must come from Razorpay's /qr_codes/{id}/payments endpoint.
    # The payment resource may omit qr_code_id, but must never contradict it.
    for entry in payments:
        pid = entry.get("id") if isinstance(entry, dict) else None
        if not pid:
            continue
        try:
            payment = client.payment.fetch(pid)
        except Exception as exc:
            raise HTTPException(502, "Unable to retrieve QR payment. Retry verification.") from exc
        if (
            payment.get("id") == pid
            and payment.get("qr_code_id", qr_id) == qr_id
            and payment.get("status") == "captured"
            and payment.get("currency") == "INR"
            and payment.get("amount") == expected
            and received == expected
        ):
            return payment
    if received:
        raise HTTPException(409, "QR funds reported. Wait for verification before retrying payment.")
    return None


def check_checkout_order(order, amount):
    if not isinstance(order, dict) or not order.get("id") or order.get("amount") != amount or order.get("currency") != "INR":
        raise HTTPException(502, "Invalid Checkout order returned by Razorpay.")
    if order.get("status") == "paid":
        raise HTTPException(409, "Payment already received. Verify the existing Checkout payment.")
    return order["id"]


def qr_creation_error(exc):
    message = str(exc).lower()
    if any(term in message for term in ("not enabled", "permission", "access denied", "not activated")):
        return HTTPException(502, "Razorpay denied QR access. Check UPI QR activation for this account and mode.")
    if "authentication" in message or "unauthorized" in message:
        return HTTPException(502, "Razorpay authentication failed. Check the server key pair and mode.")
    return HTTPException(502, "Unable to create Razorpay Dynamic QR. Please retry.")
