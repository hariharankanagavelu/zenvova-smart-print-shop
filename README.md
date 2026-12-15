# ZENVOVA Printing – Smart Xerox Shop

ZENVOVA Printing is a bilingual (**English | தமிழ்**), mobile-first campus Smart Xerox & print order management Progressive Web App (PWA) built with **React + Vite**, **Python + FastAPI**, **Supabase** (PostgreSQL, Auth, Private Storage, Realtime), **Razorpay**, and **LibreOffice**.

![ZENVOVA Architecture Diagram](public/architecture-zenvova.svg)

## Official Technology Stack

| Layer | Technology | Role |
| :--- | :--- | :--- |
| Frontend PWA | ![React](public/tech/react.svg) **React 19 + Vite** | Mobile-first responsive Student & Shopkeeper portals, service worker (`public/sw.js`), offline fallback (`public/offline.html`) |
| Backend API & PDF | ![FastAPI](public/tech/fastapi.svg) **FastAPI (`uvicorn`)** | Auth/role checks, PDF processing (`pypdf`), pricing & paise calculation, Razorpay/Wallet/OTP verification |
| Conversion Engine | ![LibreOffice](public/tech/libreoffice.svg) **LibreOffice (`soffice`)** | Server-side DOC/DOCX/PPT/PPTX/XLS/XLSX conversion into clean final PDFs |
| Database, Auth & Storage | ![Supabase](public/tech/supabase.svg) **Supabase** | PostgreSQL, Supabase Auth (`app_metadata.role`), Private Storage bucket (`print-files`), Realtime updates |
| Payments | ![Razorpay](public/tech/razorpay.svg) **Razorpay** | Verified online Checkout, Dynamic UPI QR code polling, Wallet Top-ups, and server-side signature verification |

## Key Implemented Capabilities

1. **Strict Portal Separation & Security**:
   - Dedicated **Student / Store Dashboard** and **Single Authorized Shopkeeper Portal** (`smartxeroxshop1@gmail.com` enforced via trusted `app_metadata.role === "shopkeeper"` + backend allowlist).
   - No public shopkeeper signup; shopkeeper account recovery restricted to authorized shopkeeper email.
   - No physical/cash payment option; original uploaded source files are never stored in cloud storage (only converted final print-ready PDFs, auto-deleted after 7 days per privacy policy).
2. **PDF Page Management, Blank Back Page & Consistent Borders (`POST /pdf/process-pages`)**:
   - **Print Only Selected Pages**: Supports individual pages (`2, 5, 8`), ranges (`1-5`), and combined specs (`1-3, 6, 9-12`) with range and duplicate validation.
   - **Double-Sided Reverse-Side Pairing**: Reverse/second-side ordering shown only when **Double-sided** is selected.
   - **Add Blank Page / Add Blank Back Page**: Inserts a clean blank page immediately after page 1 matching size, orientation, and detected border without copying page content.
   - **Consistent Uniform Border**: Scans pages 3–4 (then page 1) for existing frame geometry or draws a uniform `#2C3540` border cleanly without cropping.
3. **Printing rates**
   - Single and double-sided defaults are ₹2/₹3 for A4 B&W, ₹10/₹15 for A4 Colour, ₹5/₹7 for A3 B&W and ₹20/₹30 for A3 Colour. The same prices apply at every volume. An odd last page costs the single-sided rate.
   - Per-copy finishing costs ₹0 for none or one staple, ₹5 for three staples, ₹30 for soft binding and ₹60 for spiral binding.
4. **Shopkeeper Business Analytics & Order Queue (`GET /shopkeeper/analytics`)**:
   - Separates genuinely verified real revenue (`paid`) from `TEST_MODE` simulated volume, excludes drafts/unpaid/failed orders, and computes daily/weekly/monthly revenue, paper/mode/sides breakdowns, and date-range filters directly from database rows.
5. **Live Order Status, Notifications & Queue Visibility**:
   - Shared three-stage workflow: `PRINTING` → `PRINTED — OUT FOR DELIVERY` → `COLLECTED` (protected by 6-digit salted-hash OTP verification).
   - Dismissible top notification popup banner, Saved Notifications, optional browser Push alerts, queue position (`GET /student/queue-summary`), saved presets, and one-click order settings Reorder.
6. **Three-Colour ZENVOVA Design System**:
   - Strictly uses `#2C3540` (Charcoal Blue), `#DCE7F6` (Soft Ice Blue), and `#FFD21F` (Vibrant Yellow) across all screens and custom SVGs/PNGs.

## Local Development Setup

Use Python 3.12 and Node 24. Run `npm ci` in the checkout, then `python -m venv backend/venv`. Install `backend/requirements.txt` with that environment's pip. Install LibreOffice or set `SOFFICE_PATH` to its executable. Run the frontend and API in separate shells.

Supply only the public `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` and optional `VITE_API_BASE_URL` to Vite. The frontend reads the publishable key even if older examples call it an anon key. The API uses `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Keep secrets server-side and never commit local environment files.

### Wallet and payment checks

Use an isolated Supabase test project with the existing wallet tables, wallet payment RPC and a private `print-files` bucket. Review migrations 002 and 004 together. Apply 004 after 002 to restrict wallet mutations and RPCs to the backend. Apply 003 only if the existing order constraints need simulated status support. Check that existing wallet source constraints allow `TEST_MODE`, `razorpay_checkout` and `razorpay_qr`. No migration resets balances. Do not point tests at a production ledger.

- Wallet simulation requires `WALLET_TEST_MODE=true`, Razorpay test keys and trusted Supabase app metadata role `test_admin` or `admin` on a non-shopkeeper test account. Simulated credits use the existing wallet balance and ledger. Never reuse this ledger for real orders.
- `PAYMENT_TEST_MODE=true` separately enables simulated print orders. Keep both flags off in production. Verify Checkout and UPI QR access with the account owner before live use.
- Run `python -m unittest -v test_shop` from backend with the virtual environment active. The suite uses offline provider doubles.

```powershell
# Backend (FastAPI + LibreOffice)
cd backend
.\venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8000

# Frontend (React + Vite PWA)
npm run dev
```

## Deployment Preparation

- **Backend Docker**: [`backend/Dockerfile`](backend/Dockerfile) installs Python 3.12 + LibreOffice Writer/Calc/Impress + Uvicorn (`SOFFICE_PATH=/usr/bin/libreoffice`). Set `CORS_ALLOWED_ORIGINS` to your production frontend origin(s).
- **Frontend SPA + PWA**: [`vercel.json`](vercel.json) and [`netlify.toml`](netlify.toml) handle Vite static builds, SPA rewrites, and `Cache-Control: no-cache` on `sw.js`.
