
import os
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path

import razorpay
from dotenv import load_dotenv
from fastapi import (
    FastAPI,
    File,
    Header,
    HTTPException,
    UploadFile,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from PIL import Image
from supabase import create_client

# --------------------------------------------------
# ENVIRONMENT CONFIGURATION
# LOAD BEFORE IMPORTING SUPABASE CLIENT
# --------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

from supabase_client import SUPABASE_URL


# --------------------------------------------------
# RAZORPAY CONFIGURATION
# TEST MODE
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

SUPABASE_SERVICE_ROLE_KEY = os.getenv(
    "SUPABASE_SERVICE_ROLE_KEY"
)

if not SUPABASE_SERVICE_ROLE_KEY:
    raise RuntimeError("Supabase service role key is missing.")

supabase_admin = create_client(
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY
)


# --------------------------------------------------
# SUPABASE USER AUTHENTICATION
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
# DOCUMENT CONVERSION CONFIGURATION
# --------------------------------------------------

SOFFICE_PATH = (
    r"C:\Program Files\LibreOffice\program\soffice.exe"
)

MAX_FILE_SIZE = 10 * 1024 * 1024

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
    }


# --------------------------------------------------
# DOCUMENT CONVERSION
# EXISTING FUNCTIONALITY PRESERVED
# --------------------------------------------------

@app.post("/convert")
async def convert_file(file: UploadFile = File(...)):

    original_path = None
    output_path = None

    try:
        # Check filename
        if not file.filename:
            raise HTTPException(
                status_code=400,
                detail="Filename is missing.",
            )

        extension = Path(file.filename).suffix.lower()

        # Check supported format
        if extension not in SUPPORTED_EXTENSIONS:
            raise HTTPException(
                status_code=400,
                detail="Unsupported file format.",
            )

        # Read uploaded file
        file_content = await file.read()

        # Check file size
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

        # Generate unique filenames
        unique_id = str(uuid.uuid4())

        original_path = UPLOAD_DIR / f"{unique_id}{extension}"
        output_path = CONVERTED_DIR / f"{unique_id}.pdf"

        # Save uploaded file temporarily
        with open(original_path, "wb") as buffer:
            buffer.write(file_content)

        # PDF: no conversion required
        if extension == ".pdf":
            shutil.copy2(original_path, output_path)

        # Image: convert to PDF using Pillow
        elif extension in IMAGE_EXTENSIONS:

            with Image.open(original_path) as image:

                if image.mode not in ("RGB", "L"):
                    image = image.convert("RGB")

                elif image.mode == "L":
                    image = image.convert("RGB")

                image.save(
                    output_path,
                    "PDF",
                    resolution=150.0,
                )

        # Word, PowerPoint and Excel conversion
        elif extension in OFFICE_EXTENSIONS:

            if not os.path.isfile(SOFFICE_PATH):
                raise HTTPException(
                    status_code=500,
                    detail=(
                        "LibreOffice was not found. "
                        "Check its installation path."
                    ),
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

                # LibreOffice initially uses original filename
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
                        detail=(
                            "Unable to convert this document. "
                            "Please check the file and try again."
                        ),
                    )

        # Confirm output exists
        if not output_path.exists():
            raise HTTPException(
                status_code=500,
                detail="PDF conversion failed.",
            )

        # Return converted PDF to React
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


