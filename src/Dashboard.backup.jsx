import { useEffect, useState } from "react";
import { PDFDocument } from "pdf-lib";
import { supabase } from "./supabaseClient";
import "./Dashboard.css";

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const CONVERSION_API = "http://127.0.0.1:8000/convert";

const SUPPORTED_EXTENSIONS = [
  ".pdf", ".doc", ".docx", ".ppt", ".pptx",
  ".xls", ".xlsx", ".jpg", ".jpeg", ".png",
];

const MIME_TYPES = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

// ==========================================
// PRINTING PRICE CALCULATOR
// ==========================================

const PRINT_RATES = {
  A4: {
    bw: { single: 2, double: 3 },
    colour: { single: 10, double: 15 },
  },
  A3: {
    bw: { single: 5, double: 7 },
    colour: { single: 20, double: 30 },
  },
};

const FINISHING_RATES = {
  None: 0,
  "Single staple": 0,
  "Three staples": 5,
  "Soft binding": 30,
  "Spiral binding": 60,
};

// Keep all money calculations in integer paise to avoid floating-point
// rounding errors. The configured prices remain in rupees and are unchanged.
function rupeesToPaise(amount) {
  const value = Number(amount);

  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Invalid price amount.");
  }

  return Math.round((value + Number.EPSILON) * 100);
}

function paiseToRupees(amountPaise) {
  return amountPaise / 100;
}

function calculateDocumentPrice(item, mixedOutput = null) {
  const rates = PRINT_RATES[item.paperSize];

  if (!rates) {
    throw new Error("Invalid paper size.");
  }

  const copies = Number(item.copies);

  if (!Number.isInteger(copies) || copies < 1 || copies > 100) {
    throw new Error("Copies must be between 1 and 100.");
  }

  const finishingRate = FINISHING_RATES[item.finishing];

  if (finishingRate === undefined) {
    throw new Error("Invalid finishing option.");
  }

  const isDouble = item.sides === "Double-sided";

  function calculateGroup(pageCount, mode) {
    if (!Number.isInteger(pageCount) || pageCount < 0) {
      throw new Error("Invalid page count.");
    }

    const singleRatePaise = rupeesToPaise(rates[mode].single);

    if (!isDouble) {
      return pageCount * singleRatePaise;
    }

    const doubleRatePaise = rupeesToPaise(rates[mode].double);
    const fullSheets = Math.floor(pageCount / 2);
    const remainingPages = pageCount % 2;

    return (
      fullSheets * doubleRatePaise +
      remainingPages * singleRatePaise
    );
  }

  let printingPerCopyPaise = 0;

  if (item.printColor === "Mixed") {
    if (!mixedOutput) {
      throw new Error(
        `Mixed printing output is missing for ${item.file.name}.`
      );
    }

    printingPerCopyPaise =
      calculateGroup(mixedOutput.colourPages.length, "colour") +
      calculateGroup(mixedOutput.bwPages.length, "bw");
  } else {
    const mode =
      item.printColor === "Colour" ? "colour" : "bw";

    if (!Number.isInteger(item.pageCount) || item.pageCount < 1) {
      throw new Error(
        `Page count is unavailable for ${item.file.name}.`
      );
    }

    printingPerCopyPaise = calculateGroup(item.pageCount, mode);
  }

  const finishingRatePaise = rupeesToPaise(finishingRate);
  const printingTotalPaise = printingPerCopyPaise * copies;
  const finishingTotalPaise = finishingRatePaise * copies;
  const totalPaise = printingTotalPaise + finishingTotalPaise;

  // Preserve the existing return property names and rupee-based values so
  // the rest of Dashboard.jsx continues to work without unrelated changes.
  return {
    printingPerCopy: paiseToRupees(printingPerCopyPaise),
    printingTotal: paiseToRupees(printingTotalPaise),
    finishingRate: paiseToRupees(finishingRatePaise),
    finishingTotal: paiseToRupees(finishingTotalPaise),
    copies,
    total: paiseToRupees(totalPaise),
    totalPaise,
  };
}

