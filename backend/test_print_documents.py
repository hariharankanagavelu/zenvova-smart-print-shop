import io
import unittest
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

from fastapi import HTTPException
from pypdf import PdfReader, PdfWriter

from pdf_border_helper import transform_pdf_pages
from print_documents import BatchRequest, assemble, resolve_files


def source(n, width=330):
    out = io.BytesIO()
    writer = PdfWriter()
    for i in range(n):
        writer.add_blank_page(width + i, 500).rotate(90)
    writer.write(out)
    return out.getvalue()


def pages(data):
    return PdfReader(io.BytesIO(data), strict=True).pages


class PrintTests(unittest.TestCase):
    def test_rebuild_from_base(self):
        base = source(3)
        original = bytes(bytearray(base))
        for blank, border in ((True, False), (False, True)):
            first, _ = transform_pdf_pages(base, add_blank_after_page_one=blank, consistent_border=border)
            self.assertEqual(len(pages(first)), 3 + blank)
            if blank:
                self.assertFalse(pages(first)[1].get_contents())
            final, _ = transform_pdf_pages(base, add_blank_after_page_one=True, consistent_border=True)
            result = pages(final)
            self.assertEqual([p.mediabox.width for p in result], [330, 330, 331, 332])
            self.assertEqual(result[1].rotation, 90)
            for page in result:
                self.assertIn(b"re", page.get_contents().get_data())
            self.assertEqual(result[0].get_contents().get_data(), result[1].get_contents().get_data())
        self.assertEqual(base, original)

    def test_batch(self):
        for side in ("double", "single"):
            inputs, expected = [], []
            for i, n in enumerate([3, 5, 4, 7]):
                w = 500 - 40*i
                inputs.append((source(n, w), str(i), n, 1, side))
                expected.extend(range(w, w+n))
                if side == "double" and n % 2:
                    expected.append(w+n-1)
            result = pages(assemble(inputs, "batch.pdf"))
            self.assertEqual([p.mediabox.width for p in result], expected)
            self.assertEqual(len(result), 22 if side == "double" else 19)
            self.assertTrue(all(p.rotation == 90 for p in result))
            self.assertEqual([len(pages(job[0])) for job in inputs], [3, 5, 4, 7])

    def test_corrupt(self):
        with self.assertRaises(HTTPException) as caught:
            assemble([(source(1), "good", 1, 1, "single"), (b"damaged", "broken.pdf", 1, 1, "single")], "x.pdf")
        self.assertIn("broken.pdf", caught.exception.detail)

    def test_validation(self):
        db = Mock()
        files = [dict(id=str(uuid4()), order_id="o", storage_path=f"student/ref/{i}.pdf",
                      colour_mode="bw", paper_size="A4", print_sides="double", finishing="none",
                      page_count=3, copies=1) for i in range(2)]
        # Eligibility is tested without creating any payment or database records.
        order = dict(id="o", order_code="ref", student_id="student", order_files=files, status="printing")
        db.table().select().in_().execute().data = files
        db.table().select().eq().limit().execute().data = [order]
        req = BatchRequest(file_ids=[f["id"] for f in files],
                           expected=[["o", "A4", "bw", "double", "none", 3, 1, ""]]*2)
        def rejected(status):
            with self.assertRaises(HTTPException) as caught:
                resolve_files(db, SimpleNamespace(id="owner", app_metadata={}), req)
            self.assertEqual(caught.exception.status_code, status)
        rejected(409)
        files[1]["paper_size"] = "A3"
        rejected(422)
        files[1]["paper_size"] = "A4"
        files[1]["storage_path"] = "other/ref/2.pdf"
        rejected(403)
        files[1]["storage_path"] = "student/ref/2.pdf"
        files[1]["colour_mode"] = "mixed"
        rejected(422)
        files[1]["colour_mode"] = "bw"
        order["shop_id"] = "other"
        rejected(403)
        req.file_ids[0] = req.file_ids[1]
        rejected(422)
        db.table().update.assert_not_called()

    def test_copies(self):
        pdf = assemble([(source(3), "A", 3, 2, "double"), (source(2), "B", 2, 1, "double")], "two.pdf")
        self.assertEqual(len(pages(pdf)), 10)

    def test_bills_and_access(self):
        import test_shop
        from bill_pdf import breakdown, money
        c = test_shop.ShopTests()
        c.setUpClass()
        self.addCleanup(c.doClassCleanups)
        c.setUp()
        file = dict(original_filename="paper.pdf", paper_size="A4", colour_mode="bw", copies=2,
                    print_sides="double", finishing="none", page_count=4)
        snapshot = dict(rates_paise=dict(printing={"A4": {"bw": {"single": 200, "double": 305}}},
                                         finishing={"none": 7}),
                        document_options=[dict(filename="paper.pdf", page_count=4, add_blank_back_page=True)])
        order = dict(id="o", order_code="ZNV01", amount_paise=1234, price_snapshot=snapshot,
                     student_id="student", student_name="Test", order_files=[file])
        self.assertEqual(money(1234), "₹12.34")
        self.assertEqual(breakdown([file], snapshot, 1234, c.main.calculate_document_price), [(1234, 14, 210)])
        self.assertEqual(breakdown([file], snapshot, 1235, c.main.calculate_document_price), [])
        db = c.db.table.return_value
        db.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [order]
        path = "/orders/o/bill.pdf"
        def download():
            return c.api.get(path, headers=c.headers)
        self.assertEqual(c.api.get(path).status_code, 401)
        self.assertEqual(c.api.post("/shopkeeper/print-batches", json={}).status_code, 401)
        self.assertEqual(c.post("/shopkeeper/print-batches", file_ids=["a", "b"], expected=[[], []]).status_code, 403)
        response = download()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "application/pdf")
        self.assertAlmostEqual(float(pages(response.content)[0].mediabox.width), 595, delta=1)
        c.student.id = "other"
        self.assertEqual(download().status_code, 403)
        c.student.app_metadata = {"role": "shopkeeper"}
        self.assertEqual(download().status_code, 403)
        c.student.email = c.main.DEFAULT_AUTHORIZED_SHOPKEEPER_EMAIL
        self.assertEqual(download().status_code, 200)
        order["shop_id"] = "another"
        self.assertEqual(download().status_code, 403)
        for method in (db.insert, db.update, db.delete, db.upsert):
            method.assert_not_called()

    def test_duplicate_generation(self):
        from unittest.mock import patch
        from print_documents import batch_pdf
        db = Mock()
        user = SimpleNamespace(id=str(uuid4()))
        jobs = [("p1", "one.pdf", 3, 1, "double"), ("p2", "two.pdf", 3, 1, "double")]
        db.storage.from_().download.return_value = source(3)
        with patch("print_documents.resolve_files", return_value=jobs), patch("print_documents.assemble", wraps=assemble) as generate:
            first = batch_pdf(db, "offline", user, None)
            again = batch_pdf(db, "offline", user, None)
            self.assertEqual(first.body, again.body)
            self.assertEqual(len(pages(first.body)), 8)
            generate.assert_called_once()
        db.storage.from_().upload.assert_not_called()
        db.table.assert_not_called()

    def test_vector_frame(self):
        from pdf_border_helper import inspect_page_border
        from pypdf.generic import NameObject, DecodedStreamObject
        writer = PdfWriter()
        for i in range(3):
            page = writer.add_blank_page(600, 800)
            stream = DecodedStreamObject()
            frame = b"0.1 0.2 0.3 RG 2 w 24 24 552 752 re S " if i != 1 else b""
            stream.set_data(frame + b"100 100 15 15 re f")
            page[NameObject("/Contents")] = writer._add_object(stream)
        base = io.BytesIO()
        writer.write(base)
        final, _ = transform_pdf_pages(base.getvalue(), consistent_border=True, add_blank_after_page_one=True)
        reader = PdfReader(io.BytesIO(final))
        frames = [inspect_page_border(reader, p)["borders"] for p in reader.pages]
        self.assertEqual(frames, [frames[0]] * 4)
        self.assertEqual(frames[0][0]["color_hex"], "#1A334C")
        self.assertEqual(frames[0][0]["line_width"], 2)
        self.assertEqual([b"100 100 15 15 re" in p.get_contents().get_data() for p in reader.pages],
                         [True, False, True, True])
