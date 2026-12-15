
import { useEffect, useRef, useState } from "react";
import { PDFDocument } from "pdf-lib";
import { supabase, getCurrentAccessToken } from "./supabaseClient";
import { useI18n } from "./i18n";
import BillModal from "./BillModal";
import ZenvovaLogo from "./ZenvovaLogo";
import "./Dashboard.css";

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
const CONVERSION_API = `${API_BASE_URL}/convert`;
const ORDERS_API = `${API_BASE_URL}/orders`;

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

function mapFinishingToKey(label) {
  const map = {
    None: "none",
    "Single staple": "single_staple",
    "Three staples": "three_staples",
    "Soft binding": "soft_binding",
    "Spiral binding": "spiral_binding",
  };
  return map[label] || "none";
}

function calculateDocumentPrice(item, mixedOutput = null, dynamicRates = null, orderTotalPages = null) {
  const activePrint = dynamicRates?.printing || PRINT_RATES;
  const activeFinishing = dynamicRates?.finishing;
  const bulkCfg = dynamicRates?.bulk;
  const rates = activePrint[item.paperSize];

  if (!rates) {
    throw new Error("Invalid paper size.");
  }

  const copies = Number(item.copies);

  if (!Number.isInteger(copies) || copies < 1 || copies > 100) {
    throw new Error("Copies must be between 1 and 100.");
  }

  const finishingKey = mapFinishingToKey(item.finishing);
  const finishingRate = activeFinishing
    ? activeFinishing[finishingKey]
    : FINISHING_RATES[item.finishing];

  if (finishingRate === undefined) {
    throw new Error("Invalid finishing option.");
  }

  const isDouble = item.sides === "Double-sided";
  const bulkThreshold = Number(bulkCfg?.threshold_pages || 100);
  const effectiveTotalPages = orderTotalPages !== null ? orderTotalPages : Number(item.pageCount || 0) * copies;
  const bulkActive = Boolean(bulkCfg && effectiveTotalPages > bulkThreshold);

  function calculateGroup(pageCount, mode) {
    if (!Number.isInteger(pageCount) || pageCount < 0) {
      throw new Error("Invalid page count.");
    }

    let singleRupees = rates[mode].single;
    let doubleRupees = rates[mode].double;
    if (mode === "bw" && bulkActive) {
      const bulkBw = bulkCfg?.[item.paperSize]?.bw;
      if (bulkBw && bulkBw.single !== undefined && bulkBw.double !== undefined) {
        singleRupees = bulkBw.single;
        doubleRupees = bulkBw.double;
      }
    }

    const singleRatePaise = rupeesToPaise(singleRupees);

    if (!isDouble) {
      return pageCount * singleRatePaise;
    }

    const doubleRatePaise = rupeesToPaise(doubleRupees);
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

  return {
    printingPerCopy: paiseToRupees(printingPerCopyPaise),
    printingTotal: paiseToRupees(printingTotalPaise),
    finishingRate: paiseToRupees(finishingRatePaise),
    finishingTotal: paiseToRupees(finishingTotalPaise),
    copies,
    total: paiseToRupees(totalPaise),
    totalPaise,
    bulkActive,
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

const PRESETS_STORAGE_KEY = "zenvova_print_presets_v1";

function loadSavedPrintPresets() {
  try {
    const raw = window.localStorage.getItem(PRESETS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    // ignore storage errors
  }
  return [
    { id: "preset-a4-bw-double", name: "A4 B&W Double", paperSize: "A4", printColor: "Black & White", sides: "Double-sided", finishing: "Single staple", copies: 1 },
    { id: "preset-a4-bw-single", name: "A4 B&W Single", paperSize: "A4", printColor: "Black & White", sides: "Single-sided", finishing: "None", copies: 1 },
  ];
}

function parseSelectedPagesExprClient(expr, totalPages) {
  const cleaned = String(expr || "").trim();
  if (!cleaned) return null;
  const parts = cleaned.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const seen = new Set();
  const ordered = [];
  for (const part of parts) {
    if (/^\d+$/.test(part)) {
      const p = Number(part);
      if (p < 1 || p > totalPages) {
        throw new Error(`Page ${p} is out of range (1–${totalPages}).`);
      }
      if (seen.has(p)) {
        throw new Error(`Duplicate page ${p} is not allowed.`);
      }
      seen.add(p);
      ordered.push(p);
    } else if (/^(\d+)\s*-\s*(\d+)$/.test(part)) {
      const [, sRaw, eRaw] = part.match(/^(\d+)\s*-\s*(\d+)$/);
      const start = Number(sRaw);
      const end = Number(eRaw);
      if (start < 1 || end > totalPages || start > end) {
        throw new Error(`Invalid page range "${part}" for ${totalPages}-page PDF.`);
      }
      for (let p = start; p <= end; p += 1) {
        if (seen.has(p)) {
          throw new Error(`Duplicate page ${p} is not allowed.`);
        }
        seen.add(p);
        ordered.push(p);
      }
    } else {
      throw new Error(`Invalid page selection token "${part}". Use e.g. 1-3, 6, 9-12.`);
    }
  }
  if (!ordered.length) throw new Error("Select at least one valid page.");
  return ordered;
}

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
  const { t, normalizeStatus, translateStatus } = useI18n();
  const [shopOpen, setShopOpen] = useState(true);
  const [activeRates, setActiveRates] = useState({ printing: PRINT_RATES, finishing: { none: 0, single_staple: 0, three_staples: 5, soft_binding: 30, spiral_binding: 60 } });
  const [paymentConfig, setPaymentConfig] = useState({ real_payment_enabled: true, test_mode_available: false, pay_at_shop_enabled: false });
  const [activeBill, setActiveBill] = useState(null);
  const [currentOrderBill, setCurrentOrderBill] = useState(null);
  const [walletTransactions, setWalletTransactions] = useState([]);
  const [walletTxLoading, setWalletTxLoading] = useState(false);
  const [addMoneyOpen, setAddMoneyOpen] = useState(false);
  const [addMoneyAmount, setAddMoneyAmount] = useState("100");
  const [addMoneyMethod, setAddMoneyMethod] = useState("razorpay_qr");
  const [addMoneyStatus, setAddMoneyStatus] = useState("idle");
  const [addMoneyMessage, setAddMoneyMessage] = useState("");
  const [addMoneyBusy, setAddMoneyBusy] = useState(false);
  const [addMoneyQr, setAddMoneyQr] = useState(null);
  const [addMoneyAttemptKey, setAddMoneyAttemptKey] = useState("");


  const [activePage, setActivePage] = useState("overview");

  const [documents, setDocuments] = useState([]);
  const [orders, setOrders] = useState([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState("");
  const [notifications, setNotifications] = useState([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);

  const [busy, setBusy] = useState(false);
  const [processingMessage, setProcessingMessage] = useState("");
  const [formMessage, setFormMessage] = useState("");

  const [orderStep, setOrderStep] = useState("select");
  const [submittedOrder, setSubmittedOrder] = useState(null);
  const [specialInstructions, setSpecialInstructions] = useState("");

  const [paymentMethod, setPaymentMethod] = useState("checkout");
  const [paymentStatus, setPaymentStatus] = useState("idle");
  const [walletBalancePaise, setWalletBalancePaise] = useState(null);
  const [collectionOtp, setCollectionOtp] = useState(null);
  const [orderOtps, setOrderOtps] = useState({});
  const [otpBusyOrderId, setOtpBusyOrderId] = useState(null);
  const [orderPaymentModalOpen, setOrderPaymentModalOpen] = useState(false);
  const [recentPaymentAlert, setRecentPaymentAlert] = useState(null);
  const [paymentMessage, setPaymentMessage] = useState("");
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [checkoutSessionCreated, setCheckoutSessionCreated] = useState(false);
  const [qrPayment, setQrPayment] = useState(null);

  const [mixedOutputs, setMixedOutputs] = useState({});

  const [previewFile, setPreviewFile] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [queueSummary, setQueueSummary] = useState({
    active_queue_count: 0,
    confirmed_count: 0,
    printing_count: 0,
    rush_hour: false,
    estimated_wait_minutes: 0,
    my_active_orders: [],
  });
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [pwaInstallPrompt, setPwaInstallPrompt] = useState(null);
  const [pushPermission, setPushPermission] = useState(
    typeof Notification !== "undefined" ? Notification.permission : "unsupported"
  );
  const [notificationPopup, setNotificationPopup] = useState(null);
  const [savedPresets, setSavedPresets] = useState(loadSavedPrintPresets);
  const seenNotifIdsRef = useRef(new Set());
  const notifsInitializedRef = useRef(false);

  const studentName =
    user?.user_metadata?.full_name ||
    user?.email?.split("@")[0] ||
    "Student";

  const unreadNotificationsCount = notifications.filter((n) => !n.is_read).length;

  const pages = [
    { id: "overview", label: t("navOverview"), icon: "▦" },
    { id: "new-order", label: t("navNewOrder"), icon: "▤" },
    { id: "orders", label: t("navMyOrders"), icon: "▣" },
    {
      id: "notifications",
      label:
        unreadNotificationsCount > 0
          ? `${t("navNotifications")} (${unreadNotificationsCount})`
          : t("navNotifications"),
      icon: "♧",
    },
    { id: "profile", label: t("navProfileStudent"), icon: "◉" },
    { id: "help", label: t("navHelpSupport"), icon: "?" },
  ];

  const pageTitles = {
    overview: t("studentDashboardTitle"),
    "new-order": t("navNewOrder"),
    orders: t("navMyOrders"),
    notifications: t("navNotifications"),
    profile: t("navProfileStudent"),
    help: t("navHelpSupport"),
  };

  async function loadShopAndPricingAndConfig() {
    try {
      const token = await getCurrentAccessToken().catch(() => null);
      const [shopRes, pricingRes, configRes, queueRes] = await Promise.all([
        fetch(`${API_BASE_URL}/shop/status`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${API_BASE_URL}/pricing`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${API_BASE_URL}/payment/config`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        token
          ? fetch(`${API_BASE_URL}/student/queue-summary`, {
              headers: { Authorization: `Bearer ${token}` },
            }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (shopRes && typeof shopRes.is_open === "boolean") {
        setShopOpen(shopRes.is_open);
      }
      if (pricingRes?.rates) {
        setActiveRates(pricingRes.rates);
      }
      if (configRes) {
        setPaymentConfig(configRes);
      }
      if (queueRes && typeof queueRes.active_queue_count === "number") {
        setQueueSummary(queueRes);
      }
    } catch {
      // keep existing fallback state cleanly
    }
  }

  async function loadNotifications(silent = true) {
    if (!user?.id) return;
    if (!silent) setNotificationsLoading(true);
    try {
      const token = await getCurrentAccessToken().catch(() => null);
      if (!token) return;
      const res = await fetch(`${API_BASE_URL}/student/notifications`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const body = await res.json().catch(() => ({}));
      if (Array.isArray(body.notifications)) {
        const list = body.notifications;
        if (!notifsInitializedRef.current) {
          list.forEach((n) => seenNotifIdsRef.current.add(n.id));
          notifsInitializedRef.current = true;
        } else {
          const freshUnread = list.find(
            (n) => !n.is_read && !seenNotifIdsRef.current.has(n.id)
          );
          list.forEach((n) => seenNotifIdsRef.current.add(n.id));
          if (freshUnread) {
            setNotificationPopup(freshUnread);
            if (typeof Notification !== "undefined" && Notification.permission === "granted") {
              try {
                new Notification(freshUnread.title || "ZENVOVA Order Update", {
                  body: freshUnread.message || "",
                  icon: "/icon-192x192.png",
                });
              } catch {
                // ignore push errors
              }
            }
          }
        }
        setNotifications(list);
      }
    } catch {
      // keep existing notifications on transient network error
    } finally {
      if (!silent) setNotificationsLoading(false);
    }
  }

  async function handleEnablePushNotifications() {
    if (typeof Notification === "undefined") {
      setPushPermission("unsupported");
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      setPushPermission(perm);
    } catch {
      setPushPermission(Notification.permission);
    }
  }

  async function handleInstallPwaClick() {
    if (!pwaInstallPrompt) return;
    try {
      await pwaInstallPrompt.prompt();
      await pwaInstallPrompt.userChoice;
    } catch {
      // ignore cancelled prompt
    } finally {
      setPwaInstallPrompt(null);
    }
  }

  async function markNotificationRead(notificationId) {
    try {
      const token = await getCurrentAccessToken().catch(() => null);
      if (!token) return;
      const res = await fetch(`${API_BASE_URL}/student/notifications/${notificationId}/read`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        setNotifications((prev) =>
          prev.map((n) => (n.id === notificationId ? { ...n, is_read: true } : n))
        );
      }
    } catch {
      // ignore transient error
    }
  }

  // ==========================================
  // LOAD ORDERS
  // ==========================================

  async function loadOrders() {
    if (!user?.id) return;

    setOrdersLoading(true);
    setOrdersError("");

    let { data, error } = await supabase
      .from("orders")
      .select(`
        id,
        order_code,
        status,
        payment_status,
        payment_method,
        is_simulated,
        amount_paise,
        bill_number,
        otp_verified_at,
        razorpay_payment_id,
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
          converted_storage_path,
          colour_storage_path
        )
      `)
      .order("created_at", { ascending: false });

    if (error) {
      const fallback = await supabase
        .from("orders")
        .select(`
          id,
          order_code,
          status,
          payment_status,
          amount_paise,
          razorpay_payment_id,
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
      data = fallback.data;
      error = fallback.error;
    }

    if (error) {
      setOrdersError(error.message);
    } else {
      setOrders(data || []);
    }

    setOrdersLoading(false);
  }

  useEffect(() => {
    loadOrders();
    loadNotifications(false);
    loadWalletBalance();
    loadWalletTransactions();
    loadShopAndPricingAndConfig();

    const channel = supabase
      .channel(`xenova-student-${user?.id || "anon"}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, () => {
        loadOrders();
        loadNotifications();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "notifications" }, () => {
        loadNotifications();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "shop_settings" }, () => {
        loadShopAndPricingAndConfig();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "pricing_config" }, () => {
        loadShopAndPricingAndConfig();
      })
      .subscribe();

    const onFocus = () => {
      loadOrders();
      loadNotifications();
      loadShopAndPricingAndConfig();
    };
    window.addEventListener("focus", onFocus);

    const pollTimer = window.setInterval(() => {
      loadOrders();
      loadNotifications();
      loadShopAndPricingAndConfig();
    }, 10000);

    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(pollTimer);
      supabase.removeChannel(channel);
    };
  }, [user?.id]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    const onBeforeInstall = (e) => {
      e.preventDefault();
      setPwaInstallPrompt(e);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
    };
  }, []);

  useEffect(() => {
    if (orderStep === "submitted" && submittedOrder?.id) {
      loadShopAndPricingAndConfig();
    }
  }, [orderStep, submittedOrder?.id]);

  // ==========================================
  // PREPARE A PDF FOR ANY SUPPORTED DOCUMENT
  // ==========================================

  async function preparePrintablePdf(item) {
    if (item.printablePdf && item.pageCount !== null && item.basePrintablePdf) {
      return {
        pdf: item.printablePdf,
        pageCount: item.pageCount,
        basePdf: item.basePrintablePdf,
        basePageCount: item.basePageCount ?? item.pageCount,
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
              basePrintablePdf: documentItem.basePrintablePdf || pdfBlob,
              basePageCount: documentItem.basePageCount ?? pageCount,
              printablePdf: pdfBlob,
              pageCount,
            }
          : documentItem
      )
    );

    return {
      pdf: pdfBlob,
      pageCount,
      basePdf: pdfBlob,
      basePageCount: pageCount,
    };
  }

  async function applyPdfOptionsForItem(item, overrides = {}) {
    const merged = { ...item, ...overrides };
    const selectedPages = String(merged.selectedPages || "").trim();
    const reversePages = merged.sides === "Double-sided" ? String(merged.reversePages || "").trim() : "";
    const addBlank = Boolean(merged.addBlankBackPage);
    const consistentBorder = Boolean(merged.consistentBorder);

    const prepared = await preparePrintablePdf(merged);
    const sourceBasePdf = prepared.basePdf || prepared.pdf;
    const basePageCount = prepared.basePageCount ?? prepared.pageCount;

    if (!selectedPages && !reversePages && !addBlank && !consistentBorder) {
      setDocuments((prev) =>
        prev.map((d) =>
          d.id === merged.id
            ? {
                ...d,
                ...overrides,
                basePrintablePdf: sourceBasePdf,
                basePageCount,
                printablePdf: sourceBasePdf,
                pageCount: basePageCount,
                transformApplied: false,
                pdfTransformSummary: null,
              }
            : d
        )
      );
      setMixedOutputs((prev) => {
        const next = { ...prev };
        delete next[merged.id];
        return next;
      });
      return {
        pdf: sourceBasePdf,
        pageCount: basePageCount,
        basePdf: sourceBasePdf,
        basePageCount,
        transformApplied: false,
        pdfTransformSummary: null,
      };
    }

    if (selectedPages) {
      parseSelectedPagesExprClient(selectedPages, basePageCount);
    }

    const token = await getStudentAccessToken();
    const fd = new FormData();
    fd.append("file", sourceBasePdf, `${merged.file.name.replace(/\.[^.]+$/, "")}.pdf`);
    fd.append("selected_pages", selectedPages);
    fd.append("reverse_pages", reversePages);
    fd.append("add_blank_after_page_one", String(addBlank));
    fd.append("consistent_border", String(consistentBorder));

    const res = await fetch(`${API_BASE_URL}/pdf/process-pages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: fd,
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData?.detail || "Unable to apply PDF page & border options.");
    }
    const transformedBlob = new Blob([await res.arrayBuffer()], { type: "application/pdf" });
    let summary = null;
    try {
      summary = JSON.parse(res.headers.get("X-Border-Info") || "null");
    } catch {
      summary = null;
    }
    const finalCount = summary?.final_page_count || (await getPdfPageCount(transformedBlob));

    setDocuments((prev) =>
      prev.map((d) =>
        d.id === merged.id
          ? {
              ...d,
              ...overrides,
              basePrintablePdf: sourceBasePdf,
              basePageCount,
              printablePdf: transformedBlob,
              pageCount: finalCount,
              transformApplied: true,
              pdfTransformSummary: summary,
            }
          : d
      )
    );
    setMixedOutputs((prev) => {
      const next = { ...prev };
      delete next[merged.id];
      return next;
    });
    return {
      pdf: transformedBlob,
      pageCount: finalCount,
      basePdf: sourceBasePdf,
      basePageCount,
      transformApplied: true,
      pdfTransformSummary: summary,
    };
  }

  async function handleApplyDocumentOptions(item, overrides = {}) {
    if (busy) return;
    setBusy(true);
    setFormMessage("");
    setProcessingMessage(t("blankBackPreparing"));
    try {
      const res = await applyPdfOptionsForItem(item, overrides);
      setFormMessage(
        `${item.file.name}: ${res.pageCount} ${t("pagesLabel")}`
      );
    } catch (err) {
      setFormMessage(err?.message || "Unable to apply PDF settings.");
    } finally {
      setBusy(false);
      setProcessingMessage("");
    }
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
        basePrintablePdf: printablePdf,
        basePageCount: pageCount,
        printablePdf,
        pageCount,
        colourPages: "",
        selectedPages: "",
        reversePages: "",
        addBlankBackPage: false,
        consistentBorder: false,
        transformApplied: false,
        pdfTransformSummary: null,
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
      field === "sides" ||
      field === "selectedPages" ||
      field === "reversePages" ||
      field === "addBlankBackPage" ||
      field === "consistentBorder"
    ) {
      setMixedOutputs((previous) => {
        const updated = { ...previous };
        delete updated[documentId];
        return updated;
      });
    }
    if (
      field === "selectedPages" ||
      field === "reversePages" ||
      field === "addBlankBackPage" ||
      field === "consistentBorder"
    ) {
      setDocuments((previous) =>
        previous.map((item) =>
          item.id === documentId
            ? { ...item, transformApplied: false }
            : item
        )
      );
    }
  }

  function applyPresetToAllDocuments(preset) {
    setDocuments((prev) =>
      prev.map((doc) => ({
        ...doc,
        paperSize: preset.paperSize || doc.paperSize,
        printColor: preset.printColor || doc.printColor,
        sides: preset.sides || doc.sides,
        finishing: preset.finishing || doc.finishing,
        copies: Number(preset.copies || 1),
      }))
    );
    setMixedOutputs({});
  }

  function saveCurrentPreset(sampleItem) {
    if (!sampleItem) return;
    const label = `${sampleItem.paperSize} ${sampleItem.printColor === "Black & White" ? "B&W" : sampleItem.printColor} ${sampleItem.sides === "Double-sided" ? "Double" : "Single"}`;
    const newPreset = {
      id: `preset-${Date.now()}`,
      name: label,
      paperSize: sampleItem.paperSize,
      printColor: sampleItem.printColor,
      sides: sampleItem.sides,
      finishing: sampleItem.finishing,
      copies: Number(sampleItem.copies || 1),
    };
    const next = [newPreset, ...savedPresets.filter((p) => p.name !== label)].slice(0, 6);
    setSavedPresets(next);
    try {
      window.localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  }

  function handleReorderSettings(order) {
    const firstFile = order?.order_files?.[0];
    resetOrderForm();
    if (firstFile) {
      const preset = {
        paperSize: firstFile.paper_size || "A4",
        printColor: firstFile.colour_mode === "color" ? "Colour" : firstFile.colour_mode === "mixed" ? "Mixed" : "Black & White",
        sides: firstFile.print_sides === "double" ? "Double-sided" : "Single-sided",
        finishing:
          {
            none: "None",
            single_staple: "Single staple",
            three_staples: "Three staples",
            soft_binding: "Soft binding",
            spiral_binding: "Spiral binding",
          }[firstFile.finishing] || "None",
        copies: Number(firstFile.copies || 1),
      };
      const next = [{ id: "preset-last-order", name: `Order ${order.order_code}`, ...preset }, ...savedPresets.filter((p) => p.id !== "preset-last-order")].slice(0, 6);
      setSavedPresets(next);
      try {
        window.localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      if (order.special_instructions) {
        setSpecialInstructions(order.special_instructions);
      }
    }
    setActivePage("new-order");
    setFormMessage(`Preset loaded from order ${order.order_code}. Select your document(s) to apply.`);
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
    setSubmittedOrder(null);
    setSpecialInstructions("");
    setPaymentMethod("checkout");
    setPaymentStatus("idle");
    setCollectionOtp(null);
    setCurrentOrderBill(null);
    setPaymentMessage("");
    setPaymentBusy(false);
    setCheckoutSessionCreated(false);
    setQrPayment(null);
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
        // Prepare every document and apply any page/blank-page/border transformations before pricing.
        const needsTransform =
          Boolean(String(item.selectedPages || "").trim()) ||
          Boolean(item.sides === "Double-sided" && String(item.reversePages || "").trim()) ||
          Boolean(item.addBlankBackPage) ||
          Boolean(item.consistentBorder);

        const prepared =
          needsTransform || (item.transformApplied && !needsTransform)
            ? await applyPdfOptionsForItem(item)
            : await preparePrintablePdf(item);

        const preparedItem = {
          ...item,
          basePrintablePdf: prepared.basePdf || item.basePrintablePdf || prepared.pdf,
          basePageCount: prepared.basePageCount ?? item.basePageCount ?? prepared.pageCount,
          printablePdf: prepared.pdf,
          pageCount: prepared.pageCount,
          transformApplied: Boolean(prepared.transformApplied),
          pdfTransformSummary: prepared.pdfTransformSummary || item.pdfTransformSummary || null,
        };

        preparedDocuments.push(preparedItem);

        if (preparedItem.printColor !== "Mixed") {
          continue;
        }

        const colourPages = parseColourPages(
          preparedItem.colourPages,
          prepared.pageCount,
          preparedItem.sides
        );

        if (colourPages.length >= prepared.pageCount) {
          throw new Error(
            `${preparedItem.file.name}: Keep at least one page for B&W printing.`
          );
        }

        setProcessingMessage(
          `Separating Colour and B&W pages in ${preparedItem.file.name}...`
        );

        generatedOutputs[preparedItem.id] = await generateMixedPDFs(
          prepared.pdf,
          preparedItem.file.name,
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

  // ==========================================
  // SUBMIT ORDER TO BACKEND
  // ==========================================

  async function handleSubmitOrder() {
    if (busy) return;

    setFormMessage("");

    if (!documents.length) {
      setFormMessage("Please select at least one document.");
      return;
    }

    setBusy(true);
    setProcessingMessage("Submitting your print order...");

    try {
      // 1. Get the authenticated student's access token.
      const { data: sessionData, error: sessionError } =
        await supabase.auth.getSession();

      const accessToken = sessionData?.session?.access_token;

      if (sessionError || !accessToken) {
        throw new Error(
          "Your session has expired. Please sign in again."
        );
      }

      // 2. Prepare multipart form data.
      const formData = new FormData();
      const metadataDocuments = [];
      let fileIndex = 0;

      for (const item of documents) {
        if (!item.printablePdf || !item.pageCount) {
          throw new Error(
            `${item.file.name}: Printable PDF is not ready. Please review your order again.`
          );
        }

        const commonMetadata = {
          filename: item.file.name,
          paper_size: item.paperSize,
          print_color: item.printColor,
          sides: item.sides,
          finishing: item.finishing,
          copies: Number(item.copies),
          add_blank_back_page: item.sides === "Double-sided" ? Boolean(item.addBlankBackPage) : false,
          add_blank_page: item.sides !== "Double-sided" ? Boolean(item.addBlankBackPage) : false,
          blank_back_applied: Boolean(item.transformApplied && item.addBlankBackPage),
          transform_applied: Boolean(item.transformApplied),
          selected_pages: String(item.selectedPages || "").trim(),
          reverse_pages: item.sides === "Double-sided" ? String(item.reversePages || "").trim() : "",
          consistent_border: Boolean(item.consistentBorder),
        };

        if (item.printColor === "Mixed") {
          const mixed = mixedOutputs[item.id];

          if (!mixed?.bwBlob || !mixed?.colourBlob) {
            throw new Error(
              `${item.file.name}: Mixed Printing PDFs are missing. Please review your order again.`
            );
          }

          const bwFileIndex = fileIndex++;

          formData.append(
            "files",
            mixed.bwBlob,
            mixed.bwFilename
          );

          const colourFileIndex = fileIndex++;

          formData.append(
            "files",
            mixed.colourBlob,
            mixed.colourFilename
          );

          metadataDocuments.push({
            ...commonMetadata,
            bw_file_index: bwFileIndex,
            colour_file_index: colourFileIndex,
            assembly_sequence: mixed.assemblySequence,
          });
        } else {
          const currentFileIndex = fileIndex++;

          const baseName = item.file.name.replace(/\.[^.]+$/, "");

          formData.append(
            "files",
            item.printablePdf,
            `${baseName}.pdf`
          );

          metadataDocuments.push({
            ...commonMetadata,
            file_index: currentFileIndex,
          });
        }
      }

      // 3. Add document settings and special instructions.
      const metadata = {
        documents: metadataDocuments,
        special_instructions: specialInstructions.trim(),
      };

      formData.append("metadata", JSON.stringify(metadata));

      // 4. Send the order to FastAPI.
      const response = await fetch(ORDERS_API, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        body: formData,
      });

      let result;

      try {
        result = await response.json();
      } catch {
        throw new Error(
          "The server returned an invalid response."
        );
      }

      if (!response.ok || !result.success) {
        const detail = result?.detail;

        throw new Error(
          typeof detail === "string"
            ? detail
            : "Unable to submit your print order."
        );
      }

      if (!result.order?.id || !result.order?.order_code) {
        throw new Error(
          "The server response did not contain valid order details."
        );
      }

      // 5. Save the successful order response.
      setSubmittedOrder(result.order);
      setOrderStep("submitted");
      setPaymentMethod("checkout");
      setPaymentStatus("idle");
      setCheckoutSessionCreated(false);
      setPaymentMessage("Choose Razorpay Checkout or a dynamic UPI QR code to pay.");
      setQrPayment(null);

      setFormMessage(
        "Your print order was submitted. Complete payment to confirm it."
      );

      // 6. Refresh the student's order history and payment availability config.
      await Promise.all([loadOrders(), loadShopAndPricingAndConfig()]);

      window.scrollTo({
        top: 0,
        behavior: "smooth",
      });
    } catch (error) {
      console.error("Order submission error:", error);

      setFormMessage(
        error.message || "Unable to submit your print order."
      );
    } finally {
      setBusy(false);
      setProcessingMessage("");
    }
  }

  // ==========================================
  // RAZORPAY PAYMENT HELPERS
  // ==========================================

  async function getStudentAccessToken() {
    const { data, error } = await supabase.auth.getSession();
    const token = data?.session?.access_token;

    if (error || !token) {
      throw new Error("Your session has expired. Please sign in again.");
    }

    return token;
  }

  async function paymentApi(path, body) {
    const token = await getStudentAccessToken();
    const response = await fetch(`${API_BASE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });

    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error("The payment server returned an invalid response.");
    }

    if (!response.ok || !result?.success) {
      throw new Error(
        typeof result?.detail === "string"
          ? result.detail
          : result?.message || "The payment request could not be completed."
      );
    }

    return result;
  }

  function loadRazorpayCheckout() {
    return new Promise((resolve, reject) => {
      if (window.Razorpay) {
        resolve(true);
        return;
      }

      const existingScript = document.querySelector(
        'script[src="https://checkout.razorpay.com/v1/checkout.js"]'
      );

      if (existingScript) {
        existingScript.addEventListener("load", () => resolve(true), { once: true });
        existingScript.addEventListener("error", () => reject(new Error("Unable to load Razorpay Checkout.")), { once: true });
        return;
      }

      const script = document.createElement("script");
      script.src = "https://checkout.razorpay.com/v1/checkout.js";
      script.async = true;
      script.onload = () => resolve(true);
      script.onerror = () => reject(new Error("Unable to load Razorpay Checkout. Check your internet connection."));
      document.body.appendChild(script);
    });
  }

  async function loadWalletBalance() {
    try {
      const token = await getStudentAccessToken();
      if (!token) return;
      const response = await fetch(`${API_BASE_URL}/wallet`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result?.wallet) {
        setWalletBalancePaise(result.wallet.balance_paise ?? 0);
      }
    } catch {
      // Ignore silent wallet refresh errors
    }
  }

  async function loadWalletTransactions(showLoader = false) {
    if (!user?.id) return;
    if (showLoader) setWalletTxLoading(true);
    try {
      const token = await getStudentAccessToken();
      if (!token) return;
      const response = await fetch(`${API_BASE_URL}/wallet/transactions`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && Array.isArray(result?.transactions)) {
        setWalletTransactions(result.transactions);
      }
    } catch {
      // Keep existing transaction list on transient failure
    } finally {
      if (showLoader) setWalletTxLoading(false);
    }
  }

  function makeTopupKey() {
    return typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function openAddMoneyModal() {
    loadShopAndPricingAndConfig();
    loadWalletBalance();
    setAddMoneyMethod((cur) => (!paymentConfig?.test_mode_available && cur === "test_mode" ? "razorpay_qr" : cur));
    setAddMoneyStatus("idle");
    setAddMoneyMessage("");
    setAddMoneyQr(null);
    setAddMoneyBusy(false);
    setAddMoneyAttemptKey(makeTopupKey());
    setAddMoneyOpen(true);
  }

  function closeAddMoneyModal() {
    if (addMoneyBusy || addMoneyStatus === "verifying") return;
    setAddMoneyOpen(false);
    setAddMoneyQr(null);
    setAddMoneyStatus("idle");
    setAddMoneyMessage("");
  }

  function parseValidTopupPaise() {
    const num = Number(String(addMoneyAmount).trim());
    if (!Number.isFinite(num) || num < 1 || num > 10000) {
      return null;
    }
    const paise = Math.round((num + Number.EPSILON) * 100);
    if (paise < 100 || paise > 1000000) return null;
    return paise;
  }

  async function finishWalletCreditUI(result, isSimulatedCredit) {
    if (result?.wallet && typeof result.wallet.balance_paise === "number") {
      setWalletBalancePaise(result.wallet.balance_paise);
    } else {
      await loadWalletBalance();
    }
    await loadWalletTransactions();
    setAddMoneyQr(null);
    setAddMoneyStatus(isSimulatedCredit ? "simulated" : "success");
    setAddMoneyMessage(result?.message || t("topupSuccessCreditMsg"));
    setAddMoneyAttemptKey(makeTopupKey());
  }

  async function handleConfirmAddMoney(event) {
    if (event) event.preventDefault();
    if (addMoneyBusy || addMoneyStatus === "verifying" || addMoneyStatus === "checkout_open") return;

    const amountPaise = parseValidTopupPaise();
    if (!amountPaise) {
      setAddMoneyStatus("failed");
      setAddMoneyMessage(t("invalidTopupAmountMsg"));
      return;
    }

    const idemKey = addMoneyAttemptKey || makeTopupKey();
    if (!addMoneyAttemptKey) setAddMoneyAttemptKey(idemKey);

    setAddMoneyBusy(true);
    setAddMoneyStatus("pending");
    setAddMoneyMessage("");

    try {
      if (addMoneyMethod === "test_mode") {
        if (!paymentConfig?.test_mode_available) {
          throw new Error(t("testModeUnavailableHint"));
        }
        const res = await paymentApi("/wallet/topup/test-mode", {
          amount_paise: amountPaise,
          idempotency_key: idemKey,
        });
        await finishWalletCreditUI(res, true);
      } else if (addMoneyMethod === "razorpay_qr") {
        const qrRes = await paymentApi("/wallet/topup/create-qr", {
          amount_paise: amountPaise,
          idempotency_key: idemKey,
        });
        setAddMoneyQr(qrRes);
        setAddMoneyStatus("qr_waiting");
        setAddMoneyMessage(t("scanWalletQrHint"));
      } else if (addMoneyMethod === "razorpay_checkout") {
        const orderRes = await paymentApi("/wallet/topup/create-order", {
          amount_paise: amountPaise,
          idempotency_key: idemKey,
        });
        await loadRazorpayCheckout();
        if (!window.Razorpay) {
          throw new Error("Razorpay Checkout did not load correctly.");
        }
        setAddMoneyStatus("checkout_open");
        const rzp = new window.Razorpay({
          key: orderRes.key_id,
          amount: orderRes.amount,
          currency: orderRes.currency || "INR",
          name: "ZENVOVA Smart Xerox Shop",
          description: "ZENVOVA Wallet Add Money",
          order_id: orderRes.razorpay_order_id,
          prefill: {
            name: studentName,
            email: user?.email || "",
          },
          theme: { color: "#2C3540" },
          handler: async (rzpResponse) => {
            setAddMoneyStatus("verifying");
            setAddMoneyMessage(t("confirmingPaymentBtn"));
            try {
              const verifyRes = await paymentApi("/wallet/topup/verify", {
                razorpay_order_id: rzpResponse.razorpay_order_id,
                razorpay_payment_id: rzpResponse.razorpay_payment_id,
                razorpay_signature: rzpResponse.razorpay_signature,
              });
              await finishWalletCreditUI(verifyRes, false);
            } catch (verifyErr) {
              setAddMoneyStatus("failed");
              setAddMoneyMessage(verifyErr.message || "Razorpay signature verification failed.");
            }
          },
          modal: {
            ondismiss: () => {
              setAddMoneyStatus((cur) => {
                if (cur === "success" || cur === "verifying") return cur;
                setAddMoneyMessage("Checkout closed before payment verification.");
                return "idle";
              });
            },
          },
        });
        rzp.on("payment.failed", (evt) => {
          setAddMoneyStatus("failed");
          setAddMoneyMessage(evt?.error?.description || "Payment was not completed.");
        });
        rzp.open();
      }
    } catch (err) {
      setAddMoneyStatus("failed");
      setAddMoneyMessage(err.message || "Unable to complete Add Money request.");
    } finally {
      setAddMoneyBusy(false);
    }
  }

  async function handleCheckWalletQr() {
    if (!addMoneyQr?.qr_code_id || addMoneyBusy) return;
    setAddMoneyBusy(true);
    try {
      const res = await paymentApi("/wallet/topup/check-qr", {
        qr_code_id: addMoneyQr.qr_code_id,
      });
      if (res.credited) {
        await finishWalletCreditUI(res, false);
      } else if (res.status === "expired" || res.status === "closed") {
        setAddMoneyQr(null);
        setAddMoneyStatus("failed");
        setAddMoneyMessage(res.message || "QR expired or closed without verified payment.");
      } else {
        setAddMoneyMessage(res.message || t("scanWalletQrHint"));
      }
    } catch (err) {
      setAddMoneyStatus("failed");
      setAddMoneyMessage(err.message || "Unable to verify QR payment.");
    } finally {
      setAddMoneyBusy(false);
    }
  }

  async function handleCloseWalletQr() {
    if (!addMoneyQr?.qr_code_id || addMoneyBusy) return;
    setAddMoneyBusy(true);
    try {
      await paymentApi("/wallet/topup/close-qr", { qr_code_id: addMoneyQr.qr_code_id });
      setAddMoneyQr(null);
      setAddMoneyStatus("idle");
      setAddMoneyMessage("");
      setAddMoneyAttemptKey(makeTopupKey());
    } catch (err) {
      setAddMoneyMessage(err.message || "Unable to close QR.");
    } finally {
      setAddMoneyBusy(false);
    }
  }

  useEffect(() => {
    if (!addMoneyOpen || !addMoneyQr?.qr_code_id || addMoneyStatus !== "qr_waiting") {
      return undefined;
    }
    let stopped = false;
    let polling = false;
    const pollQr = async () => {
      if (stopped || polling) return;
      polling = true;
      try {
        const res = await paymentApi("/wallet/topup/check-qr", {
          qr_code_id: addMoneyQr.qr_code_id,
        });
        if (stopped) return;
        if (res.credited) {
          await finishWalletCreditUI(res, false);
        } else if (res.status === "expired" || res.status === "closed") {
          setAddMoneyQr(null);
          setAddMoneyStatus("failed");
          setAddMoneyMessage(res.message || "QR expired or closed without verified payment.");
        }
      } catch {
        // Keep polling gently
      } finally {
        polling = false;
      }
    };
    const timer = window.setInterval(pollQr, 4000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [addMoneyOpen, addMoneyQr?.qr_code_id, addMoneyStatus]);

  async function markPaymentSuccessful(orderDetails, message, otpCode = null, billPayload = null, isSimulated = false) {
    setPaymentStatus(isSimulated ? "simulated" : "paid");
    setPaymentMessage(message || t("paymentSuccessSub"));
    const targetId = orderDetails?.id || submittedOrder?.id;
    const targetCode = orderDetails?.order_code || submittedOrder?.order_code || "";
    if (otpCode) {
      setCollectionOtp(otpCode);
      if (targetId) {
        setOrderOtps((prev) => ({ ...prev, [targetId]: otpCode }));
      }
    }
    if (billPayload) {
      setCurrentOrderBill(billPayload.bill_data || billPayload);
    }
    setQrPayment(null);
    setSubmittedOrder((previous) => previous ? {
      ...previous,
      status: "CONFIRMED",
      payment_status: isSimulated ? "simulated" : "paid",
      is_simulated: isSimulated,
      payment_method: isSimulated ? "TEST_MODE" : paymentMethod,
    } : previous);
    if (orderPaymentModalOpen) {
      setOrderPaymentModalOpen(false);
      setRecentPaymentAlert({
        orderId: targetId,
        orderCode: targetCode,
        otp: otpCode || null,
        isSimulated,
        message: message || t("paymentSuccessSub"),
        billData: billPayload ? (billPayload.bill_data || billPayload) : null,
      });
    }
    await Promise.all([
      loadWalletBalance(),
      loadWalletTransactions(),
      loadOrders(),
      loadNotifications(),
    ]);
  }

  async function handleRecoverOrderOtp(orderId) {
    if (!orderId || otpBusyOrderId) return;
    setOtpBusyOrderId(orderId);
    try {
      const result = await paymentApi(`/orders/${orderId}/regenerate-otp`, {});
      if (result?.collection_otp) {
        setOrderOtps((prev) => ({ ...prev, [orderId]: result.collection_otp }));
        if (submittedOrder?.id === orderId) {
          setCollectionOtp(result.collection_otp);
        }
      }
    } catch (error) {
      alert(error.message || "Unable to recover collection OTP.");
    } finally {
      setOtpBusyOrderId(null);
    }
  }

  function resumeDraftOrderPayment(order) {
    if (!order?.id) return;
    setSubmittedOrder({
      ...order,
      total_amount_paise: order.amount_paise,
      document_count: order.order_files?.length || 1,
    });
    setPaymentMethod("checkout");
    setPaymentStatus("idle");
    setCheckoutSessionCreated(false);
    setCollectionOtp(null);
    setCurrentOrderBill(null);
    setQrPayment(null);
    setPaymentMessage("");
    setOrderPaymentModalOpen(true);
    loadShopAndPricingAndConfig();
  }

  async function openOrderBill(orderId) {
    try {
      const token = await getStudentAccessToken();
      const response = await fetch(`${API_BASE_URL}/orders/${orderId}/bill`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result?.bill) {
        throw new Error(result?.detail || "Unable to load bill.");
      }
      setActiveBill(result.bill.bill_data || result.bill);
    } catch (error) {
      alert(error.message || "Unable to load bill.");
    }
  }

  async function handleWalletPay() {
    if (!submittedOrder?.id || paymentBusy) return;

    setPaymentMethod("wallet");
    setPaymentBusy(true);
    setPaymentStatus("verifying");
    setPaymentMessage("Processing wallet payment...");

    try {
      if (qrPayment) {
        await paymentApi("/payment/close-qr", {
          order_id: submittedOrder.id,
        });
        setQrPayment(null);
      }

      const result = await paymentApi("/payment/wallet", {
        order_id: submittedOrder.id,
      });

      await markPaymentSuccessful(
        submittedOrder,
        result.message || t("paymentSuccessSub"),
        result.collection_otp || null,
        result.bill || null,
        false
      );
    } catch (error) {
      setPaymentStatus("error");
      setPaymentMessage(error.message || "Unable to complete wallet payment.");
    } finally {
      setPaymentBusy(false);
    }
  }

  async function handleTestModePay() {
    if (
      !submittedOrder?.id ||
      paymentBusy ||
      paymentStatus === "simulated" ||
      paymentStatus === "paid" ||
      submittedOrder.payment_status === "simulated" ||
      submittedOrder.payment_status === "paid"
    ) {
      return;
    }

    setPaymentMethod("test_mode");
    setPaymentBusy(true);
    setPaymentStatus("verifying");
    setPaymentMessage(t("simulatingTestPayBtn"));

    try {
      if (qrPayment) {
        await paymentApi("/payment/close-qr", {
          order_id: submittedOrder.id,
        });
        setQrPayment(null);
      }

      const result = await paymentApi("/payment/test-mode", {
        order_id: submittedOrder.id,
      });

      if (!result?.success || result?.order?.payment_status !== "simulated") {
        throw new Error(result?.detail || result?.message || "Test Mode payment did not return a confirmed simulated status.");
      }

      await markPaymentSuccessful(
        result.order || submittedOrder,
        result.message || t("testModeNotice"),
        result.collection_otp || null,
        result.bill || null,
        true
      );
    } catch (error) {
      console.error("Test Mode payment failed:", error);
      setPaymentStatus("error");
      setPaymentMessage(error.message || "Unable to run Test Mode simulation.");
    } finally {
      setPaymentBusy(false);
    }
  }

  async function handleRegenerateOtp() {
    if (!submittedOrder?.id || paymentBusy) return;

    setPaymentBusy(true);
    try {
      const result = await paymentApi(`/orders/${submittedOrder.id}/regenerate-otp`, {});
      if (result?.collection_otp) {
        setCollectionOtp(result.collection_otp);
        setOrderOtps((prev) => ({ ...prev, [submittedOrder.id]: result.collection_otp }));
        setPaymentMessage("Collection OTP generated successfully.");
      }
    } catch (error) {
      setPaymentMessage(error.message || "Unable to recover collection OTP.");
    } finally {
      setPaymentBusy(false);
    }
  }

  async function handleStartCheckout() {
    if (!submittedOrder?.id || paymentBusy) return;

    setPaymentMethod("checkout");
    setPaymentBusy(true);
    setPaymentMessage("Preparing secure Razorpay Checkout...");
    setPaymentStatus("starting");

    try {
      // A QR and Checkout session must never remain active together.
      if (qrPayment) {
        await paymentApi("/payment/close-qr", {
          order_id: submittedOrder.id,
        });
        setQrPayment(null);
      }

      const paymentOrder = await paymentApi("/payment/create-order", {
        order_id: submittedOrder.id,
      });
      setCheckoutSessionCreated(true);

      await loadRazorpayCheckout();

      if (!window.Razorpay) {
        throw new Error("Razorpay Checkout did not load correctly.");
      }

      setPaymentMethod("checkout");
      setPaymentStatus("checkout_open");
      setPaymentMessage("Complete the payment in the Razorpay window.");

      const options = {
        key: paymentOrder.key_id,
        amount: paymentOrder.amount,
        currency: paymentOrder.currency || "INR",
        name: "ZENVOVA Smart Xerox Shop",
        description: `Print Order ${submittedOrder.order_code}`,
        order_id: paymentOrder.razorpay_order_id,
        prefill: {
          name: studentName,
          email: user?.email || "",
        },
        notes: {
          order_id: submittedOrder.id,
          order_code: submittedOrder.order_code,
        },
        theme: { color: "#2C3540" },
        handler: async (response) => {
          setPaymentStatus("verifying");
          setPaymentMessage("Payment received. Verifying securely with the server...");
          try {
            const verifyResult = await paymentApi("/payment/verify", {
              order_id: submittedOrder.id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            });
            await markPaymentSuccessful(
              submittedOrder,
              verifyResult?.message || t("paymentSuccessSub"),
              verifyResult?.collection_otp || null,
              verifyResult?.bill || null,
              false
            );
          } catch (error) {
            console.error("Razorpay verification error:", error);
            setPaymentStatus("verification_error");
            setPaymentMessage(
              `${error.message} Do not pay again immediately. Refresh My Orders and check the payment status first.`
            );
          }
        },
        modal: {
          ondismiss: () => {
            setPaymentStatus((current) => {
              if (current === "paid" || current === "verifying") {
                return current;
              }
              setPaymentMessage(
                "Checkout was closed. If you completed payment, refresh My Orders before trying again."
              );
              return "idle";
            });
          },
        },
      };

      const checkout = new window.Razorpay(options);
      checkout.on("payment.failed", (event) => {
        const description = event?.error?.description;
        setPaymentStatus("failed");
        setPaymentMessage(
          description || "Payment was not completed. You can try again."
        );
      });
      checkout.open();
    } catch (error) {
      console.error("Checkout start error:", error);
      if (qrPayment) {
        setPaymentStatus("qr_waiting");
        setPaymentMessage(`${error.message} Your QR is still being monitored for payment.`);
      } else {
        setPaymentStatus("error");
        setPaymentMessage(error.message || "Unable to start Razorpay Checkout.");
      }
    } finally {
      setPaymentBusy(false);
    }
  }

  async function handleCreateQrPayment() {
    if (!submittedOrder?.id || paymentBusy || checkoutSessionCreated) return;

    setPaymentMethod("qr");
    setPaymentBusy(true);
    setPaymentMessage("Creating a unique QR code for this order...");
    setPaymentStatus("starting");

    try {
      const result = await paymentApi("/payment/create-qr", {
        order_id: submittedOrder.id,
      });

      if (!result.image_url || !result.qr_code_id) {
        throw new Error("Razorpay did not return a valid QR code.");
      }

      setPaymentMethod("qr");
      setQrPayment({
        qr_code_id: result.qr_code_id,
        image_url: result.image_url,
        amount: result.amount,
        expires_at: result.expires_at,
      });
      setPaymentStatus("qr_waiting");
      setPaymentMessage("Scan this QR using any supported UPI app. A friend can also scan and pay.");
    } catch (error) {
      console.error("QR creation error:", error);
      setPaymentStatus("error");
      setPaymentMessage(error.message || "Unable to create a payment QR.");
    } finally {
      setPaymentBusy(false);
    }
  }

  async function handleCheckQrPayment() {
    if (!submittedOrder?.id || !qrPayment) return;

    try {
      const result = await paymentApi("/payment/check-qr", {
        order_id: submittedOrder.id,
      });

      if (result.paid) {
        await markPaymentSuccessful(
          result.order,
          result.message || t("paymentSuccessSub"),
          result.collection_otp || null,
          result.bill || null,
          false
        );
        return;
      }

      if (result.status === "expired" || result.status === "closed") {
        setPaymentStatus(result.status);
        setPaymentMessage(result.message || "This QR code is no longer active. Create a new QR to try again.");
      }
    } catch (error) {
      // A temporary polling failure should not stop the next check.
      console.warn("QR payment status check:", error.message);
    }
  }

  useEffect(() => {
    if (!qrPayment || !submittedOrder?.id || paymentStatus !== "qr_waiting") {
      return undefined;
    }

    let stopped = false;
    let checking = false;

    const checkPayment = async () => {
      if (stopped || checking) return;
      checking = true;
      try {
        const token = await getStudentAccessToken();
        const response = await fetch(`${API_BASE_URL}/payment/check-qr`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ order_id: submittedOrder.id }),
        });
        const result = await response.json();

        if (!response.ok || !result?.success) {
          throw new Error(result?.detail || "Unable to check QR payment.");
        }

        if (stopped) return;

        if (result.paid) {
          await markPaymentSuccessful(
            result.order,
            result.message || t("paymentSuccessSub"),
            result.collection_otp || null,
            result.bill || null,
            false
          );
        } else if (result.status === "expired" || result.status === "closed") {
          setPaymentStatus(result.status);
          setPaymentMessage(result.message || "This QR code is no longer active. Create a new QR to try again.");
        }
      } catch (error) {
        console.warn("QR payment polling error:", error.message);
      } finally {
        checking = false;
      }
    };

    checkPayment();
    const timer = window.setInterval(checkPayment, 4000);

    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [qrPayment?.qr_code_id, submittedOrder?.id, paymentStatus]);

  async function handleCloseQrPayment() {
    if (!submittedOrder?.id || !qrPayment || paymentBusy) return;

    setPaymentBusy(true);
    try {
      await paymentApi("/payment/close-qr", {
        order_id: submittedOrder.id,
      });
      setQrPayment(null);
      setPaymentStatus("idle");
      setPaymentMessage("QR code closed. You can now choose another payment method.");
    } catch (error) {
      setPaymentMessage(
        `${error.message} If payment was already made, wait for automatic verification.`
      );
    } finally {
      setPaymentBusy(false);
    }
  }

  // ==========================================
  // PAYMENT SECTION
  // ==========================================

  function renderPaymentSection() {
    if (!submittedOrder?.id) return null;

    const amountPaise = Number(
      submittedOrder.total_amount_paise ?? submittedOrder.amount_paise
    );
    const displayAmount = Number.isFinite(amountPaise) && amountPaise > 0
      ? formatRupees(amountPaise / 100)
      : "Calculated securely by the server";
    const isCompletedPayment = paymentStatus === "paid" || paymentStatus === "simulated";

    return (
      <section className="order-preview" style={{ marginTop: "22px" }}>
        <h2>{t("completePaymentTitle")}</h2>
        <p>{t("completePaymentSub")}</p>

        <div className="selected-file">
          <p><strong>{t("amountToPayLabel")}:</strong></p>
          <h2 style={{ color: "#2C3540", margin: "4px 0" }}>{displayAmount}</h2>
          <p style={{ marginBottom: 0 }}>{t("orderLabel")}: {submittedOrder.order_code}</p>
        </div>

        {isCompletedPayment ? (
          <div
            className="selected-file"
            style={{
              marginTop: "14px",
              border: "2px solid #2C3540",
              backgroundColor: "#DCE7F6",
              padding: "16px",
              borderRadius: "10px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h3 style={{ color: "#2C3540", margin: 0 }}>✓ {t("paymentSuccessTitle")}</h3>
              {paymentStatus === "simulated" && (
                <span
                  style={{
                    backgroundColor: "#FFD21F",
                    color: "#2C3540",
                    border: "1px solid #2C3540",
                    borderRadius: "999px",
                    padding: "4px 10px",
                    fontSize: "12px",
                    fontWeight: 700,
                  }}
                >
                  {t("testModeBadge")}
                </span>
              )}
            </div>
            <p style={{ marginTop: "8px", color: "#2C3540" }}>
              {paymentStatus === "simulated" ? t("testModeNotice") : t("paymentSuccessSub")}
            </p>

            <div style={{ marginTop: "12px", display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "center" }}>
              {collectionOtp ? (
                <div
                  style={{
                    backgroundColor: "#2C3540",
                    color: "#FFD21F",
                    padding: "10px 16px",
                    borderRadius: "8px",
                    fontWeight: 800,
                    letterSpacing: "2px",
                  }}
                >
                  {t("collectionOtpLabel")}: <span>{collectionOtp}</span>
                </div>
              ) : (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={paymentBusy}
                  onClick={handleRegenerateOtp}
                >
                  {paymentBusy ? t("recoveringOtpBtn") : t("recoverOtpBtn")}
                </button>
              )}

              <button
                type="button"
                className="primary-button"
                style={{ marginTop: 0 }}
                onClick={() =>
                  currentOrderBill
                    ? setActiveBill(currentOrderBill)
                    : openOrderBill(submittedOrder.id)
                }
              >
                {t("viewBillBtn")}
              </button>
            </div>
          </div>
        ) : (
          <>
            {paymentMessage && (
              <div
                role="alert"
                style={{
                  marginTop: "14px",
                  padding: "12px 14px",
                  borderRadius: "10px",
                  border: "2px solid #2C3540",
                  backgroundColor: paymentStatus === "error" || paymentStatus === "failed" || paymentStatus === "verification_error" ? "#2C3540" : "#FFD21F",
                  color: paymentStatus === "error" || paymentStatus === "failed" || paymentStatus === "verification_error" ? "#FFD21F" : "#2C3540",
                  fontWeight: 700,
                }}
              >
                {paymentMessage}
              </div>
            )}

            <div style={{ display: "grid", gap: "12px", marginTop: "16px" }}>
              <div style={{ padding: "14px", border: "2px solid #2C3540", borderRadius: "10px", backgroundColor: "#DCE7F6" }}>
                <strong style={{ color: "#2C3540", display: "block" }}>{t("paymentOption1Title")}</strong>
                <p style={{ margin: "6px 0 10px", fontSize: "13px", color: "#2C3540" }}>
                  {t("walletBalanceLabel")}: {walletBalancePaise !== null ? formatRupees(walletBalancePaise / 100) : "—"}
                </p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "10px" }}>
                  <button
                    type="button"
                    className={paymentMethod === "wallet" ? "primary-button" : "secondary-button"}
                    style={{ marginTop: 0 }}
                    disabled={paymentBusy || paymentStatus === "checkout_open" || paymentStatus === "verifying"}
                    onClick={handleWalletPay}
                  >
                    {paymentBusy && paymentMethod === "wallet" ? t("payingBtn") : t("payWalletBtn")}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ marginTop: 0 }}
                    disabled={paymentBusy}
                    onClick={openAddMoneyModal}
                  >
                    {t("addMoneyBtn")}
                  </button>
                </div>
              </div>

              <div style={{ padding: "14px", border: "2px solid #2C3540", borderRadius: "10px", backgroundColor: "#DCE7F6" }}>
                <strong style={{ color: "#2C3540", display: "block" }}>{t("paymentOption2Title")}</strong>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", marginTop: "10px" }}>
                  <button
                    type="button"
                    className={paymentMethod === "qr" ? "primary-button" : "secondary-button"}
                    style={{ marginTop: 0 }}
                    disabled={paymentBusy || paymentStatus === "checkout_open" || paymentStatus === "verifying"}
                    onClick={handleCreateQrPayment}
                  >
                    {paymentBusy && paymentMethod === "qr" ? t("creatingQrBtn") : t("payByQrBtn")}
                  </button>

                  <button
                    type="button"
                    className={paymentMethod === "checkout" ? "primary-button" : "secondary-button"}
                    style={{ marginTop: 0 }}
                    disabled={paymentBusy || paymentStatus === "qr_waiting" || paymentStatus === "verifying" || paymentStatus === "checkout_open"}
                    onClick={handleStartCheckout}
                  >
                    {paymentBusy && paymentStatus === "starting" && paymentMethod === "checkout" ? t("preparingBtn") : t("payOnlineBtn")}
                  </button>
                </div>
              </div>

              <div style={{ padding: "14px", border: "2px solid #2C3540", borderRadius: "10px", backgroundColor: "#2C3540", color: "#DCE7F6" }}>
                <strong style={{ color: "#FFD21F", display: "block" }}>{t("paymentOption3Title")}</strong>
                <p style={{ margin: "6px 0 10px", fontSize: "13px", color: "#DCE7F6" }}>
                  {paymentConfig?.test_mode_available
                    ? t("testModeSectionDesc")
                    : t("testModeUnavailableHint")}
                </p>
                <button
                  type="button"
                  className="primary-button"
                  style={{ marginTop: 0 }}
                  disabled={
                    !paymentConfig?.test_mode_available ||
                    paymentBusy ||
                    paymentStatus === "verifying" ||
                    paymentStatus === "checkout_open" ||
                    paymentStatus === "simulated" ||
                    paymentStatus === "paid"
                  }
                  onClick={handleTestModePay}
                >
                  {paymentBusy && paymentMethod === "test_mode" ? t("simulatingTestPayBtn") : t("simulateTestPayBtn")}
                </button>
              </div>
            </div>

            {checkoutSessionCreated && !qrPayment && (
              <p style={{ color: "#2C3540", fontSize: "13px", marginTop: "10px" }}>
                A Razorpay Checkout session has been created for this order. Continue with Online Payment for this order.
              </p>
            )}

            {qrPayment && paymentStatus === "qr_waiting" && (
              <div className="selected-file" style={{ marginTop: "18px", textAlign: "center" }}>
                <h3>Scan to Pay</h3>
                <p>Open any supported UPI app and scan this order-specific QR code.</p>
                <img
                  src={qrPayment.image_url}
                  alt={`Payment QR for order ${submittedOrder.order_code}`}
                  style={{ width: "min(280px, 100%)", height: "auto", display: "block", margin: "14px auto", border: "2px solid #2C3540", borderRadius: "12px", backgroundColor: "#DCE7F6" }}
                />
                <p><strong>{t("totalLabel")}:</strong> {formatRupees(Number(qrPayment.amount) / 100)}</p>
                {qrPayment.expires_at && <p>Expires: {new Date(qrPayment.expires_at).toLocaleString()}</p>}
                <p style={{ color: "#2C3540", fontWeight: 600 }}>Waiting for payment confirmation… This screen checks automatically every 4 seconds.</p>
                <button type="button" className="secondary-button" onClick={handleCheckQrPayment}>Check Payment Now</button>
                <button type="button" className="secondary-button" onClick={handleCloseQrPayment} disabled={paymentBusy} style={{ marginLeft: "8px" }}>Cancel QR</button>
              </div>
            )}

            {(paymentStatus === "expired" || paymentStatus === "closed") && (
              <button type="button" className="primary-button" onClick={handleCreateQrPayment} disabled={paymentBusy}>
                Create New QR Code
              </button>
            )}

            <p style={{ color: "#2C3540", fontSize: "13px", marginTop: "14px" }}>
              {t("walletBalanceLabel")}: {walletBalancePaise !== null ? formatRupees(walletBalancePaise / 100) : "—"}
            </p>
          </>
        )}
      </section>
    );
  }

  function returnToCustomization() {
    setOrderStep("customize");
    setFormMessage("");
  }

  // ==========================================
  // ORDER PRICE SUMMARY
  // ==========================================

  function getOrderPriceSummary() {
    const totalPrintablePages = documents.reduce((sum, doc) => {
      const pCount = Number(doc.pageCount || 0);
      return sum + pCount * (Number(doc.copies) || 1);
    }, 0);

    const bulkThreshold = Number(activeRates?.bulk?.threshold_pages || 100);
    const bulkActive = Boolean(activeRates?.bulk && totalPrintablePages > bulkThreshold);

    const items = documents.map((item) => {
      const price = calculateDocumentPrice(
        item,
        mixedOutputs[item.id],
        activeRates,
        totalPrintablePages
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
      grandTotalPaise,
      totalPrintablePages,
      bulkActive,
    };
  }

  // ==========================================
  // ORDER STATUS
  // ==========================================

  function getStatusLabel(status) {
    return translateStatus(status);
  }

  // ==========================================
  // OVERVIEW
  // ==========================================

  function renderOverview() {
    const processingCount = orders.filter(
      (order) => normalizeStatus(order.status) === "PRINTING"
    ).length;

    const readyCount = orders.filter(
      (order) => normalizeStatus(order.status) === "PRINTED — OUT FOR DELIVERY"
    ).length;

    return (
      <>
        <div
          style={{
            marginBottom: "18px",
            padding: "14px 18px",
            borderRadius: "10px",
            border: "2px solid #2C3540",
            backgroundColor: shopOpen ? "#FFD21F" : "#2C3540",
            color: shopOpen ? "#2C3540" : "#FFD21F",
            fontWeight: 700,
          }}
        >
          {shopOpen ? t("shopOpenBanner") : t("shopClosedBanner")}
        </div>

        <section className="dashboard-welcome">
          <div>
            <p>{t("welcomeBannerTag")}</p>
            <h1>{t("helloUser")}, {studentName}!</h1>
            <span>{t("welcomeBannerSub")}</span>
          </div>

          <div className="welcome-icon">📄</div>
        </section>

        <section className="dashboard-stats">
          <article className="stat-card">
            <span>{t("totalOrdersStat")}</span>
            <h2>{orders.length}</h2>
            <p>{t("totalOrdersSub")}</p>
          </article>

          <article className="stat-card">
            <span>{t("processingStat")}</span>
            <h2>{processingCount}</h2>
            <p>{t("processingSub")}</p>
          </article>

          <article className="stat-card">
            <span>{t("readyStat")}</span>
            <h2>{readyCount}</h2>
            <p>{t("readySub")}</p>
          </article>
        </section>

        <section
          className="page-card"
          style={{
            marginTop: "18px",
            marginBottom: "18px",
            border: "2px solid #2C3540",
            backgroundColor: "#DCE7F6",
            color: "#2C3540",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
            <div>
              <h2 style={{ margin: 0 }}>{t("queuePositionLabel")} &amp; {t("estimatedReadyLabel")}</h2>
              <p style={{ margin: "4px 0 0" }}>
                {queueSummary.active_queue_count} active job(s) · {t("estimatedReadyLabel")}:{" "}
                <strong>{queueSummary.estimated_wait_minutes > 0 ? `~${queueSummary.estimated_wait_minutes} min` : "Ready immediately"}</strong>
              </p>
            </div>
            <span
              style={{
                backgroundColor: queueSummary.rush_hour ? "#FFD21F" : "#2C3540",
                color: queueSummary.rush_hour ? "#2C3540" : "#FFD21F",
                border: "2px solid #2C3540",
                borderRadius: "999px",
                padding: "6px 14px",
                fontWeight: 800,
                fontSize: "13px",
              }}
            >
              {queueSummary.rush_hour ? t("rushHourActiveBadge") : t("rushHourNormalBadge")}
            </span>
          </div>

          {Array.isArray(queueSummary.my_active_orders) && queueSummary.my_active_orders.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", marginTop: "12px" }}>
              {queueSummary.my_active_orders.map((q) => (
                <div
                  key={q.order_id}
                  style={{
                    backgroundColor: "#2C3540",
                    color: "#DCE7F6",
                    border: "2px solid #FFD21F",
                    borderRadius: "10px",
                    padding: "8px 14px",
                    fontSize: "13px",
                  }}
                >
                  <strong style={{ color: "#FFD21F" }}>#{q.order_code}</strong> · {translateStatus(q.status)} ·{" "}
                  {q.queue_position > 0 ? `${t("queuePositionLabel")}: #${q.queue_position} (~${q.estimated_minutes} min)` : t("readyStat")}
                </div>
              ))}
            </div>
          )}

          <p style={{ margin: "12px 0 0", fontSize: "13px", fontWeight: 600 }}>
            💡 {t("bulkRateNote")}
          </p>
        </section>

        <section
          className="page-card"
          style={{
            marginTop: "18px",
            marginBottom: "18px",
            border: "2px solid #2C3540",
            backgroundColor: "#DCE7F6",
            color: "#2C3540",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
            <div>
              <h2 style={{ margin: 0 }}>{t("walletSectionTitle")}</h2>
              <p style={{ margin: "4px 0 0" }}>{t("walletSectionSub")}</p>
            </div>
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
              <div
                style={{
                  backgroundColor: "#2C3540",
                  color: "#FFD21F",
                  padding: "10px 16px",
                  borderRadius: "10px",
                  fontWeight: 800,
                  fontSize: "18px",
                }}
              >
                {t("walletBalanceLabel")}: {walletBalancePaise !== null ? formatRupees(walletBalancePaise / 100) : "—"}
              </div>
              <button
                type="button"
                className="primary-button"
                style={{ marginTop: 0 }}
                onClick={openAddMoneyModal}
              >
                {t("addMoneyBtn")}
              </button>
              <button
                type="button"
                className="secondary-button"
                style={{ marginTop: 0 }}
                onClick={() => setActivePage("profile")}
              >
                {t("viewWalletHistoryBtn")}
              </button>
            </div>
          </div>
        </section>

        <section className="dashboard-content">
          <div className="content-heading">
            <h2>{t("quickActionsTitle")}</h2>
            <p>{t("quickActionsSub")}</p>
          </div>

          <div className="quick-actions">
            <article className="action-card">
              <div className="action-icon">📤</div>
              <h3>{t("navNewOrder")}</h3>
              <p>{t("newOrderSub")}</p>

              <button
                type="button"
                disabled={!shopOpen}
                onClick={() => {
                  resetOrderForm();
                  setActivePage("new-order");
                }}
              >
                {shopOpen ? t("createPrintOrderBtn") : t("shopClosed")}
              </button>
            </article>

            <article className="action-card">
              <div className="action-icon">📋</div>
              <h3>{t("navMyOrders")}</h3>
              <p>{t("myOrdersSub")}</p>

              <button
                type="button"
                onClick={() => setActivePage("orders")}
              >
                {t("viewOrdersBtn")}
              </button>
            </article>
          </div>
        </section>

        <section
          className="page-card"
          style={{
            marginTop: "18px",
            border: "2px solid #2C3540",
            backgroundColor: "#DCE7F6",
            color: "#2C3540",
          }}
        >
          <span
            style={{
              display: "inline-block",
              backgroundColor: "#FFD21F",
              color: "#2C3540",
              border: "1px solid #2C3540",
              borderRadius: "999px",
              padding: "4px 10px",
              fontSize: "12px",
              fontWeight: 800,
              marginBottom: "8px",
            }}
          >
            {t("futureRoadmapTitle")}
          </span>
          <p style={{ margin: "4px 0 0", fontSize: "14px" }}>{t("futurePhotoEditorDesc")}</p>
          <p style={{ margin: "8px 0 0", fontSize: "12px", fontWeight: 600 }}>{t("privacyRetentionNotice")}</p>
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
                  color: "#2C3540",
                  backgroundColor: entry.printer === "Colour" ? "#FFD21F" : "#DCE7F6",
                  padding: "2px 6px",
                  borderRadius: "4px",
                  fontWeight: 700,
                }}>
                  {entry.printer === "Colour" ? t("colour") : t("bw")}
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
            <strong>{t("originalPagesSummaryLabel")}:</strong>{" "}
            {item.pdfTransformSummary?.original_page_count ?? item.basePageCount ?? item.pageCount}
          </p>

          <p>
            <strong>{t("selectedPagesSummaryLabel")}:</strong>{" "}
            {item.pdfTransformSummary?.selected_page_count ?? item.basePageCount ?? item.pageCount}
            {item.selectedPages ? ` (${item.selectedPages})` : ""}
          </p>

          <p>
            <strong>{t("blankPagesSummaryLabel")}:</strong>{" "}
            {(item.pdfTransformSummary?.blank_pages_inserted || 0) > 0 || item.addBlankBackPage ? 1 : 0}
          </p>

          <p>
            <strong>{t("blankBackFinalPagesLabel")}:</strong> {item.pageCount}
          </p>

          <p>
            <strong>{t("printingModeSummaryLabel")}:</strong>{" "}
            {item.printColor === "Mixed"
              ? t("mixedPrinting")
              : item.printColor}
          </p>

          <p>
            <strong>{t("sidesSummaryLabel")}:</strong> {item.sides}
          </p>

          <p>
            <strong>{t("copiesLabel")}:</strong> {price.copies}
          </p>

          <p>
            <strong>{t("finishingLabel")}:</strong> {item.finishing}
          </p>

          <p>
            <strong>{t("appliedRateSummaryLabel")}:</strong>{" "}
            {price.bulkActive && item.printColor !== "Colour" ? t("bulkRateTier") : t("standardRateTier")}
          </p>

          <div style={{
            borderTop: "1px solid #2C3540",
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
              <span>Printing total ({price.copies} {t("copiesLabel")})</span>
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
              <span>Finishing total ({price.copies} {t("copiesLabel")})</span>
              <strong>{formatRupees(price.finishingTotal)}</strong>
            </div>
          </div>

          <div style={{
            borderTop: "1px solid #2C3540",
            marginTop: "12px",
            paddingTop: "12px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}>
            <strong>{t("totalLabel")}</strong>

            <strong style={{
              color: "#2C3540",
              backgroundColor: "#FFD21F",
              padding: "4px 10px",
              borderRadius: "6px",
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
                <label>{t("paperSizeLabel")}</label>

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
                <label>{t("printColourLabel")}</label>

                <select
                  value={item.printColor}
                  onChange={(e) =>
                    updateDocument(item.id, "printColor", e.target.value)
                  }
                >
                  <option value="Black & White">{t("bw")}</option>
                  <option value="Colour">{t("colour")}</option>
                  <option value="Mixed">{t("mixedPrinting")}</option>
                </select>
              </div>

              <div className="form-field">
                <label>{t("finishingLabel")}</label>

                <select
                  value={item.finishing}
                  onChange={(e) =>
                    updateDocument(item.id, "finishing", e.target.value)
                  }
                >
                  <option value="None">{t("finishing_none")} - ₹{activeRates?.finishing?.none ?? 0}</option>
                  <option value="Single staple">{t("finishing_single_staple")} - ₹{activeRates?.finishing?.single_staple ?? 0}</option>
                  <option value="Three staples">{t("finishing_three_staples")} - ₹{activeRates?.finishing?.three_staples ?? 5}</option>
                  <option value="Soft binding">{t("finishing_soft_binding")} - ₹{activeRates?.finishing?.soft_binding ?? 30}</option>
                  <option value="Spiral binding">{t("finishing_spiral_binding")} - ₹{activeRates?.finishing?.spiral_binding ?? 60}</option>
                </select>
              </div>

              <div className="form-field">
                <label>{t("printingSidesLabel")}</label>

                <select
                  value={item.sides}
                  onChange={(e) =>
                    updateDocument(item.id, "sides", e.target.value)
                  }
                >
                  <option value="Single-sided">{t("singleSidedLabel")}</option>
                  <option value="Double-sided">{t("doubleSidedLabel")}</option>
                </select>
              </div>

              <div className="form-field">
                <label>{t("numCopiesLabel")}</label>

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

            <section
              style={{
                marginTop: "16px",
                padding: "14px",
                borderRadius: "10px",
                border: "2px solid #2C3540",
                backgroundColor: "#DCE7F6",
                color: "#2C3540",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
                <strong>{t("savedPresetsTitle")}</strong>
                <button
                  type="button"
                  className="secondary-button"
                  style={{ marginTop: 0, padding: "8px 12px", fontSize: "12px", minHeight: "44px" }}
                  onClick={() => saveCurrentPreset(item)}
                >
                  + {t("saveCurrentPresetBtn")}
                </button>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                {savedPresets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="secondary-button"
                    style={{ marginTop: 0, padding: "8px 12px", fontSize: "12px", minHeight: "44px" }}
                    onClick={() => applyPresetToAllDocuments(preset)}
                  >
                    {preset.name}
                  </button>
                ))}
              </div>
            </section>

            <section
              style={{
                marginTop: "16px",
                padding: "16px",
                borderRadius: "12px",
                border: "2px solid #2C3540",
                backgroundColor: "#DCE7F6",
                color: "#2C3540",
                display: "grid",
                gap: "14px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
                <h3 style={{ margin: 0 }}>{t("printSelectedPagesLabel")} &amp; {t("consistentBorderLabel")}</h3>
                {(() => {
                  try {
                    if (item.pageCount) {
                      const totalOrderPagesPreview = documents.reduce(
                        (sum, d) => sum + Number(d.pageCount || 0) * Number(d.copies || 1),
                        0
                      );
                      const est = calculateDocumentPrice(item, mixedOutputs[item.id] || null, activeRates, totalOrderPagesPreview);
                      return (
                        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                          {est.bulkActive && item.printColor !== "Colour" && (
                            <span
                              style={{
                                backgroundColor: "#2C3540",
                                color: "#FFD21F",
                                padding: "6px 10px",
                                borderRadius: "999px",
                                fontSize: "12px",
                                fontWeight: 800,
                              }}
                            >
                              {t("bulkRateActiveBadge")}
                            </span>
                          )}
                          <span
                            style={{
                              backgroundColor: "#FFD21F",
                              color: "#2C3540",
                              border: "1px solid #2C3540",
                              padding: "6px 12px",
                              borderRadius: "8px",
                              fontWeight: 800,
                              fontSize: "14px",
                            }}
                          >
                            {t("estimatedPriceLabel")}: {formatRupees(est.total)}
                          </span>
                        </div>
                      );
                    }
                  } catch {
                    return null;
                  }
                  return null;
                })()}
              </div>

              <div className="form-field" style={{ marginBottom: 0 }}>
                <label htmlFor={`selected-pages-${item.id}`}>{t("printSelectedPagesLabel")}</label>
                <input
                  id={`selected-pages-${item.id}`}
                  type="text"
                  placeholder={t("printSelectedPagesPlaceholder")}
                  value={item.selectedPages || ""}
                  onChange={(e) => updateDocument(item.id, "selectedPages", e.target.value)}
                />
                <p style={{ margin: "4px 0 0", fontSize: "12px" }}>{t("printSelectedPagesHint")}</p>
              </div>

              {item.sides === "Double-sided" && (
                <div className="form-field" style={{ marginBottom: 0 }}>
                  <label htmlFor={`reverse-pages-${item.id}`}>{t("reverseSideOrderLabel")}</label>
                  <input
                    id={`reverse-pages-${item.id}`}
                    type="text"
                    placeholder="Optional custom reverse/back order (e.g. 2, 4, 6)"
                    value={item.reversePages || ""}
                    onChange={(e) => updateDocument(item.id, "reversePages", e.target.value)}
                  />
                  <p style={{ margin: "4px 0 0", fontSize: "12px" }}>{t("reverseSideOrderHint")}</p>
                </div>
              )}

              <div style={{ display: "grid", gap: "10px", padding: "12px", borderRadius: "10px", border: "1px solid #2C3540", backgroundColor: "#DCE7F6" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
                  <div>
                    <label style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: 800, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={Boolean(item.addBlankBackPage)}
                        disabled={busy}
                        onChange={(e) => handleApplyDocumentOptions(item, { addBlankBackPage: e.target.checked })}
                      />
                      <span>{item.sides === "Double-sided" ? t("addBlankBackPageLabel") : t("addBlankPageBtn")}</span>
                    </label>
                    <p style={{ margin: "4px 0 0", fontSize: "12px" }}>{t("addBlankBackPageDesc")}</p>
                  </div>
                  <button
                    type="button"
                    className={item.addBlankBackPage ? "secondary-button" : "primary-button"}
                    style={{ marginTop: 0, minHeight: "44px" }}
                    disabled={busy}
                    onClick={() => handleApplyDocumentOptions(item, { addBlankBackPage: !item.addBlankBackPage })}
                  >
                    {item.addBlankBackPage ? t("removeBlankPageBtn") : t("addBlankPageBtn")}
                  </button>
                </div>

                {item.addBlankBackPage && (
                  <div style={{ marginTop: "6px" }}>
                    <strong style={{ display: "block", fontSize: "13px", marginBottom: "8px" }}>
                      {t("blankBackPreviewTitle")}
                    </strong>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "12px" }}>
                      <div style={{ padding: "10px", borderRadius: "8px", border: "2px solid #2C3540", backgroundColor: "#DCE7F6", textAlign: "center" }}>
                        <svg viewBox="0 0 120 156" width="96" height="124" aria-label={t("blankBackFrontLabel")}>
                          <rect x="2" y="2" width="116" height="152" rx="4" fill="#DCE7F6" stroke="#2C3540" strokeWidth="2" />
                          <rect x="12" y="12" width="96" height="132" fill="none" stroke="#2C3540" strokeWidth="2" />
                          <rect x="22" y="24" width="60" height="8" fill="#2C3540" />
                          <rect x="22" y="40" width="76" height="5" fill="#2C3540" />
                          <rect x="22" y="52" width="70" height="5" fill="#2C3540" />
                          <rect x="22" y="64" width="76" height="5" fill="#2C3540" />
                          <rect x="22" y="84" width="44" height="10" fill="#FFD21F" stroke="#2C3540" strokeWidth="1" />
                        </svg>
                        <p style={{ margin: "6px 0 0", fontSize: "12px", fontWeight: 700 }}>{t("blankBackFrontLabel")}</p>
                      </div>
                      <div style={{ padding: "10px", borderRadius: "8px", border: "2px solid #2C3540", backgroundColor: "#DCE7F6", textAlign: "center" }}>
                        <svg viewBox="0 0 120 156" width="96" height="124" aria-label={t("blankBackReverseLabel")}>
                          <rect x="2" y="2" width="116" height="152" rx="4" fill="#DCE7F6" stroke="#2C3540" strokeWidth="2" />
                          <rect x="12" y="12" width="96" height="132" fill="none" stroke="#2C3540" strokeWidth="2" />
                          <rect x="34" y="68" width="52" height="16" rx="4" fill="#FFD21F" stroke="#2C3540" strokeWidth="1" />
                        </svg>
                        <p style={{ margin: "6px 0 0", fontSize: "12px", fontWeight: 700 }}>{t("blankBackReverseLabel")}</p>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontWeight: 700, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={Boolean(item.consistentBorder)}
                  disabled={busy}
                  onChange={(e) => handleApplyDocumentOptions(item, { consistentBorder: e.target.checked })}
                />
                <span>
                  {t("consistentBorderLabel")}
                  <span style={{ display: "block", fontWeight: 400, fontSize: "12px", marginTop: "2px" }}>
                    {t("consistentBorderHint")}
                  </span>
                </span>
              </label>

              <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center" }}>
                <button
                  type="button"
                  className="primary-button"
                  style={{ marginTop: 0, minHeight: "44px" }}
                  disabled={busy}
                  onClick={() => handleApplyDocumentOptions(item)}
                >
                  {t("applyPdfOptionsBtn")}
                </button>
                {item.printablePdf && (
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ marginTop: 0, minHeight: "44px" }}
                    disabled={busy}
                    onClick={() =>
                      openGeneratedPreview(
                        item.printablePdf,
                        `${item.file.name.replace(/\.[^.]+$/, "")}_Final.pdf`
                      )
                    }
                  >
                    👁 {t("blankBackPreviewPdfBtn")}
                  </button>
                )}
                {item.pdfTransformSummary && (
                  <span style={{ fontSize: "12px", fontWeight: 700 }}>
                    {t("originalPagesSummaryLabel")}: {item.pdfTransformSummary.original_page_count} → {t("blankBackFinalPagesLabel")}: {item.pdfTransformSummary.final_page_count} (
                    {item.pdfTransformSummary.detected || item.pdfTransformSummary.source === "detected"
                      ? t("blankBackBorderDetected")
                      : t("blankBackBorderDefault")}
                    )
                  </span>
                )}
              </div>
            </section>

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
              <strong>{t("originalPagesSummaryLabel")}:</strong>{" "}
              {item.pdfTransformSummary?.original_page_count ?? item.basePageCount ?? item.pageCount} ·{" "}
              <strong>{t("blankBackFinalPagesLabel")}:</strong> {item.pageCount}
              {item.selectedPages ? ` (${t("selectedPagesSummaryLabel")}: ${item.selectedPages})` : ""}
              {item.addBlankBackPage ? ` · ${t("blankBackEnabledBadge")}` : ""}
            </p>

            <p>
              <strong>{t("paperSizeLabel")}:</strong> {item.paperSize}
            </p>

            <p>
              <strong>{t("printColourLabel")}:</strong>{" "}
              {item.printColor === "Mixed"
                ? t("mixedPrinting")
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
              <strong>{t("printingSidesLabel")}:</strong> {item.sides}
            </p>

            <p>
              <strong>{t("copiesLabel")}:</strong> {item.copies}
            </p>

            <p>
              <strong>{t("finishingLabel")}:</strong> {item.finishing}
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
        {!shopOpen && (
          <div
            style={{
              marginBottom: "18px",
              padding: "14px 18px",
              borderRadius: "10px",
              border: "2px solid #2C3540",
              backgroundColor: "#2C3540",
              color: "#FFD21F",
              fontWeight: 700,
            }}
          >
            {t("shopClosedBanner")}
          </div>
        )}

        <div className="content-heading">
          <h2>{t("newOrderHeading")}</h2>

          <p>{t("newOrderSub")}</p>
        </div>

        <div
          style={{
            margin: "14px 0 18px",
            padding: "12px 14px",
            borderRadius: "10px",
            border: "1px solid #2C3540",
            backgroundColor: "#DCE7F6",
            fontSize: "13px",
          }}
        >
          <strong>{t("activeRatesLabel")}:</strong>{" "}
          A4 {t("bw")} ₹{activeRates?.printing?.A4?.bw?.single ?? 2}/₹{activeRates?.printing?.A4?.bw?.double ?? 3} ·{" "}
          A4 {t("colour")} ₹{activeRates?.printing?.A4?.colour?.single ?? 10}/₹{activeRates?.printing?.A4?.colour?.double ?? 15} ·{" "}
          A3 {t("bw")} ₹{activeRates?.printing?.A3?.bw?.single ?? 5}/₹{activeRates?.printing?.A3?.bw?.double ?? 7} ·{" "}
          A3 {t("colour")} ₹{activeRates?.printing?.A3?.colour?.single ?? 20}/₹{activeRates?.printing?.A3?.colour?.double ?? 30}
          <div style={{ marginTop: "6px", fontWeight: 700 }}>{t("bulkRateNote")}</div>
          <div style={{ marginTop: "4px", fontSize: "12px" }}>{t("privacyRetentionNotice")}</div>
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
          <span className="selected-file">{t("step1Label")}</span>
          <span className="selected-file">{t("step2Label")}</span>
          <span className="selected-file">{t("step3Label")}</span>
          <span className="selected-file">{t("step4Label")}</span>
        </div>

        {orderStep === "select" && (
          <div className="form-field">
            <label htmlFor="print-files">
              {t("selectDocsLabel")}
            </label>

            <div className="upload-area">
              <span className="upload-icon">📄</span>
              <h3>{t("selectDocsTitle")}</h3>

              <p>{t("supportedFormatsLabel")}</p>

              <p>{t("maxFileSizeLabel")}</p>

              <input
                id="print-files"
                type="file"
                accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.jpg,.jpeg,.png"
                multiple
                onChange={handleFileChange}
                disabled={busy || !shopOpen}
              />

              <p className="selected-file">
                {documents.length} {t("docsSelectedLabel")}
              </p>
            </div>
          </div>
        )}

        {documents.length > 0 && (
          <>
            {orderStep === "select" && (
              <div style={{ marginTop: "22px" }}>
                <h3>{t("selectedDocsTitle")}</h3>
                <p>{t("selectedDocsHint")}</p>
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
                  {t("continueCustomizeBtn")}
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={resetOrderForm}
                >
                  {t("clearDocsBtn")}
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
                    {t("specialInstrLabel")}
                  </label>

                  <textarea
                    id="special-instructions"
                    rows="4"
                    value={specialInstructions}
                    onChange={(e) =>
                      setSpecialInstructions(e.target.value)
                    }
                    placeholder={t("specialInstrPlaceholder")}
                  />

                  <p>{t("specialInstrHint")}</p>
                </div>

                <button
                  type="button"
                  className="primary-button"
                  onClick={handleReviewOrder}
                  disabled={busy}
                >
                  {busy ? t("preparingDocsBtn") : t("reviewOrderBtn")}
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setOrderStep("select")}
                  style={{ marginLeft: "10px" }}
                  disabled={busy}
                >
                  {t("backToDocsBtn")}
                </button>
              </>
            )}

            {orderStep === "review" && (
              <section
                className="order-preview"
                style={{ marginTop: "22px" }}
              >
                <h2>{t("finalReviewTitle")}</h2>

                <p>{t("finalReviewSub")}</p>

                <div className="selected-file">
                  <strong>{t("numDocsLabel")}:</strong>{" "}
                  {documents.length}
                </div>

                {specialInstructions.trim() && (
                  <div style={{ marginTop: "18px" }}>
                    <h3>{t("specialInstructionsLabel")}</h3>
                    <p>{specialInstructions}</p>
                  </div>
                )}

                <section style={{ marginTop: "24px" }}>
                  <h2>{t("priceBreakdownTitle")}</h2>

                  <p>{t("priceBreakdownSub")}</p>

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
                          backgroundColor: "#DCE7F6",
                          border: "2px solid #2C3540",
                        }}
                      >
                        <p style={{
                          color: "#2C3540",
                          marginBottom: "8px",
                        }}>
                          {t("totalDocsLabel")}: {documents.length} · {t("blankBackFinalPagesLabel")}: {pricing.totalPrintablePages}
                        </p>

                        {pricing.bulkActive && (
                          <p
                            style={{
                              display: "inline-block",
                              backgroundColor: "#FFD21F",
                              color: "#2C3540",
                              border: "1px solid #2C3540",
                              borderRadius: "999px",
                              padding: "4px 10px",
                              fontSize: "12px",
                              fontWeight: 800,
                              marginBottom: "10px",
                            }}
                          >
                            {t("bulkRateActiveBadge")}
                          </p>
                        )}

                        <h2 style={{
                          display: "flex",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: "12px",
                          color: "#2C3540",
                          margin: 0,
                        }}>
                          <span>{t("grandTotalLabel")}</span>
                          <span>
                            {formatRupees(pricing.grandTotal)}
                          </span>
                        </h2>
                      </div>
                    </>
                  )}
                </section>

                <p className="form-message">
                  {t("submitOrderHint")}
                </p>

                <button
                  type="button"
                  className="primary-button"
                  disabled={!pricing || Boolean(pricingError) || busy || !shopOpen}
                  onClick={handleSubmitOrder}
                >
                  {busy ? t("submittingOrderBtn") : t("submitOrderBtn")}
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={returnToCustomization}
                  style={{ marginLeft: "10px" }}
                  disabled={busy}
                >
                  {t("editSettingsBtn")}
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={resetOrderForm}
                  style={{ marginLeft: "10px" }}
                  disabled={busy}
                >
                  {t("cancelOrderBtn")}
                </button>
              </section>
            )}

            {orderStep === "submitted" && submittedOrder && (
              <section
                className="order-preview"
                style={{
                  marginTop: "22px",
                  padding: "24px",
                  border: "2px solid #2C3540",
                  backgroundColor: "#DCE7F6",
                }}
              >
                <h2 style={{ color: "#2C3540" }}>
                  {t("orderSubmittedTitle")}
                </h2>

                <p>{t("orderSubmittedSub")}</p>

                <div className="selected-file">
                  <p>
                    <strong>{t("orderCodeLabel")}:</strong>
                  </p>

                  <h2 style={{
                    color: "#2C3540",
                    backgroundColor: "#FFD21F",
                    display: "inline-block",
                    padding: "4px 12px",
                    borderRadius: "8px",
                    letterSpacing: "3px",
                  }}>
                    {submittedOrder.order_code}
                  </h2>

                  <p>
                    <strong>{t("statusLabel")}:</strong>{" "}
                    {getStatusLabel(submittedOrder.status)}
                  </p>

                  <p>
                    <strong>{t("documentsCountLabel")}:</strong>{" "}
                    {submittedOrder.document_count}
                  </p>
                </div>

                <p>{t("pdfsUploadedNotice")}</p>

                {renderPaymentSection()}

                <button
                  type="button"
                  className="primary-button"
                  onClick={() => setActivePage("orders")}
                >
                  {t("viewMyOrdersBtn")}
                </button>

                <button
                  type="button"
                  className="secondary-button"
                  style={{ marginLeft: "10px" }}
                  onClick={resetOrderForm}
                >
                  {t("createAnotherOrderBtn")}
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
            {t("backToDocSelectionBtn")}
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
          <h2>{t("myOrdersTitle")}</h2>
          <p>{t("myOrdersSub")}</p>
        </div>

        {ordersLoading && <p>{t("loadingOrders")}</p>}

        {ordersError && (
          <p className="form-message">{ordersError}</p>
        )}

        {recentPaymentAlert && (
          <div
            role="status"
            style={{
              marginBottom: "18px",
              padding: "16px",
              borderRadius: "12px",
              border: "2px solid #2C3540",
              backgroundColor: "#FFD21F",
              color: "#2C3540",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
              <strong>✓ {t("paymentSuccessTitle")} — {t("orderLabel")} #{recentPaymentAlert.orderCode}</strong>
              <button
                type="button"
                className="secondary-button"
                style={{ marginTop: 0 }}
                onClick={() => setRecentPaymentAlert(null)}
              >
                {t("closeBtn")}
              </button>
            </div>
            <p style={{ margin: "6px 0 10px" }}>{recentPaymentAlert.message}</p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center" }}>
              {recentPaymentAlert.otp && (
                <div
                  style={{
                    backgroundColor: "#2C3540",
                    color: "#FFD21F",
                    padding: "8px 14px",
                    borderRadius: "8px",
                    fontWeight: 800,
                    letterSpacing: "2px",
                  }}
                >
                  {t("collectionOtpLabel")}: <span>{recentPaymentAlert.otp}</span>
                </div>
              )}
              <button
                type="button"
                className="secondary-button"
                style={{ marginTop: 0 }}
                onClick={() =>
                  recentPaymentAlert.billData
                    ? setActiveBill(recentPaymentAlert.billData)
                    : openOrderBill(recentPaymentAlert.orderId)
                }
              >
                {t("viewBillBtn")}
              </button>
            </div>
          </div>
        )}

        {!ordersLoading && orders.length === 0 && (
          <div className="empty-state">
            <div>📋</div>
            <h3>{t("noOrdersYetTitle")}</h3>
            <p>{t("noOrdersYetSub")}</p>

            <button
              className="primary-button"
              disabled={!shopOpen}
              onClick={() => {
                resetOrderForm();
                setActivePage("new-order");
              }}
            >
              {t("createFirstOrderBtn")}
            </button>
          </div>
        )}

        {!ordersLoading && orders.map((order) => {
          const isSimulated =
            Boolean(order.is_simulated) ||
            order.payment_method === "TEST_MODE" ||
            order.payment_status === "simulated";
          const paymentLabel = isSimulated
            ? t("testModePaidLabel")
            : order.payment_status === "paid"
            ? t("paidLabel")
            : t("payAtShopLabel");
          const canViewBill =
            Boolean(order.bill_number) ||
            order.payment_status === "paid" ||
            order.payment_status === "simulated" ||
            normalizeStatus(order.status) === "COLLECTED";

          return (
            <article
              key={order.id}
              className="order-preview"
              style={{ marginBottom: "18px" }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0 }}>{t("orderLabel")}: {order.order_code}</h3>
                {isSimulated && (
                  <span
                    style={{
                      backgroundColor: "#FFD21F",
                      color: "#2C3540",
                      border: "1px solid #2C3540",
                      borderRadius: "999px",
                      padding: "4px 10px",
                      fontSize: "12px",
                      fontWeight: 700,
                    }}
                  >
                    {t("testModeBadge")}
                  </span>
                )}
              </div>

              <p>
                <strong>{t("statusLabel")}:</strong>{" "}
                {getStatusLabel(order.status)}
              </p>

              <p>
                <strong>{t("paymentLabel")}:</strong>{" "}
                {paymentLabel}
              </p>

              {Number.isFinite(Number(order.amount_paise)) && (
                <p><strong>{t("totalLabel")}:</strong> {formatRupees(Number(order.amount_paise) / 100)}</p>
              )}

              <p>
                <strong>{t("dateLabel")}:</strong>{" "}
                {new Date(order.created_at).toLocaleString()}
              </p>

              <p>
                <strong>{t("documentsCountLabel")}:</strong>{" "}
                {order.order_files?.length || 0}
              </p>

              {normalizeStatus(order.status) === "DRAFT" &&
                order.payment_status !== "paid" &&
                order.payment_status !== "simulated" && (
                  <div style={{ margin: "10px 0 14px" }}>
                    <button
                      type="button"
                      className="primary-button"
                      style={{ marginTop: 0 }}
                      onClick={() => resumeDraftOrderPayment(order)}
                    >
                      {t("completePaymentBtn")}
                    </button>
                  </div>
                )}

              {(order.payment_status === "paid" || order.payment_status === "simulated") &&
                !order.otp_verified_at &&
                normalizeStatus(order.status) !== "COLLECTED" && (
                  <div style={{ margin: "10px 0 14px", display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center" }}>
                    {orderOtps[order.id] ? (
                      <div
                        style={{
                          backgroundColor: "#2C3540",
                          color: "#FFD21F",
                          padding: "8px 14px",
                          borderRadius: "8px",
                          fontWeight: 800,
                          letterSpacing: "2px",
                        }}
                      >
                        {t("collectionOtpLabel")}: <span>{orderOtps[order.id]}</span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="secondary-button"
                        style={{ marginTop: 0 }}
                        disabled={otpBusyOrderId === order.id}
                        onClick={() => handleRecoverOrderOtp(order.id)}
                      >
                        {otpBusyOrderId === order.id ? t("recoveringOtpBtn") : t("recoverOtpBtn")}
                      </button>
                    )}
                  </div>
                )}

              {canViewBill && (
                <div style={{ margin: "10px 0 14px", display: "flex", flexWrap: "wrap", gap: "10px" }}>
                  <button
                    type="button"
                    className="primary-button"
                    style={{ marginTop: 0 }}
                    onClick={() => openOrderBill(order.id)}
                  >
                    {t("viewBillBtn")}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ marginTop: 0 }}
                    onClick={() => handleReorderSettings(order)}
                  >
                    ↻ {t("reorderBtn")}
                  </button>
                </div>
              )}

              {!canViewBill && (
                <div style={{ margin: "10px 0 14px" }}>
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ marginTop: 0 }}
                    onClick={() => handleReorderSettings(order)}
                  >
                    ↻ {t("reorderBtn")}
                  </button>
                </div>
              )}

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
                      ? t("colour")
                      : file.colour_mode === "mixed"
                        ? t("mixedPrinting")
                        : t("bw")}
                    {" · "}
                    {file.print_sides === "double"
                      ? t("doubleSidedLabel")
                      : t("singleSidedLabel")}
                    {" · "}
                    {file.copies} {t("copiesLabel")}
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
                      style={{ marginTop: 0 }}
                      onClick={() => openDocumentPreview(file)}
                    >
                      👁 {t("previewDocBtn")}
                    </button>

                    <button
                      type="button"
                      className="secondary-button"
                      style={{ marginTop: 0 }}
                      onClick={() =>
                        downloadDocument(
                          file.converted_storage_path || file.storage_path,
                          `${file.original_filename.replace(/\.[^.]+$/, "")}.pdf`
                        )
                      }
                    >
                      ↓ {t("downloadFinalPdfBtn")}
                    </button>

                    {file.colour_storage_path && (
                      <button
                        type="button"
                        className="secondary-button"
                        style={{ marginTop: 0 }}
                        onClick={() =>
                          downloadDocument(
                            file.colour_storage_path,
                            `${file.original_filename.replace(/\.[^.]+$/, "")}_Colour.pdf`
                          )
                        }
                      >
                        ↓ {t("downloadFinalPdfBtn")} ({t("colour")})
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </article>
          );
        })}

        <p style={{ marginTop: "16px", fontSize: "12px", fontWeight: 600 }}>
          {t("privacyRetentionNotice")}
        </p>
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
          backgroundColor: "#2C3540",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "16px",
        }}
      >
        <section
          role="dialog"
          aria-modal="true"
          aria-label={t("documentPreviewTitle")}
          style={{
            backgroundColor: "#DCE7F6",
            width: "100%",
            maxWidth: "1050px",
            height: "90vh",
            borderRadius: "14px",
            border: "2px solid #FFD21F",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          <header style={{
            padding: "15px 20px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            borderBottom: "2px solid #2C3540",
            backgroundColor: "#DCE7F6",
          }}>
            <div style={{ minWidth: 0 }}>
              <h3 style={{ margin: 0, color: "#2C3540" }}>
                {t("documentPreviewTitle")}
              </h3>

              <p style={{
                margin: "5px 0 0",
                color: "#2C3540",
                fontSize: "13px",
                overflowWrap: "anywhere",
              }}>
                {previewFile.name}
              </p>
            </div>

            <button
              type="button"
              onClick={closeDocumentPreview}
              aria-label={t("closePreviewBtn")}
              style={{
                border: "2px solid #2C3540",
                backgroundColor: "#FFD21F",
                borderRadius: "8px",
                padding: "9px 14px",
                fontSize: "20px",
                cursor: "pointer",
                color: "#2C3540",
                flexShrink: 0,
              }}
            >
              ×
            </button>
          </header>

          <div style={{
            flex: 1,
            minHeight: 0,
            backgroundColor: "#DCE7F6",
            display: "flex",
            justifyContent: "center",
            alignItems: "center",
          }}>
            {previewLoading && (
              <p style={{ color: "#2C3540" }}>
                {t("preparingPreviewMsg")}
              </p>
            )}

            {!previewLoading && previewError && (
              <div style={{
                padding: "25px",
                textAlign: "center",
              }}>
                <p style={{ color: "#2C3540", fontWeight: 700 }}>
                  {previewError}
                </p>

                <button
                  type="button"
                  onClick={closeDocumentPreview}
                  className="secondary-button"
                >
                  {t("closeBtn")}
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
                    backgroundColor: "#DCE7F6",
                  }}
                />
              )}
          </div>

          <footer style={{
            padding: "12px 18px",
            display: "flex",
            justifyContent: "flex-end",
            borderTop: "2px solid #2C3540",
            gap: "10px",
            backgroundColor: "#DCE7F6",
          }}>
            <button
              type="button"
              className="secondary-button"
              style={{ marginTop: 0 }}
              onClick={closeDocumentPreview}
            >
              {t("closePreviewBtn")}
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
        <div className="content-heading" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
          <div>
            <h2>{t("notificationsTitle")}</h2>
            <p>{t("notificationsSub")}</p>
          </div>
          {pushPermission !== "unsupported" && (
            <button
              type="button"
              className={pushPermission === "granted" ? "secondary-button" : "primary-button"}
              style={{ marginTop: 0, minHeight: "44px" }}
              onClick={handleEnablePushNotifications}
            >
              {pushPermission === "granted" ? t("pushEnabledBadge") : t("enablePushBtn")}
            </button>
          )}
        </div>

        {notificationsLoading && <p>{t("loadingOrders")}</p>}

        {!notificationsLoading && notifications.length === 0 ? (
          <div className="empty-state">
            <div>🔔</div>
            <h3>{t("noNotificationsTitle")}</h3>
            <p>{t("noNotificationsSub")}</p>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "18px" }}>
            {notifications.map((notif) => (
              <div
                key={notif.id}
                style={{
                  padding: "14px",
                  borderRadius: "10px",
                  border: "2px solid #2C3540",
                  backgroundColor: notif.is_read ? "#DCE7F6" : "#FFD21F",
                  color: "#2C3540",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "10px",
                }}
              >
                <div>
                  <strong>{t("orderLabel")} #{notif.order_code || notif.order_id}</strong>{" "}
                  — <span>{getStatusLabel(notif.status || notif.event_type)}</span>
                  <p style={{ margin: "4px 0 0", fontSize: "14px", fontWeight: 600 }}>
                    {notif.message}
                  </p>
                  <p style={{ margin: "4px 0 0", fontSize: "12px" }}>
                    {notif.created_at ? new Date(notif.created_at).toLocaleString() : ""}
                  </p>
                </div>
                {!notif.is_read && (
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ marginTop: 0 }}
                    onClick={() => markNotificationRead(notif.id)}
                  >
                    {t("markReadBtn")}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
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
          <h2>{t("myProfileTitle")}</h2>
          <p>{t("myProfileSub")}</p>
        </div>

        <div className="profile-details">
          <div className="profile-large-avatar">
            {studentName.charAt(0).toUpperCase()}
          </div>

          <div className="profile-field">
            <span>{t("fullNameLabel")}</span>
            <strong>{studentName}</strong>
          </div>

          <div className="profile-field">
            <span>{t("emailLabel")}</span>
            <strong>{user?.email || "—"}</strong>
          </div>

          <div className="profile-field">
            <span>{t("accountTypeLabel")}</span>
            <strong>{t("studentRoleValue")}</strong>
          </div>

          <div className="profile-field">
            <span>{t("accountIdLabel")}</span>
            <strong>{user?.id || "—"}</strong>
          </div>

          <div className="profile-field">
            <span>{t("walletBalanceLabel")}</span>
            <strong>{walletBalancePaise !== null ? formatRupees(walletBalancePaise / 100) : "—"}</strong>
            <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", marginTop: "8px" }}>
              <button type="button" className="primary-button" style={{ marginTop: 0 }} onClick={openAddMoneyModal}>
                {t("addMoneyBtn")}
              </button>
              <button
                type="button"
                className="secondary-button"
                style={{ marginTop: 0 }}
                onClick={() => {
                  loadWalletBalance();
                  loadWalletTransactions(true);
                }}
              >
                {t("refreshHistoryBtn")} ↻
              </button>
            </div>
          </div>
        </div>

        <div style={{ marginTop: "24px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
            <h3 style={{ margin: 0 }}>{t("walletTxHistoryTitle")}</h3>
            <button
              type="button"
              className="secondary-button"
              style={{ marginTop: 0 }}
              onClick={() => loadWalletTransactions(true)}
            >
              {t("refreshHistoryBtn")}
            </button>
          </div>
          {walletTxLoading && <p>{t("loadingOrders")}</p>}
          {!walletTxLoading && walletTransactions.length === 0 ? (
            <p style={{ marginTop: "10px" }}>{t("noWalletTxMsg")}</p>
          ) : (
            <div style={{ display: "grid", gap: "10px", marginTop: "12px" }}>
              {walletTransactions.map((tx) => {
                const isCredit = String(tx.transaction_type || "").toLowerCase() === "credit";
                const isSim = Boolean(tx.is_simulated);
                return (
                  <div
                    key={tx.id}
                    style={{
                      padding: "12px 14px",
                      border: "2px solid #2C3540",
                      borderRadius: "10px",
                      backgroundColor: "#DCE7F6",
                      color: "#2C3540",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: "10px",
                    }}
                  >
                    <div>
                      <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                        <strong>{tx.display_label || tx.description || tx.source}</strong>
                        {isSim && (
                          <span
                            style={{
                              backgroundColor: "#FFD21F",
                              color: "#2C3540",
                              border: "1px solid #2C3540",
                              borderRadius: "999px",
                              padding: "2px 8px",
                              fontSize: "11px",
                              fontWeight: 800,
                            }}
                          >
                            {t("testCreditHistoryBadge")}
                          </span>
                        )}
                      </div>
                      <p style={{ margin: "4px 0 0", fontSize: "12px" }}>
                        {tx.created_at ? new Date(tx.created_at).toLocaleString() : ""} ·{" "}
                        {tx.payment_method || tx.source || "wallet"} ·{" "}
                        {isSim ? t("walletTopupSimulated") : tx.transaction_status || "completed"}
                      </p>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <strong style={{ fontSize: "16px" }}>
                        {isCredit ? "+" : "-"}{formatRupees(Number(tx.amount_paise || 0) / 100)}
                      </strong>
                      {Number.isFinite(Number(tx.balance_after_paise)) && (
                        <p style={{ margin: "2px 0 0", fontSize: "12px" }}>
                          {t("walletBalanceLabel")}: {formatRupees(Number(tx.balance_after_paise) / 100)}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    );
  }

  function renderHelpSupport() {
    return (
      <section className="page-card">
        <div className="content-heading">
          <h2>{t("helpSupportTitle")}</h2>
          <p>{t("helpSupportSub")}</p>
        </div>

        <div style={{ display: "grid", gap: "14px", marginTop: "20px" }}>
          <article className="selected-file">
            <h3>{t("helpStep1Title")}</h3>
            <p>{t("helpStep1Body")}</p>
          </article>
          <article className="selected-file">
            <h3>{t("helpStep2Title")}</h3>
            <p>{t("helpStep2Body")}</p>
          </article>
          <article className="selected-file">
            <h3>{t("helpStep3Title")}</h3>
            <p>{t("helpStep3Body")}</p>
          </article>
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

      case "help":
        return renderHelpSupport();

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
          <ZenvovaLogo size={38} />
        </div>

        <p className="sidebar-label">{t("studentMenu")}</p>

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
          ↪ {t("signOutBtn")}
        </button>
      </aside>

      <section className="dashboard-main">
        <header className="dashboard-header">
          <div>
            <p className="dashboard-label">{t("studentPortalTitle")}</p>
            <h2>{pageTitles[activePage]}</h2>
          </div>

          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
            {pwaInstallPrompt && (
              <button
                type="button"
                className="primary-button"
                style={{ marginTop: 0, minHeight: "44px" }}
                onClick={handleInstallPwaClick}
              >
                + {t("installPwaBtn")}
              </button>
            )}

            <div className="student-profile">
              <div className="student-avatar">
                {studentName.charAt(0).toUpperCase()}
              </div>

              <div>
                <strong>{studentName}</strong>
                <p>{user?.email}</p>
              </div>
            </div>
          </div>
        </header>

        {!isOnline && (
          <div
            role="status"
            style={{
              marginBottom: "14px",
              padding: "12px 16px",
              borderRadius: "10px",
              backgroundColor: "#2C3540",
              color: "#FFD21F",
              border: "2px solid #FFD21F",
              fontWeight: 800,
            }}
          >
            {t("offlineConnectionBanner")}
          </div>
        )}

        {notificationPopup && (
          <div
            role="alert"
            style={{
              marginBottom: "16px",
              padding: "14px 16px",
              borderRadius: "12px",
              backgroundColor: "#FFD21F",
              color: "#2C3540",
              border: "2px solid #2C3540",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "12px",
            }}
          >
            <div>
              <strong style={{ display: "block", fontSize: "15px" }}>
                🔔 {notificationPopup.title || `${t("orderLabel")} #${notificationPopup.order_code || notificationPopup.order_id}`}
              </strong>
              <p style={{ margin: "4px 0 0", fontSize: "14px", fontWeight: 700 }}>
                {notificationPopup.message}
              </p>
            </div>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="secondary-button"
                style={{ marginTop: 0, minHeight: "44px" }}
                onClick={() => {
                  markNotificationRead(notificationPopup.id);
                  setNotificationPopup(null);
                  setActivePage("orders");
                }}
              >
                {t("viewMyOrdersBtn")}
              </button>
              <button
                type="button"
                className="secondary-button"
                style={{ marginTop: 0, minHeight: "44px" }}
                onClick={() => {
                  markNotificationRead(notificationPopup.id);
                  setNotificationPopup(null);
                }}
              >
                {t("closeBtn")}
              </button>
            </div>
          </div>
        )}

        {renderPage()}

        {renderDocumentPreview()}

        {addMoneyOpen && (
          <div
            role="presentation"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeAddMoneyModal();
            }}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 9998,
              backgroundColor: "#2C3540",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "16px",
            }}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-label={t("addMoneyModalTitle")}
              style={{
                backgroundColor: "#DCE7F6",
                color: "#2C3540",
                width: "min(540px, 100%)",
                maxHeight: "90vh",
                overflowY: "auto",
                borderRadius: "14px",
                border: "2px solid #FFD21F",
                padding: "20px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", borderBottom: "2px solid #2C3540", paddingBottom: "12px" }}>
                <h2 style={{ margin: 0 }}>{t("addMoneyModalTitle")}</h2>
                <button
                  type="button"
                  className="secondary-button"
                  style={{ marginTop: 0 }}
                  disabled={addMoneyBusy || addMoneyStatus === "verifying"}
                  onClick={closeAddMoneyModal}
                >
                  {t("closeBtn")}
                </button>
              </div>

              <div style={{ marginTop: "14px", padding: "12px 14px", borderRadius: "10px", backgroundColor: "#2C3540", color: "#DCE7F6", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                <span>{t("currentBalanceLabel")}</span>
                <strong style={{ color: "#FFD21F", fontSize: "18px" }}>
                  {walletBalancePaise !== null ? formatRupees(walletBalancePaise / 100) : "—"}
                </strong>
              </div>

              {addMoneyQr && addMoneyStatus === "qr_waiting" ? (
                <div style={{ marginTop: "16px", textAlign: "center" }}>
                  <h3 style={{ margin: "0 0 6px" }}>{t("scanWalletQrTitle")}</h3>
                  <p style={{ margin: "0 0 12px", fontSize: "13px" }}>{t("scanWalletQrHint")}</p>
                  <img
                    src={addMoneyQr.image_url}
                    alt="Wallet Top-Up Dynamic QR"
                    style={{ width: "min(250px, 100%)", height: "auto", display: "block", margin: "0 auto 12px", border: "2px solid #2C3540", borderRadius: "10px", backgroundColor: "#DCE7F6" }}
                  />
                  <p style={{ fontWeight: 700, margin: "6px 0" }}>
                    {t("amountToPayLabel")}: {formatRupees(Number(addMoneyQr.amount || 0) / 100)}
                  </p>
                  <p style={{ fontWeight: 700, margin: "6px 0" }}>
                    {t("statusLabel")}: {t("walletTopupPending")}
                  </p>
                  <div style={{ display: "flex", justifyContent: "center", gap: "10px", flexWrap: "wrap", marginTop: "12px" }}>
                    <button type="button" className="primary-button" style={{ marginTop: 0 }} disabled={addMoneyBusy} onClick={handleCheckWalletQr}>
                      {t("checkQrNowBtn")}
                    </button>
                    <button type="button" className="secondary-button" style={{ marginTop: 0 }} disabled={addMoneyBusy} onClick={handleCloseWalletQr}>
                      {t("cancelQrBtn")}
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleConfirmAddMoney} style={{ marginTop: "16px", display: "grid", gap: "14px" }}>
                  <div className="form-field">
                    <label htmlFor="add-money-amount">{t("enterAmountLabel")}</label>
                    <input
                      id="add-money-amount"
                      type="number"
                      min="1"
                      max="10000"
                      step="1"
                      placeholder={t("enterAmountPlaceholder")}
                      value={addMoneyAmount}
                      disabled={addMoneyBusy || addMoneyStatus === "verifying"}
                      onChange={(e) => {
                        setAddMoneyAmount(e.target.value);
                        if (addMoneyStatus !== "idle") {
                          setAddMoneyStatus("idle");
                          setAddMoneyMessage("");
                        }
                      }}
                    />
                  </div>

                  <div>
                    <span style={{ display: "block", fontSize: "13px", fontWeight: 700, marginBottom: "8px" }}>
                      {t("quickAmountsLabel")}
                    </span>
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                      {[50, 100, 200, 500].map((amt) => (
                        <button
                          key={amt}
                          type="button"
                          className={Number(addMoneyAmount) === amt ? "primary-button" : "secondary-button"}
                          style={{ marginTop: 0 }}
                          disabled={addMoneyBusy || addMoneyStatus === "verifying"}
                          onClick={() => {
                            setAddMoneyAmount(String(amt));
                            if (addMoneyStatus === "success" || addMoneyStatus === "simulated" || addMoneyStatus === "failed") {
                              setAddMoneyAttemptKey(makeTopupKey());
                            }
                            setAddMoneyStatus("idle");
                            setAddMoneyMessage("");
                          }}
                        >
                          ₹{amt}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <span style={{ display: "block", fontSize: "13px", fontWeight: 700, marginBottom: "8px" }}>
                      {t("selectPaymentMethodLabel")}
                    </span>
                    <div style={{ display: "grid", gap: "8px" }}>
                      {[
                        ["razorpay_qr", t("methodQrLabel"), t("methodQrDesc")],
                        ["razorpay_checkout", t("methodRazorpayLabel"), t("methodRazorpayDesc")],
                        ...(paymentConfig?.test_mode_available
                          ? [["test_mode", t("methodTestModeLabel"), t("walletTestModeConfirmDesc")]]
                          : []),
                      ].map(([methodId, label, desc]) => (
                        <label
                          key={methodId}
                          style={{
                            display: "flex",
                            gap: "10px",
                            alignItems: "flex-start",
                            padding: "10px 12px",
                            borderRadius: "10px",
                            border: "2px solid #2C3540",
                            backgroundColor: addMoneyMethod === methodId ? "#FFD21F" : "#DCE7F6",
                            color: "#2C3540",
                            cursor: "pointer",
                          }}
                        >
                          <input
                            type="radio"
                            name="wallet_topup_method"
                            checked={addMoneyMethod === methodId}
                            disabled={addMoneyBusy || addMoneyStatus === "verifying"}
                            onChange={() => {
                              setAddMoneyMethod(methodId);
                              if (addMoneyStatus === "success" || addMoneyStatus === "simulated" || addMoneyStatus === "failed") {
                                setAddMoneyAttemptKey(makeTopupKey());
                              }
                              setAddMoneyStatus("idle");
                              setAddMoneyMessage("");
                            }}
                          />
                          <div>
                            <strong style={{ display: "block" }}>{label}</strong>
                            <span style={{ fontSize: "12px" }}>{desc}</span>
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>

                  {addMoneyMethod === "test_mode" && paymentConfig?.test_mode_available && (
                    <div style={{ padding: "12px", borderRadius: "10px", backgroundColor: "#2C3540", color: "#FFD21F", border: "2px solid #FFD21F" }}>
                      <strong style={{ display: "block" }}>{t("walletTestModeBanner")}</strong>
                      <span style={{ fontSize: "13px", color: "#DCE7F6" }}>{t("walletTestModeConfirmDesc")}</span>
                    </div>
                  )}

                  <button
                    type="submit"
                    className="primary-button"
                    style={{ marginTop: 0 }}
                    disabled={addMoneyBusy || addMoneyStatus === "verifying" || addMoneyStatus === "checkout_open"}
                  >
                    {addMoneyBusy || addMoneyStatus === "verifying" ? t("confirmingPaymentBtn") : t("confirmPaymentBtn")}
                  </button>
                </form>
              )}

              {addMoneyStatus !== "idle" && (
                <div
                  style={{
                    marginTop: "14px",
                    padding: "12px",
                    borderRadius: "10px",
                    border: "2px solid #2C3540",
                    backgroundColor: addMoneyStatus === "simulated" || addMoneyStatus === "success" ? "#FFD21F" : "#2C3540",
                    color: addMoneyStatus === "simulated" || addMoneyStatus === "success" ? "#2C3540" : "#FFD21F",
                    fontWeight: 700,
                  }}
                >
                  <div>
                    {t("statusLabel")}:{" "}
                    {addMoneyStatus === "simulated"
                      ? t("walletTopupSimulated")
                      : addMoneyStatus === "success"
                      ? t("walletTopupSuccess")
                      : addMoneyStatus === "failed"
                      ? t("walletTopupFailed")
                      : t("walletTopupPending")}
                  </div>
                  {addMoneyMessage && <p style={{ margin: "6px 0 0", fontSize: "13px" }}>{addMoneyMessage}</p>}
                </div>
              )}
            </section>
          </div>
        )}

        {orderPaymentModalOpen && submittedOrder?.id && (
          <div
            role="presentation"
            onClick={(e) => {
              if (e.target === e.currentTarget && !paymentBusy && paymentStatus !== "verifying") {
                setOrderPaymentModalOpen(false);
              }
            }}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 9997,
              backgroundColor: "#2C3540",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "16px",
            }}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-label={t("completePaymentTitle")}
              style={{
                backgroundColor: "#DCE7F6",
                color: "#2C3540",
                width: "min(620px, 100%)",
                maxHeight: "90vh",
                overflowY: "auto",
                borderRadius: "14px",
                border: "2px solid #FFD21F",
                padding: "20px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", borderBottom: "2px solid #2C3540", paddingBottom: "12px" }}>
                <h2 style={{ margin: 0 }}>{t("completePaymentTitle")} — {submittedOrder.order_code}</h2>
                <button
                  type="button"
                  className="secondary-button"
                  style={{ marginTop: 0 }}
                  disabled={paymentBusy || paymentStatus === "verifying"}
                  onClick={() => setOrderPaymentModalOpen(false)}
                >
                  {t("closeBtn")}
                </button>
              </div>
              {renderPaymentSection()}
            </section>
          </div>
        )}

        <BillModal bill={activeBill} onClose={() => setActiveBill(null)} />

        <footer className="dashboard-footer">
          {t("portalFooter")}
        </footer>
      </section>
    </main>
  );
}

export default Dashboard;