function formatRupees(amount) {
  const value = Number(amount);

  if (!Number.isFinite(value)) {
    return "₹0.00";
  }

  return `₹${value.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function getFileExtension(filename) {
  const lastDot = filename.lastIndexOf(".");
  return lastDot >= 0
    ? filename.slice(lastDot).toLowerCase()
    : "";
}

async function getPdfPageCount(file) {
  const pdf = await PDFDocument.load(await file.arrayBuffer());
  return pdf.getPageCount();
}

// ==========================================
// PARSE COLOUR PAGE SELECTION
// ==========================================

function parseColourPages(value, pageCount, sides) {
  if (!value.trim()) {
    throw new Error("Please select at least one colour page.");
  }

  const parts = value.split(",").map((item) => item.trim());

  if (parts.some((item) => !/^\d+$/.test(item))) {
    throw new Error("Enter valid page numbers separated by commas.");
  }

  const pages = parts.map(Number);

  if (pages.some((page) => page < 1 || page > pageCount)) {
    throw new Error(
      `Page numbers must be between 1 and ${pageCount}.`
    );
  }

  const selectedPages = new Set(pages);

  if (sides === "Double-sided") {
    pages.forEach((page) => {
      const matchingPage = page % 2 === 0
        ? page - 1
        : page + 1;

      if (matchingPage <= pageCount) {
        selectedPages.add(matchingPage);
      }
    });
  }

  return [...selectedPages].sort((a, b) => a - b);
}

// ==========================================
// CONVERT ORIGINAL DOCUMENT TO PDF
// ==========================================

async function convertToPDF(file) {
  const formData = new FormData();
  formData.append("file", file, file.name);

  const response = await fetch(CONVERSION_API, {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    let errorMessage = "Document conversion failed.";

    try {
      const errorData = await response.json();
      errorMessage = errorData.detail || errorMessage;
    } catch {
      // Keep default error.
    }

    throw new Error(errorMessage);
  }

  const convertedBlob = await response.blob();

  if (
    convertedBlob.size === 0 ||
    (
      convertedBlob.type &&
      convertedBlob.type !== "application/pdf" &&
      !convertedBlob.type.includes("application/octet-stream")
    )
  ) {
    throw new Error("The conversion server did not return a valid PDF.");
  }

  return new Blob([convertedBlob], {
    type: "application/pdf",
  });
}

// ==========================================
// GENERATE TWO MIXED PRINTING PDF FILES
// ==========================================

async function generateMixedPDFs(
  sourcePdf,
  originalFilename,
  colourPages
) {
  const originalPdf = await PDFDocument.load(
    await sourcePdf.arrayBuffer()
  );

  const totalPages = originalPdf.getPageCount();
  const colourPageSet = new Set(colourPages);

  const bwPages = Array.from(
    { length: totalPages },
    (_, index) => index + 1
  ).filter((page) => !colourPageSet.has(page));

  if (!colourPages.length || !bwPages.length) {
    throw new Error(
      "Mixed Printing requires at least one Colour page and one B&W page."
    );
  }

  const colourPdf = await PDFDocument.create();
  const bwPdf = await PDFDocument.create();

  const colourIndices = colourPages.map((page) => page - 1);
  const bwIndices = bwPages.map((page) => page - 1);

  const copiedColourPages = await colourPdf.copyPages(
    originalPdf,
    colourIndices
  );

  copiedColourPages.forEach((page) => {
    colourPdf.addPage(page);
  });

  const copiedBWPages = await bwPdf.copyPages(
    originalPdf,
    bwIndices
  );

  copiedBWPages.forEach((page) => {
    bwPdf.addPage(page);
  });

  const colourBlob = new Blob(
    [await colourPdf.save()],
    { type: "application/pdf" }
  );

  const bwBlob = new Blob(
    [await bwPdf.save()],
    { type: "application/pdf" }
  );

  const assemblySequence = Array.from(
    { length: totalPages },
    (_, index) => {
      const originalPage = index + 1;

      return {
        originalPage,
        printer: colourPageSet.has(originalPage)
          ? "Colour"
          : "Black & White",
      };
    }
  );

  const baseName = originalFilename.replace(/\.[^.]+$/, "");

  return {
    colourBlob,
    bwBlob,
    colourFilename: `${baseName}_Colour_Pages.pdf`,
    bwFilename: `${baseName}_BW_Pages.pdf`,
    colourPages,
    bwPages,
    assemblySequence,
  };
}

function downloadLocalBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");

  link.href = url;
  link.download = filename;

  document.body.appendChild(link);
  link.click();
  link.remove();

  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Dashboard({ user, onLogout }) {
  const [activePage, setActivePage] = useState("overview");

  const [documents, setDocuments] = useState([]);
  const [orders, setOrders] = useState([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState("");

  const [busy, setBusy] = useState(false);
  const [processingMessage, setProcessingMessage] = useState("");
  const [formMessage, setFormMessage] = useState("");

  const [orderStep, setOrderStep] = useState("select");
  const [specialInstructions, setSpecialInstructions] = useState("");

  const [mixedOutputs, setMixedOutputs] = useState({});

  const [previewFile, setPreviewFile] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");

  const studentName =
    user?.user_metadata?.full_name ||
    user?.email?.split("@")[0] ||
    "Student";

  const pages = [
    { id: "overview", label: "Overview", icon: "▦" },
    { id: "new-order", label: "New Print Order", icon: "▤" },
    { id: "orders", label: "My Orders", icon: "▣" },
    { id: "notifications", label: "Notifications", icon: "♧" },
    { id: "profile", label: "My Profile", icon: "◉" },
  ];

  const pageTitles = {
    overview: "Dashboard",
    "new-order": "New Print Order",
    orders: "My Orders",
    notifications: "Notifications",
    profile: "My Profile",
  };

  // ==========================================
  // LOAD ORDERS
  // ==========================================

  async function loadOrders() {
    if (!user?.id) return;

    setOrdersLoading(true);
    setOrdersError("");

    const { data, error } = await supabase
      .from("orders")
      .select(`
        id,
        order_code,
        status,
        created_at,
        order_files (
          id,
          original_filename,
          storage_path,
          paper_size,
          colour_mode,
          print_sides,
          finishing,
          copies,
          mime_type,
          conversion_status,
          converted_storage_path
        )
      `)
      .order("created_at", { ascending: false });

    if (error) {
      setOrdersError(error.message);
    } else {
      setOrders(data || []);
    }

    setOrdersLoading(false);
  }

  useEffect(() => {
    loadOrders();
  }, [user?.id]);

  // ==========================================
  // PREPARE A PDF FOR ANY SUPPORTED DOCUMENT
  // ==========================================

  async function preparePrintablePdf(item) {
    if (item.printablePdf && item.pageCount !== null) {
      return {
        pdf: item.printablePdf,
        pageCount: item.pageCount,
      };
    }

    const extension = getFileExtension(item.file.name);

    setProcessingMessage(
      extension === ".pdf"
        ? `Reading ${item.file.name}...`
        : `Converting ${item.file.name} into PDF...`
    );

    let pdfBlob;

    if (extension === ".pdf") {
      pdfBlob = item.file;
    } else {
      pdfBlob = await convertToPDF(item.file);
    }

    const pageCount = await getPdfPageCount(pdfBlob);

    if (pageCount < 1) {
      throw new Error("The converted PDF contains no pages.");
    }

    setDocuments((previous) =>
      previous.map((documentItem) =>
        documentItem.id === item.id
          ? {
              ...documentItem,
              printablePdf: pdfBlob,
              pageCount,
            }
          : documentItem
      )
    );

    return {
      pdf: pdfBlob,
      pageCount,
    };
  }

  // ==========================================
  // PREPARE PDF FOR SMART MIXED PRINTING
  // ==========================================

  async function handlePrepareMixed(item) {
    if (busy) return;

    setBusy(true);
    setFormMessage("");

    try {
      await preparePrintablePdf(item);

      setFormMessage(
        `${item.file.name} is ready. Enter the page numbers you want in Colour.`
      );
    } catch (error) {
      console.error("PDF preparation error:", error);

      setFormMessage(
        error.message || "Unable to prepare this document."
      );
    } finally {
      setBusy(false);
      setProcessingMessage("");
    }
  }

  // ==========================================
  // DOCUMENT PREVIEW
  // ==========================================

  function closeDocumentPreview() {
    if (previewFile?.isLocal && previewFile.url) {
      URL.revokeObjectURL(previewFile.url);
    }

    setPreviewFile(null);
    setPreviewError("");
    setPreviewLoading(false);
  }

  async function openLocalPreview(item) {
    if (!item) return;

    closeDocumentPreview();

    setPreviewFile({
      name: item.file.name,
      url: null,
      isLocal: true,
    });

    setPreviewLoading(true);
    setPreviewError("");

    try {
      const prepared = await preparePrintablePdf(item);
      const url = URL.createObjectURL(prepared.pdf);

      setPreviewFile({
        name: item.file.name,
        url,
        isLocal: true,
      });
    } catch (error) {
      console.error("Preview error:", error);

      setPreviewError(
        error.message || "Unable to preview this document."
      );
    } finally {
      setPreviewLoading(false);
      setProcessingMessage("");
    }
  }

  function openGeneratedPreview(blob, filename) {
    closeDocumentPreview();

    const url = URL.createObjectURL(blob);

    setPreviewFile({
      name: filename,
      url,
      isLocal: true,
    });
  }

  async function openDocumentPreview(file) {
    closeDocumentPreview();

    setPreviewFile({
      name: file.original_filename,
      url: null,
      isLocal: false,
    });

    setPreviewLoading(true);
    setPreviewError("");

    try {
      const previewPath =
        file.converted_storage_path || file.storage_path;

      if (!previewPath) {
        throw new Error("Document storage path is missing.");
      }

      const { data, error } = await supabase.storage
        .from("print-files")
        .createSignedUrl(previewPath, 300);

      if (error) throw error;

      if (!data?.signedUrl) {
        throw new Error("Unable to generate document preview URL.");
      }

      setPreviewFile({
        name: file.original_filename,
        url: data.signedUrl,
        isLocal: false,
      });
    } catch (error) {
      console.error("Saved preview error:", error);

      setPreviewError(
        error.message || "Unable to preview document."
      );
    } finally {
      setPreviewLoading(false);
    }
  }

  // ==========================================
  // DOWNLOAD SAVED DOCUMENT
  // ==========================================

  async function downloadDocument(storagePath, filename) {
    try {
      if (!storagePath) {
        throw new Error("Document storage path is missing.");
      }

      const { data, error } = await supabase.storage
        .from("print-files")
        .createSignedUrl(storagePath, 60, {
          download: filename,
        });

      if (error) throw error;

      if (!data?.signedUrl) {
        throw new Error("Unable to generate download link.");
      }

      const link = document.createElement("a");

      link.href = data.signedUrl;
      link.download = filename;
      link.target = "_blank";
      link.rel = "noopener noreferrer";

      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (error) {
      console.error("Download error:", error);
      alert(error.message || "Unable to download document.");
    }
  }

  // ==========================================
  // FILE SELECTION
  // ==========================================

  async function handleFileChange(event) {
    const selected = Array.from(event.target.files || []);

    event.target.value = "";

    const validDocuments = [];
    const errors = [];

    for (const file of selected) {
      const extension = getFileExtension(file.name);

      if (!SUPPORTED_EXTENSIONS.includes(extension)) {
        errors.push(`${file.name}: Unsupported file format.`);
        continue;
      }

      if (file.size === 0 || file.size > MAX_FILE_SIZE) {
        errors.push(
          `${file.name}: File must be between 1 byte and 10 MB.`
        );
        continue;
      }

      let pageCount = null;
      let printablePdf = null;

      if (extension === ".pdf") {
        try {
          pageCount = await getPdfPageCount(file);
          printablePdf = file;
        } catch (error) {
          console.error("PDF reading error:", error);
          errors.push(`${file.name}: Unable to read this PDF.`);
          continue;
        }
      }

      validDocuments.push({
        id: crypto.randomUUID(),
        file,
        printablePdf,
        pageCount,
        colourPages: "",
        paperSize: "A4",
        printColor: "Black & White",
        finishing: "None",
        sides: "Single-sided",
        copies: 1,
      });
    }

    setDocuments((previous) => [
      ...previous,
      ...validDocuments,
    ]);

    setFormMessage(errors.join(" "));
  }

  // ==========================================
  // UPDATE DOCUMENT SETTINGS
  // ==========================================

  function updateDocument(documentId, field, value) {
    setDocuments((previous) =>
      previous.map((item) =>
        item.id === documentId
          ? { ...item, [field]: value }
          : item
      )
    );

    if (
      field === "colourPages" ||
      field === "printColor" ||
      field === "sides"
    ) {
      setMixedOutputs((previous) => {
        const updated = { ...previous };
        delete updated[documentId];
        return updated;
      });
    }
  }

  function removeDocument(documentId) {
    setDocuments((previous) =>
      previous.filter((item) => item.id !== documentId)
    );

    setMixedOutputs((previous) => {
      const updated = { ...previous };
      delete updated[documentId];
      return updated;
    });
  }

  // ==========================================
  // RESET ORDER FORM
  // ==========================================

  function resetOrderForm() {
    closeDocumentPreview();

    setDocuments([]);
    setMixedOutputs({});
    setOrderStep("select");
    setSpecialInstructions("");
    setFormMessage("");
    setProcessingMessage("");

    const input = document.getElementById("print-files");

    if (input) input.value = "";
  }

  // ==========================================
  // GENERATE MIXED PDFs AND REVIEW ORDER
  // ==========================================

  async function handleReviewOrder() {
    setFormMessage("");

    if (!documents.length) {
      setFormMessage("Please select at least one document.");
      return;
    }

    setBusy(true);

    try {
      const generatedOutputs = {};
      const preparedDocuments = [];

      for (const item of documents) {
        // Prepare every document before calculating its price.
        const prepared = await preparePrintablePdf(item);

        const preparedItem = {
          ...item,
          printablePdf: prepared.pdf,
          pageCount: prepared.pageCount,
        };

        preparedDocuments.push(preparedItem);

        if (item.printColor !== "Mixed") {
          continue;
        }

        const colourPages = parseColourPages(
          item.colourPages,
          prepared.pageCount,
          item.sides
        );

        if (colourPages.length >= prepared.pageCount) {
          throw new Error(
            `${item.file.name}: Keep at least one page for B&W printing.`
          );
        }

        setProcessingMessage(
          `Separating Colour and B&W pages in ${item.file.name}...`
        );

        generatedOutputs[item.id] = await generateMixedPDFs(
          prepared.pdf,
          item.file.name,
          colourPages
        );
      }

      setDocuments(preparedDocuments);
      setMixedOutputs(generatedOutputs);
      setOrderStep("review");

      setFormMessage(
        Object.keys(generatedOutputs).length
          ? "Your Colour and B&W PDFs were generated successfully."
          : "Your printing settings and prices are ready for review."
      );

      window.scrollTo({
        top: 0,
        behavior: "smooth",
      });
    } catch (error) {
      console.error("Order preparation error:", error);

      setFormMessage(
        error.message || "Unable to prepare your order."
      );
    } finally {
      setBusy(false);
      setProcessingMessage("");
    }
  }

  function returnToCustomization() {
    setOrderStep("customize");
    setFormMessage("");
  }

  // ==========================================
  // ORDER PRICE SUMMARY
  // ==========================================

  function getOrderPriceSummary() {
    const items = documents.map((item) => {
      const price = calculateDocumentPrice(
        item,
        mixedOutputs[item.id]
      );

      return {
        id: item.id,
        filename: item.file.name,
        ...price,
      };
    });

    // Sum integer paise rather than floating-point rupee values.
    const grandTotalPaise = items.reduce(
      (total, item) => total + item.totalPaise,
      0
    );
    const grandTotal = paiseToRupees(grandTotalPaise);

    return {
      items,
      grandTotal,
    };
  }

  // ==========================================
  // ORDER STATUS
  // ==========================================

  function getStatusLabel(status) {
    const labels = {
      draft: "Draft",
      confirmed: "Order Confirmed",
      printing: "Printing",
      ready_for_pickup: "Ready for Pickup",
      completed: "Completed",
      cancelled: "Cancelled",
    };

    return labels[status] || status;
  }

  // ==========================================
  // OVERVIEW
  // ==========================================

  function renderOverview() {
    const processingCount = orders.filter(
      (order) => order.status === "printing"
    ).length;

    const readyCount = orders.filter(
      (order) => order.status === "ready_for_pickup"
    ).length;

    return (
      <>
        <section className="dashboard-welcome">
          <div>
            <p>WELCOME TO SMART XEROX</p>
            <h1>Hello, {studentName}!</h1>
            <span>Your campus printing experience starts here.</span>
          </div>

          <div className="welcome-icon">📄</div>
        </section>

        <section className="dashboard-stats">
          <article className="stat-card">
            <span>Total Orders</span>
            <h2>{orders.length}</h2>
            <p>Your print order history</p>
          </article>

          <article className="stat-card">
            <span>Processing</span>
            <h2>{processingCount}</h2>
            <p>Orders being prepared</p>
          </article>

          <article className="stat-card">
            <span>Ready for Pickup</span>
            <h2>{readyCount}</h2>
            <p>Collect your printouts</p>
          </article>
        </section>

        <section className="dashboard-content">
          <div className="content-heading">
            <h2>Quick Actions</h2>
            <p>What would you like to do today?</p>
          </div>

          <div className="quick-actions">
            <article className="action-card">
              <div className="action-icon">📤</div>
              <h3>New Print Order</h3>
              <p>
                Upload documents and customize your printing settings.
              </p>

              <button
                type="button"
                onClick={() => {
                  setOrderStep("select");
                  setActivePage("new-order");
                }}
              >
                Create Print Order →
              </button>
            </article>

            <article className="action-card">
              <div className="action-icon">📋</div>
              <h3>My Orders</h3>
              <p>
                View your print order history and updates.
              </p>

              <button
                type="button"
                onClick={() => setActivePage("orders")}
              >
                View Orders →
              </button>
            </article>
          </div>
        </section>
      </>
    );
  }

  // ==========================================
  // MIXED OUTPUT REVIEW
  // ==========================================

  function renderMixedOutput(item) {
    const output = mixedOutputs[item.id];

    if (!output) return null;

    return (
      <section
        className="order-preview"
        style={{ marginTop: "18px" }}
      >
        <h3>Smart Mixed Printing – Generated PDFs</h3>

        <p>
          Both PDFs are generated from your original document.
        </p>

        <div className="selected-file">
          <h4>🔵 {output.colourFilename}</h4>

          <p>{output.colourPages.length} Colour page(s)</p>

          <p>
            Original pages: {output.colourPages.join(", ")}
          </p>

          <button
            type="button"
            className="primary-button"
            onClick={() =>
              openGeneratedPreview(
                output.colourBlob,
                output.colourFilename
              )
            }
          >
            👁 Preview Colour PDF
          </button>

          <button
            type="button"
            className="secondary-button"
            onClick={() =>
              downloadLocalBlob(
                output.colourBlob,
                output.colourFilename
              )
            }
          >
            ↓ Download Colour PDF
          </button>
        </div>

        <div className="selected-file">
          <h4>⚫ {output.bwFilename}</h4>

          <p>{output.bwPages.length} B&W page(s)</p>

          <p>
            Original pages: {output.bwPages.join(", ")}
          </p>

          <button
            type="button"
            className="primary-button"
            onClick={() =>
              openGeneratedPreview(
                output.bwBlob,
                output.bwFilename
              )
            }
          >
            👁 Preview B&W PDF
          </button>

          <button
            type="button"
            className="secondary-button"
            onClick={() =>
              downloadLocalBlob(
                output.bwBlob,
                output.bwFilename
              )
            }
          >
            ↓ Download B&W PDF
          </button>
        </div>

        <div style={{ marginTop: "20px" }}>
          <h4>Original Page Assembly Sequence</h4>

          <p>
            Follow this sequence when assembling the two print batches.
          </p>

          <div style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))",
            gap: "8px",
          }}>
            {output.assemblySequence.map((entry) => (
              <div
                key={entry.originalPage}
                className="selected-file"
                style={{
                  padding: "10px",
                  textAlign: "center",
                }}
              >
                <strong>Page {entry.originalPage}</strong>

                <p style={{
                  marginBottom: 0,
                  color: entry.printer === "Colour"
                    ? "#2563eb"
                    : "#475569",
                  fontWeight: 600,
                }}>
                  {entry.printer}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>
    );
  }

  // ==========================================
  // DOCUMENT PRICE BREAKDOWN
  // ==========================================

  function renderPriceBreakdown(item, index, price) {
    return (
      <article
        key={item.id}
        className="order-preview"
        style={{ marginBottom: "18px" }}
      >
        <div className="content-heading">
          <h3>
            Document {index + 1}: {item.file.name}
          </h3>
        </div>

        <div className="selected-file">
          <p>
            <strong>Paper size:</strong> {item.paperSize}
          </p>

          <p>
            <strong>Printing:</strong>{" "}
            {item.printColor === "Mixed"
              ? "Smart Mixed Printing"
              : item.printColor}
          </p>

          <p>
            <strong>Printing sides:</strong> {item.sides}
          </p>

          <p>
            <strong>Copies:</strong> {price.copies}
          </p>

          <p>
            <strong>Finishing:</strong> {item.finishing}
          </p>

          <div style={{
            borderTop: "1px solid #e2e8f0",
            marginTop: "14px",
            paddingTop: "12px",
          }}>
            <div style={{
              display: "flex",
              justifyContent: "space-between",
              gap: "12px",
              marginBottom: "9px",
            }}>
              <span>Printing charge per copy</span>
              <strong>{formatRupees(price.printingPerCopy)}</strong>
            </div>

            <div style={{
              display: "flex",
              justifyContent: "space-between",
              gap: "12px",
              marginBottom: "9px",
            }}>
              <span>Printing total ({price.copies} copies)</span>
              <strong>{formatRupees(price.printingTotal)}</strong>
            </div>

            <div style={{
              display: "flex",
              justifyContent: "space-between",
              gap: "12px",
              marginBottom: "9px",
            }}>
              <span>Finishing per copy</span>
              <strong>{formatRupees(price.finishingRate)}</strong>
            </div>

            <div style={{
              display: "flex",
              justifyContent: "space-between",
              gap: "12px",
              marginBottom: "9px",
            }}>
              <span>Finishing total ({price.copies} copies)</span>
              <strong>{formatRupees(price.finishingTotal)}</strong>
            </div>
          </div>

          <div style={{
            borderTop: "1px solid #cbd5e1",
            marginTop: "12px",
            paddingTop: "12px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}>
            <strong>Document Total</strong>

            <strong style={{
              color: "#1d4ed8",
              fontSize: "20px",
            }}>
              {formatRupees(price.total)}
            </strong>
          </div>
        </div>
      </article>
    );
  }

  // ==========================================
  // DOCUMENT CARD
  // ==========================================

  function renderDocumentCard(item, index) {
    const isMixed = item.printColor === "Mixed";

    return (
      <article
        key={item.id}
        className="order-preview"
        style={{ marginBottom: "18px" }}
      >
        <div className="content-heading">
          <h3>
            Document {index + 1}: {item.file.name}
          </h3>

          <p>
            {(item.file.size / (1024 * 1024)).toFixed(2)} MB
          </p>

          <p>
            Format: {getFileExtension(item.file.name)
              .toUpperCase()
              .replace(".", "")}
          </p>

          {item.pageCount !== null && (
            <p>
              <strong>PDF pages:</strong> {item.pageCount}
            </p>
          )}
        </div>

        <button
          type="button"
          className="primary-button"
          disabled={busy}
          onClick={() => openLocalPreview(item)}
        >
          👁 Preview Original Document
        </button>

        {orderStep === "customize" && (
          <>
            <div className="form-grid">
              <div className="form-field">
                <label>Paper Size</label>

                <select
                  value={item.paperSize}
                  onChange={(e) =>
                    updateDocument(item.id, "paperSize", e.target.value)
                  }
                >
                  <option value="A4">A4</option>
                  <option value="A3">A3</option>
                </select>
              </div>

              <div className="form-field">
                <label>Print Colour</label>

                <select
                  value={item.printColor}
                  onChange={(e) =>
                    updateDocument(item.id, "printColor", e.target.value)
                  }
                >
                  <option value="Black & White">Black &amp; White</option>
                  <option value="Colour">Colour</option>
                  <option value="Mixed">Smart Mixed Printing</option>
                </select>
              </div>

              <div className="form-field">
                <label>Finishing</label>

                <select
                  value={item.finishing}
                  onChange={(e) =>
                    updateDocument(item.id, "finishing", e.target.value)
                  }
                >
                  <option value="None">No finishing - ₹0</option>
                  <option value="Single staple">Single staple - ₹0</option>
                  <option value="Three staples">Three staples - ₹5</option>
                  <option value="Soft binding">Soft binding - ₹30</option>
                  <option value="Spiral binding">Spiral binding - ₹60</option>
                </select>
              </div>

              <div className="form-field">
                <label>Printing Sides</label>

                <select
                  value={item.sides}
                  onChange={(e) =>
                    updateDocument(item.id, "sides", e.target.value)
                  }
                >
                  <option>Single-sided</option>
                  <option>Double-sided</option>
                </select>
              </div>

              <div className="form-field">
                <label>Number of Copies</label>

                <input
                  type="number"
                  min="1"
                  max="100"
                  value={item.copies}
                  onChange={(e) =>
                    updateDocument(
                      item.id,
                      "copies",
                      Math.max(1, Math.min(100, Number(e.target.value) || 1))
                    )
                  }
                />
              </div>
            </div>

            {isMixed && (
              <section
                className="selected-file"
                style={{ marginTop: "18px" }}
              >
                <h3>Smart Mixed Printing</h3>

                {!item.printablePdf && (
                  <>
                    <p>
                      First convert this document into PDF to detect
                      its total pages. This also works for PPT, DOCX,
                      Excel and image files.
                    </p>

                    <button
                      type="button"
                      className="primary-button"
                      disabled={busy}
                      onClick={() => handlePrepareMixed(item)}
                    >
                      {busy
                        ? "Preparing PDF..."
                        : "Prepare PDF for Mixed Printing"}
                    </button>
                  </>
                )}

                {item.printablePdf && item.pageCount !== null && (
                  <>
                    <p>
                      <strong>PDF ready.</strong> Total pages:{" "}
                      {item.pageCount}
                    </p>

                    <div className="form-field">
                      <label>
                        Select Colour Pages
                      </label>

                      <input
                        type="text"
                        placeholder="Example: 1, 5, 8"
                        value={item.colourPages}
                        onChange={(e) =>
                          updateDocument(
                            item.id,
                            "colourPages",
                            e.target.value
                          )
                        }
                      />

                      <p>
                        Enter PDF page numbers separated by commas.
                        {item.sides === "Double-sided"
                          ? " Selecting either page automatically selects its corresponding page on the same sheet."
                          : " Only the selected pages will be printed in Colour. All remaining pages will be printed in Black & White."}
                      </p>

                      <p>
                        At least one page must remain in each group.
                      </p>
                    </div>
                  </>
                )}
              </section>
            )}

            <button
              type="button"
              className="secondary-button"
              onClick={() => removeDocument(item.id)}
              disabled={busy}
            >
              Remove Document
            </button>
          </>
        )}

        {orderStep === "review" && (
          <div style={{ marginTop: "16px" }}>
            <p>
              <strong>Paper size:</strong> {item.paperSize}
            </p>

            <p>
              <strong>Print colour:</strong>{" "}
              {item.printColor === "Mixed"
                ? "Smart Mixed Printing"
                : item.printColor}
            </p>

            {isMixed && (
              <>
                <p>
                  <strong>Colour pages:</strong> {item.colourPages}
                </p>

                {renderMixedOutput(item)}
              </>
            )}

            <p>
              <strong>Printing sides:</strong> {item.sides}
            </p>

            <p>
              <strong>Copies:</strong> {item.copies}
            </p>

            <p>
              <strong>Finishing:</strong> {item.finishing}
            </p>
          </div>
        )}
      </article>
    );
  }

  // ==========================================
  // NEW PRINT ORDER
  // ==========================================

  function renderNewOrder() {
    let pricing = null;
    let pricingError = "";

    if (orderStep === "review") {
      try {
        pricing = getOrderPriceSummary();
      } catch (error) {
        pricingError = error.message || "Unable to calculate order price.";
      }
    }

    return (
      <section className="page-card">
        <div className="content-heading">
          <h2>Create a Print Order</h2>

          <p>
            Select documents, customize printing and review your
            order before payment.
          </p>
        </div>

        <div
          className="order-steps"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "10px",
            marginBottom: "24px",
          }}
        >
          <span className="selected-file">1. Select Documents</span>
          <span className="selected-file">2. Preview &amp; Customize</span>
          <span className="selected-file">3. Final Review</span>
          <span className="selected-file">4. Payment</span>
        </div>

        {orderStep === "select" && (
          <div className="form-field">
            <label htmlFor="print-files">
              Select Your Documents
            </label>

            <div className="upload-area">
              <span className="upload-icon">📄</span>
              <h3>Select your documents</h3>

              <p>
                PDF, Word, PowerPoint, Excel, JPG and PNG
              </p>

              <p>Maximum 10 MB per file</p>

              <input
                id="print-files"
                type="file"
                accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.jpg,.jpeg,.png"
                multiple
                onChange={handleFileChange}
                disabled={busy}
              />

              <p className="selected-file">
                {documents.length} document(s) selected
              </p>
            </div>
          </div>
        )}

        {documents.length > 0 && (
          <>
            {orderStep === "select" && (
              <div style={{ marginTop: "22px" }}>
                <h3>Selected Documents</h3>
                <p>
                  Preview your documents if you want. You can also
                  continue without previewing.
                </p>
              </div>
            )}

            {documents.map((item, index) =>
              renderDocumentCard(item, index)
            )}

            {orderStep === "select" && (
              <div style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "10px",
                marginTop: "20px",
              }}>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => {
                    setOrderStep("customize");
                    setFormMessage("");
                  }}
                >
                  Continue to Print Customization →
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={resetOrderForm}
                >
                  Clear Documents
                </button>
              </div>
            )}

            {orderStep === "customize" && (
              <>
                <div
                  className="form-field"
                  style={{ marginTop: "20px" }}
                >
                  <label htmlFor="special-instructions">
                    Special Instructions (Optional)
                  </label>

                  <textarea
                    id="special-instructions"
                    rows="4"
                    value={specialInstructions}
                    onChange={(e) =>
                      setSpecialInstructions(e.target.value)
                    }
                    placeholder="Example: Keep each set separate, staple at top-left, arrange pages..."
                  />

                  <p>
                    Extra requests are shared with the shopkeeper.
                    They do not automatically change printing settings
                    or price.
                  </p>
                </div>

                <button
                  type="button"
                  className="primary-button"
                  onClick={handleReviewOrder}
                  disabled={busy}
                >
                  {busy ? "Preparing Documents..." : "Review My Order →"}
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setOrderStep("select")}
                  style={{ marginLeft: "10px" }}
                  disabled={busy}
                >
                  Back to Documents
                </button>
              </>
            )}

            {orderStep === "review" && (
              <section
                className="order-preview"
                style={{ marginTop: "22px" }}
              >
                <h2>Final Order Review</h2>

                <p>
                  Please check your documents and printing preferences.
                </p>

                <div className="selected-file">
                  <strong>Number of documents:</strong>{" "}
                  {documents.length}
                </div>

                {specialInstructions.trim() && (
                  <div style={{ marginTop: "18px" }}>
                    <h3>Special Instructions</h3>
                    <p>{specialInstructions}</p>
                  </div>
                )}

                <section style={{ marginTop: "24px" }}>
                  <h2>Price Breakdown</h2>

                  <p>
                    Each document has its own printing and finishing
                    charges. Finishing is charged separately for each copy.
                  </p>

                  {pricingError && (
                    <p className="form-message" role="alert">
                      {pricingError}
                    </p>
                  )}

                  {pricing && (
                    <>
                      {pricing.items.map((price, index) =>
                        renderPriceBreakdown(
                          documents[index],
                          index,
                          price
                        )
                      )}

                      <div
                        className="order-preview"
                        style={{
                          marginTop: "20px",
                          padding: "22px",
                          background: "#eff6ff",
                          border: "1px solid #bfdbfe",
                        }}
                      >
                        <p style={{
                          color: "#334155",
                          marginBottom: "8px",
                        }}>
                          Total documents: {documents.length}
                        </p>

                        <h2 style={{
                          display: "flex",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: "12px",
                          color: "#1e3a8a",
                          margin: 0,
                        }}>
                          <span>Grand Total</span>
                          <span>
                            {formatRupees(pricing.grandTotal)}
                          </span>
                        </h2>
                      </div>
                    </>
                  )}
                </section>

                <p className="form-message">
                  This is a price estimate for review only. Nothing has
                  been uploaded to Supabase, no order has been submitted,
                  and no payment has been processed.
                </p>

                <button
                  type="button"
                  className="primary-button"
                  disabled={!pricing || Boolean(pricingError)}
                  onClick={() =>
                    setFormMessage(
                      "Your price estimate is ready. Secure order submission and payment integration are still being implemented."
                    )
                  }
                >
                  Continue to Payment →
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={returnToCustomization}
                  style={{ marginLeft: "10px" }}
                >
                  Edit Print Settings
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={resetOrderForm}
                  style={{ marginLeft: "10px" }}
                >
                  Cancel Order
                </button>
              </section>
            )}
          </>
        )}

        {processingMessage && (
          <p className="form-message" role="status">
            {processingMessage}
          </p>
        )}

        {formMessage && (
          <p className="form-message" role="alert">
            {formMessage}
          </p>
        )}

        {documents.length === 0 && orderStep !== "select" && (
          <button
            type="button"
            className="secondary-button"
            onClick={() => setOrderStep("select")}
          >
            Back to Document Selection
          </button>
        )}
      </section>
    );
  }

  // ==========================================
  // MY ORDERS
  // ==========================================

  function renderOrders() {
    return (
      <section className="page-card">
        <div className="content-heading">
          <h2>My Orders</h2>
          <p>
            Track your printing requests and collection status.
          </p>
        </div>

        {ordersLoading && <p>Loading your orders...</p>}

        {ordersError && (
          <p className="form-message">{ordersError}</p>
        )}

        {!ordersLoading && orders.length === 0 && (
          <div className="empty-state">
            <div>📋</div>
            <h3>No orders yet</h3>
            <p>
              Your submitted print orders will appear here.
            </p>

            <button
              className="primary-button"
              onClick={() => {
                setOrderStep("select");
                setActivePage("new-order");
              }}
            >
              Create Your First Order
            </button>
          </div>
        )}

        {!ordersLoading && orders.map((order) => (
          <article
            key={order.id}
            className="order-preview"
            style={{ marginBottom: "18px" }}
          >
            <h3>Order ID: {order.order_code}</h3>

            <p>
              <strong>Status:</strong>{" "}
              {getStatusLabel(order.status)}
            </p>

            <p>
              <strong>Date:</strong>{" "}
              {new Date(order.created_at).toLocaleString()}
            </p>

            <p>
              <strong>Documents:</strong>{" "}
              {order.order_files?.length || 0}
            </p>

            {order.order_files?.map((file) => (
              <div
                key={file.id}
                className="selected-file"
              >
                <p>
                  📄 <strong>{file.original_filename}</strong>
                </p>

                <p>
                  {file.paper_size} ·{" "}
                  {file.colour_mode === "color"
                    ? "Colour"
                    : "Black & White"}
                  {" · "}
                  {file.print_sides === "double"
                    ? "Double-sided"
                    : "Single-sided"}
                  {" · "}
                  {file.copies} copies
                </p>

                <p>
                  <strong>Conversion:</strong>{" "}
                  {file.conversion_status === "completed"
                    ? "PDF ready"
                    : file.conversion_status === "not_required"
                      ? "Original PDF"
                      : file.conversion_status || "Unknown"}
                </p>

                <div style={{
                  display: "flex",
                  gap: "10px",
                  flexWrap: "wrap",
                  marginTop: "12px",
                }}>
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => openDocumentPreview(file)}
                  >
                    👁 Preview Document
                  </button>

                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() =>
                      downloadDocument(
                        file.storage_path,
                        file.original_filename
                      )
                    }
                  >
                    ↓ Download Original
                  </button>

                  {file.converted_storage_path && (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() =>
                        downloadDocument(
                          file.converted_storage_path,
                          `${file.original_filename.replace(/\.[^.]+$/, "")}.pdf`
                        )
                      }
                    >
                      ↓ Download PDF
                    </button>
                  )}
                </div>
              </div>
            ))}
          </article>
        ))}
      </section>
    );
  }

  // ==========================================
  // PREVIEW MODAL
  // ==========================================

  function renderDocumentPreview() {
    if (!previewFile) return null;

    return (
      <div
        role="presentation"
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            closeDocumentPreview();
          }
        }}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 9999,
          background: "rgba(10, 20, 40, 0.75)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "16px",
        }}
      >
        <section
          role="dialog"
          aria-modal="true"
          aria-label="Document preview"
          style={{
            background: "#ffffff",
            width: "100%",
            maxWidth: "1050px",
            height: "90vh",
            borderRadius: "14px",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
          }}
        >
          <header style={{
            padding: "15px 20px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            borderBottom: "1px solid #e5e7eb",
          }}>
            <div style={{ minWidth: 0 }}>
              <h3 style={{ margin: 0, color: "#172554" }}>
                Document Preview
              </h3>

              <p style={{
                margin: "5px 0 0",
                color: "#64748b",
                fontSize: "13px",
                overflowWrap: "anywhere",
              }}>
                {previewFile.name}
              </p>
            </div>

            <button
              type="button"
              onClick={closeDocumentPreview}
              aria-label="Close preview"
              style={{
                border: "none",
                background: "#f1f5f9",
                borderRadius: "8px",
                padding: "9px 14px",
                fontSize: "20px",
                cursor: "pointer",
                color: "#172554",
                flexShrink: 0,
              }}
            >
              ×
            </button>
          </header>

          <div style={{
            flex: 1,
            minHeight: 0,
            background: "#e2e8f0",
            display: "flex",
            justifyContent: "center",
            alignItems: "center",
          }}>
            {previewLoading && (
              <p style={{ color: "#334155" }}>
                Preparing document preview...
              </p>
            )}

            {!previewLoading && previewError && (
              <div style={{
                padding: "25px",
                textAlign: "center",
              }}>
                <p style={{ color: "#dc2626" }}>
                  {previewError}
                </p>

                <button
                  type="button"
                  onClick={closeDocumentPreview}
                  className="secondary-button"
                >
                  Close
                </button>
              </div>
            )}

            {!previewLoading &&
              !previewError &&
              previewFile.url && (
                <iframe
                  title={`Preview of ${previewFile.name}`}
                  src={previewFile.url}
                  style={{
                    width: "100%",
                    height: "100%",
                    border: "none",
                    background: "#ffffff",
                  }}
                />
              )}
          </div>

          <footer style={{
            padding: "12px 18px",
            display: "flex",
            justifyContent: "flex-end",
            borderTop: "1px solid #e5e7eb",
            gap: "10px",
          }}>
            <button
              type="button"
              className="secondary-button"
              onClick={closeDocumentPreview}
            >
              Close Preview
            </button>
          </footer>
        </section>
      </div>
    );
  }

  // ==========================================
  // NOTIFICATIONS
  // ==========================================

  function renderNotifications() {
    return (
      <section className="page-card">
        <div className="content-heading">
          <h2>Notifications</h2>
          <p>Stay updated about your print orders.</p>
        </div>

        <div className="empty-state">
          <div>🔔</div>
          <h3>No notifications</h3>
          <p>
            Order confirmation and printing updates will appear here.
          </p>
        </div>
      </section>
    );
  }

  // ==========================================
  // PROFILE
  // ==========================================

  function renderProfile() {
    return (
      <section className="page-card">
        <div className="content-heading">
          <h2>My Profile</h2>
          <p>Your student account information.</p>
        </div>

        <div className="profile-details">
          <div className="profile-large-avatar">
            {studentName.charAt(0).toUpperCase()}
          </div>

          <div className="profile-field">
            <span>Full Name</span>
            <strong>{studentName}</strong>
          </div>

          <div className="profile-field">
            <span>Email Address</span>
            <strong>{user?.email || "Not available"}</strong>
          </div>

          <div className="profile-field">
            <span>Account Type</span>
            <strong>Student</strong>
          </div>

          <div className="profile-field">
            <span>Account ID</span>
            <strong>{user?.id || "Not available"}</strong>
          </div>
        </div>
      </section>
    );
  }

  // ==========================================
  // PAGE ROUTING
  // ==========================================

  function renderPage() {
    switch (activePage) {
      case "new-order":
        return renderNewOrder();

      case "orders":
        return renderOrders();

      case "notifications":
        return renderNotifications();

      case "profile":
        return renderProfile();

      default:
        return renderOverview();
    }
  }

  // ==========================================
  // MAIN DASHBOARD
  // ==========================================

  return (
    <main className="dashboard">
      <aside className="dashboard-sidebar">
        <div className="dashboard-brand">
          <span className="dashboard-logo">S</span>
          <span>SMART XEROX</span>
        </div>

        <p className="sidebar-label">STUDENT MENU</p>

        <nav className="dashboard-nav">
          {pages.map((page) => (
            <button
              key={page.id}
              type="button"
              className={`nav-item ${
                activePage === page.id ? "active" : ""
              }`}
              onClick={() => {
                setActivePage(page.id);
                setFormMessage("");
              }}
            >
              <span className="nav-icon">{page.icon}</span>
              {page.label}
            </button>
          ))}
        </nav>

        <button
          className="logout-button"
          onClick={onLogout}
        >
          ↪ Sign Out
        </button>
      </aside>

      <section className="dashboard-main">
        <header className="dashboard-header">
          <div>
            <p className="dashboard-label">STUDENT PORTAL</p>
            <h2>{pageTitles[activePage]}</h2>
          </div>

          <div className="student-profile">
            <div className="student-avatar">
              {studentName.charAt(0).toUpperCase()}
            </div>

            <div>
              <strong>{studentName}</strong>
              <p>{user?.email}</p>
            </div>
          </div>
        </header>

        {renderPage()}

        {renderDocumentPreview()}

        <footer className="dashboard-footer">
          SMART XEROX SHOP © 2026
        </footer>
      </section>
    </main>
  );
}

export default Dashboard;