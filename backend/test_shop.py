"""Offline regression tests. No network, live credentials or durable records."""
import hashlib
import hmac
import io
import os
import secrets
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from pypdf import PdfReader, PdfWriter
from PIL import Image

from payment_checks import captured_qr_payment, qr_creation_error
import xenova_routes as routes


class ShopTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = secrets.token_hex(32)
        cls.settings = patch.dict(os.environ, {
            "SUPABASE_URL": "https://offline.invalid",
            "SUPABASE_PUBLISHABLE_KEY": secrets.token_hex(),
            "SUPABASE_SERVICE_ROLE_KEY": secrets.token_hex(),
            "RAZORPAY_KEY_ID": "rzp_test_" + secrets.token_hex(8),
            "RAZORPAY_KEY_SECRET": cls.key,
            "WALLET_TEST_MODE": "true",
            "PAYMENT_TEST_MODE": "false",
        })
        cls.settings.start()
        cls.addClassCleanup(cls.settings.stop)
        with patch("dotenv.load_dotenv"), patch("supabase.create_client"):
            import main
        cls.main = main
        cls.api = TestClient(main.app)
        cls.headers = {"Authorization": "Bearer offline"}
        cls.db = main.supabase_admin
        cls.provider = main.razorpay_client

    def setUp(self):
        self.db.reset_mock(return_value=True, side_effect=True)
        self.student = SimpleNamespace(id="student", email="student@example.invalid", app_metadata={"role": "test_admin"})
        self.db.auth.get_user.return_value.user = self.student
        self.provider.payment = Mock()
        self.provider.order = Mock()
        self.provider.qrcode = Mock()

    def post(self, path, **body):
        return self.api.post(path, headers=self.headers, json=body)

    def test_standard_rates_and_finish(self):
        rates, finishing = routes.rupees_dict_to_paise(routes.DEFAULT_PRICING_RATES)
        self.assertEqual(rates, self.main.PRINT_RATES)
        self.assertEqual(finishing, self.main.FINISHING_RATES)
        self.assertEqual(list(finishing.values()), [0, 0, 500, 3000, 6000])
        for paper, mode, single, double in [
            ("A4", "bw", 200, 300), ("A4", "colour", 1000, 1500),
            ("A3", "bw", 500, 700), ("A3", "colour", 2000, 3000)
        ]:
            self.assertEqual(self.main.calculate_group_price(101, mode, paper, "Single-sided"), 101*single)
            self.assertEqual(self.main.calculate_group_price(101, mode, paper, "Double-sided"), 50*double + single)

    def test_wallet_permissions(self):
        path = "/wallet/topup/test-mode"
        body = dict(amount_paise=1234, idempotency_key="once")
        self.assertEqual(self.api.post(path, json=body).status_code, 401)
        self.assertEqual(self.post(path, **dict(body, amount_paise=12.5)).status_code, 422)
        config = self.api.get("/payment/config", headers=self.headers).json()
        self.assertTrue(config["wallet_test_mode_available"])
        self.assertFalse(config["test_mode_available"])
        with patch.dict(os.environ, WALLET_TEST_MODE="false", PAYMENT_TEST_MODE="true"):
            self.assertEqual(self.post(path, **body).status_code, 403)
        self.student.app_metadata = {"role": "student"}
        self.assertEqual(self.post(path, **body).status_code, 403)
        self.db.rpc.assert_not_called()

    def test_wallet_read_list_response(self):
        self.db.rpc.return_value.execute.return_value.data = [{"id": "w", "balance_paise": 987}]
        response = self.api.get("/wallet", headers=self.headers)
        self.assertEqual(response.json()["wallet"]["balance_paise"], 987)

    def test_wallet_rpc(self):
        def rpc(name, args):
            if name == "wallet_credit_topup":
                self.assertEqual(args["p_student_id"], "student")
                self.assertEqual(args["p_amount_paise"], 1234)
                self.assertEqual(args["p_idempotency_key"], "wt_test_student_once")
                data = dict(wallet_id="wallet", balance_paise=1234, transaction_id="tx", amount_paise=1234, source="TEST_MODE", already_credited=True)
            else:
                data = dict(id="wallet", balance_paise=1234)
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=data))
        self.db.rpc.side_effect = rpc
        result = self.post("/wallet/topup/test-mode", amount_paise=1234, idempotency_key="once").json()
        self.assertTrue(result["already_credited"] and result["simulated"])
        self.provider.order.create.assert_not_called()
        self.provider.qrcode.create.assert_not_called()

    def test_rpc_failure_is_closed(self):
        self.db.rpc.side_effect = RuntimeError()
        r = self.post("/wallet/topup/test-mode", amount_paise=1234, idempotency_key="once")
        self.assertEqual(r.status_code, 503)
        self.db.table.assert_not_called()

    def test_checkout(self):
        order = dict(status="draft", order_code="job", payment_status="pending", amount_paise=1234)
        self.provider.order.create.return_value = dict(id="order_1", amount=1234, currency="INR")
        with patch.object(self.main, "get_student_order", return_value=order), patch.object(self.main, "get_active_qr", return_value=None), patch.object(self.main, "calculate_saved_order_total", return_value=1234), patch.object(self.main, "safe_generate_collection_otp", return_value=None), patch.object(self.main, "safe_ensure_order_bill", return_value=None):
            r = self.post("/payment/create-order", order_id="job")
            self.assertEqual(r.json()["razorpay_order_id"], "order_1")
            order["razorpay_order_id"] = "order_1"
            body = dict(order_id="job", razorpay_order_id="order_1", razorpay_payment_id="pay_1", razorpay_signature="invalid")
            self.assertEqual(self.post("/payment/verify", **body).status_code, 400)
            self.provider.payment.fetch.assert_not_called()
            body["razorpay_signature"] = hmac.new(self.key.encode(), b"order_1|pay_1", hashlib.sha256).hexdigest()
            self.provider.payment.fetch.return_value = dict(id="pay_1", order_id="order_1", amount=1235, currency="INR", status="captured")
            self.assertEqual(self.post("/payment/verify", **body).status_code, 400)
            self.provider.payment.fetch.return_value["amount"] = 1234
            self.assertEqual(self.post("/payment/verify", **body).json()["order"]["payment_status"], "paid")

    def test_qr_reconciliation(self):
        payment = dict(id="pay", amount=1234, currency="INR", status="captured")
        self.provider.payment.fetch.return_value = payment
        def verify():
            return captured_qr_payment(self.provider, "qr", [{"id": "pay"}], 1234, 1234)
        self.assertEqual(verify(), payment)
        payment["qr_code_id"] = "other"
        with self.assertRaises(self.main.HTTPException):
            verify()
        self.assertIn("activation", qr_creation_error(Exception("not enabled")).detail)

    def test_wallet_qr(self):
        self.db.rpc.return_value.execute.return_value.data = {"id": "w"}
        qr = self.provider.qrcode
        qr.create.return_value = dict(id="qr_1", image_url="https://offline.invalid/image")
        r = self.post("/wallet/topup/create-qr", amount_paise=1234, idempotency_key="once")
        self.assertTrue(r.json()["expires_at"])
        qr.fetch.return_value = dict(qr.create.call_args.args[0], status="active")
        qr.fetch_all_payments.return_value = {"items": []}
        def check():
            return self.post("/wallet/topup/check-qr", qr_code_id="qr_1").json()["status"]
        self.assertEqual(check(), "active")
        qr.close.return_value = {"status": "closed"}
        self.assertEqual(self.post("/wallet/topup/close-qr", qr_code_id="qr_1").json()["status"], "closed")
        qr.fetch.return_value.update(status="closed", close_reason="expired")
        self.assertEqual(check(), "expired")

    def test_student_cannot_collect(self):
        self.assertEqual(self.post("/orders/job/verify-otp", otp="123456").status_code, 403)

    def test_pdf_conversion(self):
        buf = io.BytesIO()
        Image.new("RGB", (100, 200), "white").save(buf, "PNG")
        r = self.api.post("/convert", files={"file": ("page.png", buf.getvalue(), "image/png")})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(len(PdfReader(io.BytesIO(r.content)).pages), 1)

    def test_pdf_selection_and_blank(self):
        writer = PdfWriter()
        for width in (100, 200, 300):
            writer.add_blank_page(width, 400)
        stream = io.BytesIO()
        writer.write(stream)
        output, _ = self.main.transform_pdf_pages(
            stream.getvalue(), selected_pages_expr="1,3", add_blank_after_page_one=True
        )
        pages = PdfReader(io.BytesIO(output)).pages
        self.assertEqual([page.mediabox.width for page in pages], [100, 100, 300])

    def test_otp_stage_expiry_and_limit(self):
        self.student.app_metadata = {"role": "shopkeeper"}
        self.student.email = self.main.DEFAULT_AUTHORIZED_SHOPKEEPER_EMAIL
        order = dict(payment_status="paid", status="printing", otp_hash="unused", otp_salt="salt")
        self.db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [order]
        def attempt():
            return self.post("/orders/order1/verify-otp", otp="123456").status_code
        self.assertEqual(attempt(), 409)
        order.update(status="ready_for_pickup", otp_expires_at="2000-01-01T00:00:00Z")
        self.assertEqual(attempt(), 400)
        order.update(otp_expires_at="2099-01-01T00:00:00Z", otp_attempts=5)
        self.assertEqual(attempt(), 429)
