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
3. **Printing Rates & Verified Bulk Tier (`> 100` Printable Pages)**:
   - Standard (`<= 100` pages): A4 B&W ₹2/₹3, A4 Colour ₹10/₹15, A3 B&W ₹5/₹7, A3 Colour ₹20/₹30.
   - Bulk (`> 100` total order pages, B&W only): A4 B&W ₹1.50 single / ₹2.00 double; A3 B&W ₹0.75 single / ₹1.00 double. Colour rates remain unchanged; exact applied rates stored in `price_snapshot`.
4. **Shopkeeper Business Analytics & Order Queue (`GET /shopkeeper/analytics`)**:
   - Separates genuinely verified real revenue (`paid`) from `TEST_MODE` simulated volume, excludes drafts/unpaid/failed orders, and computes daily/weekly/monthly revenue, paper/mode/sides breakdowns, peak hours, and date-range filters directly from database rows.
5. **Live Order Status, Notifications & Queue Visibility**:
   - Shared three-stage workflow: `PRINTING` → `PRINTED — OUT FOR DELIVERY` → `COLLECTED` (protected by 6-digit salted-hash OTP verification).
   - Dismissible top notification popup banner, Saved Notifications, optional browser Push alerts, queue position & estimated ready time (`GET /student/queue-summary`), saved presets, and one-click order settings Reorder.
6. **Three-Colour ZENVOVA Design System**:
   - Strictly uses `#2C3540` (Charcoal Blue), `#DCE7F6` (Soft Ice Blue), and `#FFD21F` (Vibrant Yellow) across all screens and custom SVGs/PNGs.

## Local Development Setup

Copy `.env.example` to `.env` (frontend) and `backend/.env.example` to `backend/.env` and fill in your credentials. Never commit real `.env` files.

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
