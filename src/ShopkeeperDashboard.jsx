import DownloadBill from "./DownloadBill";
import PrintManagement from "./PrintManagement";
import { useEffect, useState } from "react";
import { supabase } from "./supabaseClient";
import { useI18n } from "./i18n";
import BillModal from "./BillModal";
import {ArrowRight, ChartColumn, ChevronRight, CircleCheck, Inbox, KeyRound, LayoutDashboard, Printer, Settings, Store, Tags, Truck, UserRound, X} from "lucide-react";
import {AppShell, Sheet, Button, Input, StatusBadge, Skeleton, EmptyState, Toast, AccountTools} from "./Workspace";
import DataTable from "./DataTable";
import "./ShopkeeperDashboard.css";

const API_BASE = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000";

const DEFAULT_RATES = {
  printing: {
    A4: { bw: { single: 2, double: 3 }, colour: { single: 10, double: 15 } },
    A3: { bw: { single: 5, double: 7 }, colour: { single: 20, double: 30 } },
  },
  finishing: {
    none: 0,
    single_staple: 0,
    three_staples: 5,
    soft_binding: 30,
    spiral_binding: 60,
  },
};

function copyRates(rawRates) {
  const { printing, finishing } = rawRates || DEFAULT_RATES;
  return structuredClone({ printing, finishing });
}

export default function ShopkeeperDashboard({ user, onLogout }) {
  const { t, lang, normalizeStatus, translateStatus } = useI18n();
  const ta=lang==="ta";
  const [selectedId,setSelectedId]=useState(null);
  const [activeTab, setActiveTab] = useState("overview");
  const [orders, setOrders] = useState([]);
  const [shopOpen, setShopOpen] = useState(true);
  const [shopUpdatedAt, setShopUpdatedAt] = useState(null);
  const [rates, setRates] = useState(DEFAULT_RATES);
  const [draftRates, setDraftRates] = useState(DEFAULT_RATES);
  const [pricingUpdatedAt, setPricingUpdatedAt] = useState(null);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState("");
  const [statusBusyId, setStatusBusyId] = useState(null);

  const [orderSearchQuery, setOrderSearchQuery] = useState("");
  const [orderSearchResults, setOrderSearchResults] = useState(null);
  const [orderSearching, setOrderSearching] = useState(false);
  const [orderSearchError, setOrderSearchError] = useState("");

  const [otpModalOrder, setOtpModalOrder] = useState(null);
  const [otpModalCode, setOtpModalCode] = useState("");
  const [otpModalError, setOtpModalError] = useState("");
  const [otpModalBusy, setOtpModalBusy] = useState(false);

  const [otpInputs, setOtpInputs] = useState({});
  const [otpSearchQuery, setOtpSearchQuery] = useState("");
  const [otpSearchResults, setOtpSearchResults] = useState([]);
  const [otpSearching, setOtpSearching] = useState(false);
  const [otpStatusFeedback, setOtpStatusFeedback] = useState("");
  const [activeBill, setActiveBill] = useState(null);
  const [pdfPreviewState, setPdfPreviewState] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [analyticsError, setAnalyticsError] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  async function apiCall(path, options = {}) {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {}),
      },
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      if (typeof onLogout === "function") {
        onLogout();
      }
      throw new Error(body.detail || t("unauthorizedShopkeeper"));
    }
    if (!res.ok) throw new Error(body.detail || "Request failed");
    return body;
  }

  async function loadAll(silent = false, activeSearchQ = null) {
    if (!silent) setLoading(true);
    try {
      const [ordersRes, shopRes, pricingRes] = await Promise.all([
        apiCall("/shopkeeper/orders"),
        apiCall("/shop/status"),
        apiCall("/pricing"),
      ]);
      const loadedOrders = ordersRes.orders || [];
      setOrders(loadedOrders);
      setShopOpen(Boolean(shopRes.is_open));
      setShopUpdatedAt(shopRes.updated_at || null);
      if (pricingRes.rates) {
        const normalizedRates = copyRates(pricingRes.rates);
        setRates(normalizedRates);
        setDraftRates(JSON.parse(JSON.stringify(normalizedRates)));
        setPricingUpdatedAt(pricingRes.updated_at || null);
      }
      const qToRefresh = activeSearchQ !== null ? activeSearchQ : (orderSearchResults !== null ? orderSearchQuery.trim() : "");
      if (qToRefresh) {
        const searchRes = await apiCall(`/shopkeeper/orders/search?q=${encodeURIComponent(qToRefresh)}`);
        setOrderSearchResults(searchRes.orders || []);
      }
    } catch (err) {
      if (!silent) setToast(err.message);
    } finally {
      if (!silent) setLoading(false);
    }
  }

  useEffect(() => {
    loadAll(false);
    const channel = supabase
      .channel("xenova-shopkeeper-orders")
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, () => {
        loadAll(true);
      })
      .subscribe();

    const onFocus = () => loadAll(true);
    window.addEventListener("focus", onFocus);

    const pollTimer = window.setInterval(() => {
      loadAll(true);
    }, 15000);

    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(pollTimer);
      supabase.removeChannel(channel);
    };
  }, []);

  async function toggleShopStatus(nextOpen) {
    try {
      const res = await apiCall("/shop/status", {
        method: "PUT",
        body: JSON.stringify({ is_open: nextOpen }),
      });
      setShopOpen(Boolean(res.is_open));
      setShopUpdatedAt(res.updated_at);
      setToast(`${t("shopLabel")}: ${res.is_open ? t("shopOpen") : t("shopClosed")}`);
    } catch (err) {
      setToast(err.message);
    }
  }

  async function savePricing() {
    if (!window.confirm(t("confirmSavePrices"))) return;
    try {
      const res = await apiCall("/pricing", {
        method: "PUT",
        body: JSON.stringify({ rates: draftRates }),
      });
      const normalizedResRates = copyRates(res.rates);
      setRates(normalizedResRates);
      setDraftRates(JSON.parse(JSON.stringify(normalizedResRates)));
      setPricingUpdatedAt(res.updated_at);
      setToast(t("pricesUpdatedToast"));
    } catch (err) {
      setToast(err.message);
    }
  }

  async function restoreDefaultPricing() {
    if (!window.confirm(t("confirmRestoreDefaults"))) return;
    try {
      const res = await apiCall("/pricing/restore-defaults", { method: "POST" });
      const normalizedResRates = copyRates(res.rates);
      setRates(normalizedResRates);
      setDraftRates(JSON.parse(JSON.stringify(normalizedResRates)));
      setPricingUpdatedAt(res.updated_at);
      setToast(t("defaultsRestoredToast"));
    } catch (err) {
      setToast(err.message);
    }
  }

  async function updateOrderStatus(orderId, status) {
    setStatusBusyId(orderId);
    try {
      const res = await apiCall(`/shopkeeper/orders/${orderId}/status`, {
        method: "PUT",
        body: JSON.stringify({ status }),
      });
      setToast(`${t("orderLabel")}: ${translateStatus(res.status || status)}`);
      await loadAll(true);
      if (activeTab === "otp") {
        await searchOrdersForOtp();
      }
    } catch (err) {
      setToast(err.message);
    } finally {
      setStatusBusyId(null);
    }
  }

  async function handleOrderSearch(event) {
    if (event) event.preventDefault();
    const q = orderSearchQuery.trim();
    if (!q) {
      setOrderSearchError(t("invalidSearchMsg"));
      setOrderSearchResults(null);
      return;
    }
    setOrderSearching(true);
    setOrderSearchError("");
    try {
      const res = await apiCall(`/shopkeeper/orders/search?q=${encodeURIComponent(q)}`);
      setOrderSearchResults(res.orders || []);
    } catch (err) {
      setOrderSearchError(err.message);
      setToast(err.message);
    } finally {
      setOrderSearching(false);
    }
  }

  function clearOrderSearch() {
    setOrderSearchQuery("");
    setOrderSearchResults(null);
    setOrderSearchError("");
  }

  async function loadAnalytics(startVal = dateFrom, endVal = dateTo) {
    setAnalyticsLoading(true);
    setAnalyticsError("");
    try {
      const params = new URLSearchParams();
      if (startVal && startVal.trim()) params.set("start_date", startVal.trim());
      if (endVal && endVal.trim()) params.set("end_date", endVal.trim());
      const qs = params.toString();
      const res = await apiCall(`/shopkeeper/analytics${qs ? `?${qs}` : ""}`);
      setAnalytics(res);
    } catch (err) {
      setAnalyticsError(err.message || "Unable to load analytics.");
    } finally {
      setAnalyticsLoading(false);
    }
  }

  function openOtpModal(order) {
    setOtpModalOrder(order);
    setOtpModalCode("");
    setOtpModalError("");
  }

  async function submitOtpModal(event) {
    if (event) event.preventDefault();
    if (!otpModalOrder) return;
    const otp = otpModalCode.trim();
    if (!/^\d{6}$/.test(otp)) {
      setOtpModalError(t("invalidOtpMsg"));
      return;
    }
    setOtpModalBusy(true);
    setOtpModalError("");
    try {
      const res = await apiCall(`/orders/${otpModalOrder.id}/verify-otp`, {
        method: "POST",
        body: JSON.stringify({ otp }),
      });
      setToast(t("otpVerifiedToast"));
      setOtpModalOrder(null);
      setOtpModalCode("");
      if (res.bill) {
        setActiveBill(res.bill.bill_data || res.bill);
      }
      await loadAll(true);
      if (activeTab === "otp") {
        await searchOrdersForOtp();
      }
    } catch (err) {
      setOtpModalError(err.message);
      setToast(err.message);
    } finally {
      setOtpModalBusy(false);
    }
  }

  async function searchOrdersForOtp(event) {
    if (event) event.preventDefault();
    setOtpSearching(true);
    setOtpStatusFeedback("");
    try {
      const res = await apiCall(`/shopkeeper/orders/search?q=${encodeURIComponent(otpSearchQuery.trim())}`);
      setOtpSearchResults(res.orders || []);
    } catch (err) {
      setOtpStatusFeedback(err.message);
      setToast(err.message);
    } finally {
      setOtpSearching(false);
    }
  }

  async function verifyOtp(orderId) {
    const otp = (otpInputs[orderId] || "").trim();
    if (!/^\d{6}$/.test(otp)) {
      setToast(t("invalidOtpMsg"));
      setOtpStatusFeedback(t("invalidOtpMsg"));
      return;
    }
    try {
      const res = await apiCall(`/orders/${orderId}/verify-otp`, {
        method: "POST",
        body: JSON.stringify({ otp }),
      });
      setToast(t("otpVerifiedToast"));
      setOtpStatusFeedback(t("otpVerifiedToast"));
      setOtpInputs((prev) => ({ ...prev, [orderId]: "" }));
      if (res.bill) {
        setActiveBill(res.bill.bill_data || res.bill);
      }
      await loadAll(true);
      if (activeTab === "otp") {
        await searchOrdersForOtp();
      }
    } catch (err) {
      setToast(err.message);
      setOtpStatusFeedback(err.message);
    }
  }

  async function confirmCollection(orderId) {
    try {
      const res = await apiCall(`/shopkeeper/orders/${orderId}/confirm-collection`, { method: "POST" });
      setToast(t("collectionConfirmedToast"));
      if (res.bill) setActiveBill(res.bill.bill_data || res.bill);
      await loadAll(true);
    } catch (err) {
      setToast(err.message);
    }
  }

  async function openFinalPdf(orderId, fileId = null, variant = null) {
    setPdfPreviewState({ loading: true, url: null, error: "", filename: "" });
    try {
      const params = new URLSearchParams();
      if (fileId) params.set("file_id", fileId);
      if (variant) params.set("variant", variant);
      const q = params.toString() ? `?${params.toString()}` : "";
      const res = await apiCall(`/orders/${orderId}/final-pdf${q}`);
      setPdfPreviewState({
        loading: false,
        url: res.signed_url,
        error: "",
        filename: res.original_filename || t("finalPdfTitle"),
      });
    } catch (err) {
      setPdfPreviewState({
        loading: false,
        url: null,
        error: err.message || "Final PDF is unavailable or expired.",
        filename: "",
      });
      setToast(err.message);
    }
  }

  async function openBill(orderId) {
    try {
      const res = await apiCall(`/orders/${orderId}/bill`);
      setActiveBill(res.bill?.bill_data || res.bill);
    } catch (err) {
      setToast(err.message);
    }
  }

  const newOrders = orders.filter((o) => normalizeStatus(o.status) === "CONFIRMED");
  const printingOrders = orders.filter((o) => normalizeStatus(o.status) === "PRINTING");
  const readyOrders = orders.filter((o) => normalizeStatus(o.status) === "PRINTED — OUT FOR DELIVERY");
  const collectedOrders = orders.filter((o) => normalizeStatus(o.status) === "COLLECTED");

  const visibleOrders =
    activeTab === "new"
      ? newOrders
      : activeTab === "printing"
      ? printingOrders
      : activeTab === "ready"
      ? readyOrders
      : activeTab === "collected"
      ? collectedOrders
      : orders.filter((o) => normalizeStatus(o.status) !== "DRAFT");

  const finishingKeys = ["none", "single_staple", "three_staples", "soft_binding", "spiral_binding"];

  function renderOrderCard(order) {
    const currentStatus = normalizeStatus(order.status);
    const isPaid = order.payment_status === "paid" || order.payment_status === "simulated";
    const files = Array.isArray(order.order_files) ? order.order_files : [];
    const firstFile = files[0] || {};
    const orderTotalRupees =
      order.amount_paise !== undefined && order.amount_paise !== null
        ? Number(order.amount_paise) / 100
        : Number(order.total_amount || order.amount || 0);
    const isSimulated =
      Boolean(order.is_simulated) ||
      order.payment_method === "TEST_MODE" ||
      order.payment_status === "simulated";
    const paymentText = isSimulated
      ? t("testModePaidLabel")
      : order.payment_status === "paid"
      ? t("paidLabel")
      : t("payAtShopLabel");

    return (
      <div key={order.id} className="xnv-order-card">
        <div className="xnv-order-top">
          <div>
            <strong>{t("orderLabel")} #{order.order_code || order.order_number || order.id}</strong>
            <span className="xnv-muted">
              {" "}• {order.created_at ? new Date(order.created_at).toLocaleString() : ""}
            </span>
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
            {isSimulated && (
              <span className="xnv-badge" style={{ backgroundColor: "var(--blue)", color: "var(--ink)", border: "1px solid var(--line)" }}>
                {t("testModeBadge")}
              </span>
            )}
            <StatusBadge status={order.status}/>
          </div>
        </div>

        <div className="xnv-order-meta">
          <p>
            <strong>{t("studentIdLabel")}:</strong> {order.student_name || order.student_email || order.student_id || "—"}
          </p>
          <p>
            <strong>{t("fileLabel")}:</strong>{" "}
            {firstFile.original_filename || order.original_filename || order.file_name || "Converted PDF"}
          </p>
          <p>
            <strong>{t("settingsLabel")}:</strong> {firstFile.paper_size || order.paper_size || "A4"} •{" "}
            {firstFile.colour_mode || order.print_type || "bw"} •{" "}
            {firstFile.print_sides || order.sides || "single"} • {t("copiesLabel")}:{" "}
            {firstFile.copies || order.copies || 1} • {t("finishingLabel")}:{" "}
            {t(`finishing_${firstFile.finishing || order.finishing || "none"}`)}
          </p>
          {order.special_instructions && (
            <p><strong>{t("specialInstructionsLabel")}:</strong> {order.special_instructions}</p>
          )}
          <p>
            <strong>{t("totalLabel")}:</strong> ₹{orderTotalRupees.toFixed(2)} •{" "}
            <strong>{t("paymentLabel")}:</strong> {paymentText}
            {order.payment_method ? ` (${order.payment_method})` : ""}
          </p>
          {(order.qr_info || order.razorpay_payment_id) && (
            <p>
              <strong>{t("qrInfoLabel")}:</strong>{" "}
              {order.razorpay_payment_id ? `Payment ID: ${order.razorpay_payment_id} ` : ""}
              {order.qr_info ? `QR: ${order.qr_info.qr_code_id} (${order.qr_info.qr_status})` : ""}
            </p>
          )}
        </div>

        <div className="xnv-row">
          {files.length > 0 ? (
            files.map((f) => (
              <span key={f.id} style={{ display: "inline-flex", gap: "8px", flexWrap: "wrap" }}>
                <button className="xnv-btn" onClick={() => openFinalPdf(order.id, f.id, "bw")}>
                  {t("previewDownloadPdf")} ({f.original_filename})
                </button>
                {f.colour_storage_path && (
                  <button className="xnv-btn" onClick={() => openFinalPdf(order.id, f.id, "colour")}>
                    {t("previewDownloadPdf")} ({t("colour")})
                  </button>
                )}
              </span>
            ))
          ) : (
            <button className="xnv-btn" onClick={() => openFinalPdf(order.id)}>
              {t("previewDownloadPdf")}
            </button>
          )}

          <button
            className={`xnv-btn ${
              currentStatus === "PRINTING" ? "active-status" : "primary"
            }`}
            disabled={!isPaid || currentStatus !== "CONFIRMED" || statusBusyId === order.id}
            onClick={() => updateOrderStatus(order.id, "PRINTING")}
          >
            {translateStatus("PRINTING")}
          </button>

          <button
            className={`xnv-btn ${
              currentStatus === "PRINTED — OUT FOR DELIVERY" ? "active-status" : "primary"
            }`}
            disabled={!isPaid || currentStatus !== "PRINTING" || statusBusyId === order.id}
            onClick={() => updateOrderStatus(order.id, "PRINTED — OUT FOR DELIVERY")}
          >
            {translateStatus("PRINTED — OUT FOR DELIVERY")}
          </button>

          <button
            className={`xnv-btn ${
              currentStatus === "COLLECTED" ? "active-status" : "primary"
            }`}
            disabled={
              !isPaid ||
              currentStatus !== "PRINTED — OUT FOR DELIVERY" ||
              statusBusyId === order.id
            }
            onClick={() =>
              order.otp_verified_at ? confirmCollection(order.id) : openOtpModal(order)
            }
          >
            {translateStatus("COLLECTED")}
          </button>

          {activeTab === "otp" &&
            currentStatus === "PRINTED — OUT FOR DELIVERY" &&
            !order.otp_verified_at &&
            isPaid && (
              <div className="xnv-otp-box">
                <input
                  type="text"
                  maxLength={6}
                  inputMode="numeric"
                  placeholder={t("otpPlaceholder")}
                  value={otpInputs[order.id] || ""}
                  onChange={(e) => setOtpInputs({ ...otpInputs, [order.id]: e.target.value })}
                />
                <button className="xnv-btn primary" onClick={() => verifyOtp(order.id)}>
                  {t("verifyOtpBtn")}
                </button>
              </div>
            )}

          <DownloadBill order={order}/>
          {(order.bill_number ||
            order.payment_status === "paid" ||
            order.payment_status === "simulated" ||
            currentStatus === "COLLECTED") && (
            <button className="xnv-btn" onClick={() => openBill(order.id)}>
              {t("viewPrintBillBtn")}
            </button>
          )}
        </div>
      </div>
    );
  }

  const tabs = [
    ["overview",t("navOverview"),LayoutDashboard],
    ["new",t("navNewOrders"),Inbox,newOrders.length],
    ["printing",t("navPrintingQueue"),Printer,printingOrders.length],
    ["management",ta?"அச்சு மேலாண்மை":"Print Management",Printer],
    ["ready",ta?"விநியோகம்":"Out for delivery",Truck,readyOrders.length],
    ["collected",t("navCollected"),CircleCheck,collectedOrders.length],
    ["otp",t("navOtpVerification"),KeyRound],
    ["analytics",t("navAnalytics"),ChartColumn],
    ["pricing",t("navPricing"),Tags],
    ["settings",t("navSettings"),Settings],
    ["profile",t("navProfile"),UserRound],
  ];
  const queueTabs=["overview","new","printing","ready","collected"];
  const isQueue=queueTabs.includes(activeTab);
  function go(id) {
    setSelectedId(null);
    clearOrderSearch();
    setActiveTab(id);
    if(id==="otp") searchOrdersForOtp();
    if(id==="analytics") loadAnalytics();
  }
  const code=o=>o.order_code || o.order_number || o.id;
  const customer=o=>o.student_name || o.student_email || o.student_id || "—";
  const rupees=o=>Number(o.amount_paise != null ? o.amount_paise/100 : o.total_amount ?? o.amount ?? 0);
  const term=orderSearchQuery.trim().toLowerCase();
  const rows=orderSearchResults ?? visibleOrders.filter(o=>!term ||
    [code(o),customer(o),o.student_email,...(o.order_files||[]).map(f=>f.original_filename)].some(v=>String(v||"").toLowerCase().includes(term)));
  const selected=rows.find(o=>o.id===selectedId) || orders.find(o=>o.id===selectedId);
  function quickAction(order){
    const stage=normalizeStatus(order.status);
    const ready=stage==="PRINTED — OUT FOR DELIVERY";
    const paid=["paid","simulated"].includes(order.payment_status);
    const next=stage==="CONFIRMED"?"PRINTING":stage==="PRINTING"?"PRINTED — OUT FOR DELIVERY":null;
    if(!paid || (!next && !ready))return <button className="row-link" onClick={()=>setSelectedId(order.id)}>{ta?"விவரம்":"Details"} <ChevronRight size={16}/></button>;
    return <Button variant="soft" disabled={statusBusyId===order.id} onClick={()=>{
      if(next) updateOrderStatus(order.id,next);
      else if(order.otp_verified_at) confirmCollection(order.id);
      else openOtpModal(order);
    }}>{statusBusyId===order.id?"…": ready ? (order.otp_verified_at?t("statCollected"):t("navOtpVerification")) :
      stage==="CONFIRMED"?(ta?"அச்சிடு":"Start print"):(ta?"அச்சிட்டது":"Mark printed")}</Button>;
  }
  const columns=[
    {id:"order",label:t("orderLabel"),value:code,render:o=><button className="row-link" onClick={()=>setSelectedId(o.id)}>#{code(o)} <ChevronRight size={16}/></button>},
    {id:"customer",label:ta?"மாணவர்":"Student",value:customer},
    {id:"date",label:t("dateLabel"),value:o=>o.created_at||"",render:o=>o.created_at?new Date(o.created_at).toLocaleString(ta?"ta-IN":"en-IN",{day:"numeric",month:"short",hour:"numeric",minute:"2-digit"}):"—"},
    {id:"total",label:t("totalLabel"),value:rupees,render:o=><strong>₹{rupees(o).toFixed(2)}</strong>},
    {id:"status",label:t("statusLabel"),value:o=>normalizeStatus(o.status),render:o=><StatusBadge status={o.status}/>},
    {id:"next",label:ta?"செயல்":"Next action",render:quickAction}
  ];
  return (
    <AppShell shop items={tabs} active={activeTab} title={tabs.find(([id])=>id===activeTab)?.[1]}
      onNavigate={go} badge={newOrders.length} profile={user?.email} logout={onLogout}
      toolbar={<form className="counter-search" onSubmit={e=>{
        if (!isQueue) setActiveTab("overview");
        handleOrderSearch(e);
      }}>
        <Input placeholder={ta?"ஆர்டர் தேடல்":"Search orders"} value={orderSearchQuery}
          onChange={e=>{setOrderSearchQuery(e.target.value);setOrderSearchResults(null);setOrderSearchError("");}}/>
        {orderSearchQuery && <button type="button" aria-label={t("clearSearchBtn")} onClick={clearOrderSearch}><X size={16}/></button>}
        <button aria-label={t("searchOrdersBtn")} disabled={orderSearching}><ArrowRight size={18}/></button>
      </form>}>
      {toast && <Toast dismiss={()=>setToast("")}>{toast}</Toast>}
      {activeTab==="management" && (loading ? <Skeleton/> : <PrintManagement orders={[...newOrders,...printingOrders].filter(o=>["paid","simulated"].includes(o.payment_status))} open={setSelectedId} view={openFinalPdf}/>)}
      {isQueue && <section className="counter-summary">
        <div className="row-heading"><h2>{ta?"அச்சக நிலை":"Print floor"}</h2>
          <button onClick={()=>go("settings")} className="availability"><Store size={16}/>{shopOpen?t("shopOpen"):t("shopClosed")}<ChevronRight size={16}/></button>
        </div>
        <div className="lanes">
          {tabs.filter(([id])=>id!=="overview" && queueTabs.includes(id)).map(([id,label,Icon,count])=>
            <button key={id} onClick={()=>go(id)} aria-pressed={id===activeTab}>
              <Icon size={20}/><span>{label}</span><strong>{count}</strong>
            </button>)}
        </div>
      </section>}

        {activeTab === "analytics" && (
          <section className="xnv-panel" style={{ display: "grid", gap: "18px" }}>
            <div className="xnv-panel-head">
              <div>
                <h2>{t("analyticsTitle")}</h2>
                <p className="xnv-muted">{t("analyticsSub")}</p>
              </div>
              <button
                type="button"
                className="xnv-btn primary"
                disabled={analyticsLoading}
                onClick={() => loadAnalytics()}
              >
                {analyticsLoading ? t("loadingOrders") : t("refreshHistoryBtn")}
              </button>
            </div>

            <form
              className="xnv-row"
              style={{ alignItems: "flex-end" }}
              onSubmit={(e) => {
                e.preventDefault();
                loadAnalytics(dateFrom, dateTo);
              }}
            >
              <label style={{ display: "grid", gap: "4px", fontSize: "13px", fontWeight: 700 }}>
                {t("dateFromLabel")}
                <input
                  type="date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  style={{ minHeight: "44px", padding: "8px 10px", border: "1px solid var(--line)", borderRadius: "8px", backgroundColor: "var(--cream)", color: "var(--ink)" }}
                />
              </label>
              <label style={{ display: "grid", gap: "4px", fontSize: "13px", fontWeight: 700 }}>
                {t("dateToLabel")}
                <input
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  style={{ minHeight: "44px", padding: "8px 10px", border: "1px solid var(--line)", borderRadius: "8px", backgroundColor: "var(--cream)", color: "var(--ink)" }}
                />
              </label>
              <button type="submit" className="xnv-btn primary" disabled={analyticsLoading}>
                {t("applyFilterBtn")}
              </button>
              {(dateFrom || dateTo) && (
                <button
                  type="button"
                  className="xnv-btn"
                  onClick={() => {
                    setDateFrom("");
                    setDateTo("");
                    loadAnalytics("", "");
                  }}
                >
                  {t("resetFilterBtn")}
                </button>
              )}
            </form>

            {analyticsError && <div className="xnv-toast">{analyticsError}</div>}

            {analytics && (
              <>
                <div className="xnv-stats-grid">
                  <div className="xnv-stat-card">
                    <span>{t("todayRevenueLabel")}</span>
                    <strong>₹{((analytics.summary?.real_revenue_today_paise || 0) / 100).toFixed(2)}</strong>
                  </div>
                  <div className="xnv-stat-card">
                    <span>{t("weeklyRevenueLabel")}</span>
                    <strong>₹{((analytics.summary?.real_revenue_week_paise || 0) / 100).toFixed(2)}</strong>
                  </div>
                  <div className="xnv-stat-card">
                    <span>{t("monthlyRevenueLabel")}</span>
                    <strong>₹{((analytics.summary?.real_revenue_month_paise || 0) / 100).toFixed(2)}</strong>
                  </div>
                  <div className="xnv-stat-card">
                    <span>{t("realRevenueLabel")}</span>
                    <strong>₹{((analytics.summary?.real_revenue_period_paise || 0) / 100).toFixed(2)}</strong>
                  </div>
                  <div className="xnv-stat-card" style={{ backgroundColor: "var(--ink)", color: "var(--blue)" }}>
                    <span style={{ color: "var(--cream)" }}>{t("simulatedVolumeLabel")}</span>
                    <strong>₹{((analytics.summary?.simulated_volume_period_paise || 0) / 100).toFixed(2)}</strong>
                    <small style={{ color: "var(--cream)" }}>{analytics.summary?.simulated_orders_count || 0} TEST_MODE</small>
                  </div>
                  <div className="xnv-stat-card">
                    <span>{t("avgOrderValueLabel")}</span>
                    <strong>₹{((analytics.summary?.average_real_order_paise || 0) / 100).toFixed(2)}</strong>
                  </div>
                  <div className="xnv-stat-card">
                    <span>{t("pagesTodayLabel")}</span>
                    <strong>{analytics.summary?.total_pages_today || 0}</strong>
                  </div>
                  <div className="xnv-stat-card">
                    <span>{t("totalPagesPrintedLabel")}</span>
                    <strong>{analytics.summary?.total_pages_period || 0}</strong>
                  </div>
                </div>

                <div className="xnv-price-grid">
                  <div className="xnv-price-card">
                    <strong>{t("popularPaperLabel")}</strong>
                    <p style={{ margin: "6px 0 0" }}>
                      A4: <strong>{analytics.paper_breakdown?.A4 || 0}</strong> pages · A3:{" "}
                      <strong>{analytics.paper_breakdown?.A3 || 0}</strong> pages
                    </p>
                  </div>
                  <div className="xnv-price-card">
                    <strong>{t("popularModeLabel")}</strong>
                    <p style={{ margin: "6px 0 0" }}>
                      {t("bw")}: <strong>{analytics.mode_breakdown?.bw || 0}</strong> · {t("colour")}:{" "}
                      <strong>{analytics.mode_breakdown?.color || 0}</strong> · Mixed:{" "}
                      <strong>{analytics.mode_breakdown?.mixed || 0}</strong>
                    </p>
                  </div>
                  <div className="xnv-price-card">
                    <strong>{t("printingSidesLabel")}</strong>
                    <p style={{ margin: "6px 0 0" }}>
                      {t("singleSided")}: <strong>{analytics.sides_breakdown?.single || 0}</strong> ·{" "}
                      {t("doubleSided")}: <strong>{analytics.sides_breakdown?.double || 0}</strong>
                    </p>
                  </div>
                </div>

                {Array.isArray(analytics.daily_trends) && analytics.daily_trends.length > 0 && (
                  <div className="xnv-price-card" style={{ padding: "16px" }}>
                    <strong>Daily Real Revenue &amp; Order Trends</strong>
                    <div style={{ width: "100%", overflowX: "auto", marginTop: "12px" }}>
                      {(() => {
                        const trends = analytics.daily_trends;
                        const maxVal = Math.max(100, ...trends.map((d) => d.real_revenue_paise || 0));
                        const barWidth = 44;
                        const gap = 16;
                        const svgWidth = Math.max(360, trends.length * (barWidth + gap) + 32);
                        return (
                          <svg viewBox={`0 0 ${svgWidth} 170`} width="100%" height="170" role="img" aria-label="Daily revenue chart">
                            <rect x="0" y="0" width={svgWidth} height="170" fill="var(--cream)" />
                            <line x1="16" y1="134" x2={svgWidth - 16} y2="134" stroke="var(--ink)" strokeWidth="2" />
                            {trends.map((day, idx) => {
                              const barH = Math.max(4, Math.round(((day.real_revenue_paise || 0) / maxVal) * 96));
                              const x = 24 + idx * (barWidth + gap);
                              const y = 134 - barH;
                              return (
                                <g key={day.date}>
                                  <rect x={x} y={y} width={barWidth} height={barH} rx="4" fill="var(--blue)" stroke="var(--ink)" strokeWidth="2" />
                                  <text x={x + barWidth / 2} y={y - 6} textAnchor="middle" fill="var(--ink)" fontSize="10" fontWeight="700">
                                    ₹{Math.round((day.real_revenue_paise || 0) / 100)}
                                  </text>
                                  <text x={x + barWidth / 2} y="152" textAnchor="middle" fill="var(--ink)" fontSize="10" fontWeight="700">
                                    {day.label}
                                  </text>
                                </g>
                              );
                            })}
                          </svg>
                        );
                      })()}
                    </div>
                  </div>
                )}

                <div className="xnv-price-card" style={{ padding: "16px" }}>
                  <strong>{t("recentTxTitle")}</strong>
                  {(!analytics.recent_verified_transactions || analytics.recent_verified_transactions.length === 0) ? (
                    <p className="xnv-muted" style={{ marginTop: "8px" }}>{t("noOrders")}</p>
                  ) : (
                    <div style={{ overflowX: "auto", marginTop: "10px" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                        <thead>
                          <tr style={{ borderBottom: "1px solid var(--line)", textAlign: "left" }}>
                            <th style={{ padding: "8px" }}>{t("orderCodeLabel")}</th>
                            <th style={{ padding: "8px" }}>{t("statusLabel")}</th>
                            <th style={{ padding: "8px" }}>{t("paymentLabel")}</th>
                            <th style={{ padding: "8px" }}>{t("totalLabel")}</th>
                            <th style={{ padding: "8px" }}>{t("dateLabel")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {analytics.recent_verified_transactions.map((tx) => (
                            <tr key={tx.id} style={{ borderBottom: "1px solid var(--line)" }}>
                              <td style={{ padding: "8px", fontWeight: 700 }}>{tx.order_code}</td>
                              <td style={{ padding: "8px" }}>{translateStatus(tx.status)}</td>
                              <td style={{ padding: "8px" }}>{tx.payment_method}</td>
                              <td style={{ padding: "8px", fontWeight: 700 }}>₹{((tx.amount_paise || 0) / 100).toFixed(2)}</td>
                              <td style={{ padding: "8px" }}>{tx.created_at ? new Date(tx.created_at).toLocaleString() : ""}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        )}

        {activeTab === "otp" && (
          <section className="xnv-panel">
            <h2>{t("otpVerificationTitle")}</h2>
            <p className="xnv-muted">{t("otpVerificationSub")}</p>
            <form className="xnv-row" onSubmit={searchOrdersForOtp}>
              <input
                type="text"
                placeholder={t("otpSearchPlaceholder")}
                value={otpSearchQuery}
                onChange={(e) => setOtpSearchQuery(e.target.value)}
                style={{
                  flex: "1 1 260px",
                  padding: "10px 12px",
                  border: "1px solid var(--line)",
                  borderRadius: "8px",
                  backgroundColor: "var(--cream)",
                  color: "var(--ink)",
                  minHeight: "44px",
                }}
              />
              <button type="submit" className="xnv-btn primary" disabled={otpSearching}>
                {otpSearching ? t("searchingOrdersBtn") : t("searchOrdersBtn")}
              </button>
            </form>

            {otpStatusFeedback && (
              <div className="xnv-toast" style={{ marginTop: "12px" }} onClick={() => setOtpStatusFeedback("")}>
                {otpStatusFeedback}
              </div>
            )}

            <div className="xnv-orders-list" style={{ marginTop: "16px" }}>
              {otpSearching && <p>{t("loadingOrders")}</p>}
              {!otpSearching && otpSearchResults.length === 0 && (
                <div className="xnv-panel">{t("noOrders")}</div>
              )}
              {!otpSearching && otpSearchResults.map((order) => renderOrderCard(order))}
            </div>
          </section>
        )}

        {activeTab === "settings" && (
          <section className="xnv-panel">
            <h2>{t("shopAvailabilityTitle")}</h2>
            <p className="xnv-muted">{t("shopAvailabilityDesc")}</p>
            <div className="xnv-row">
              <button className="xnv-btn primary" onClick={() => toggleShopStatus(true)} disabled={shopOpen}>
                {t("setShopOpen")}
              </button>
              <button className="xnv-btn danger" onClick={() => toggleShopStatus(false)} disabled={!shopOpen}>
                {t("setShopClosed")}
              </button>
            </div>
            {shopUpdatedAt && (
              <p className="xnv-muted">{t("lastUpdated")}: {new Date(shopUpdatedAt).toLocaleString()}</p>
            )}
          </section>
        )}

        {activeTab === "pricing" && (
          <section className="xnv-panel">
            <div className="xnv-panel-head">
              <div>
                <h2>{t("pricingTitle")}</h2>
                <p className="xnv-muted">{t("pricingDesc")}</p>
              </div>
              {pricingUpdatedAt && (
                <span className="xnv-muted">{t("lastUpdated")}: {new Date(pricingUpdatedAt).toLocaleString()}</span>
              )}
            </div>

            <h3>{t("paperPrintingPrices")}</h3>
            <div className="xnv-price-grid">
              {["A4", "A3"].map((paper) =>
                ["bw", "colour"].map((ptype) => (
                  <div key={`${paper}-${ptype}`} className="xnv-price-card">
                    <strong>
                      {paper} — {ptype === "bw" ? t("bw") : t("colour")}
                    </strong>
                    <label>
                      {t("singleSided")}
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={draftRates.printing[paper][ptype].single}
                        onChange={(e) => {
                          const next = JSON.parse(JSON.stringify(draftRates));
                          next.printing[paper][ptype].single = e.target.value;
                          setDraftRates(next);
                        }}
                      />
                    </label>
                    <label>
                      {t("doubleSided")}
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={draftRates.printing[paper][ptype].double}
                        onChange={(e) => {
                          const next = JSON.parse(JSON.stringify(draftRates));
                          next.printing[paper][ptype].double = e.target.value;
                          setDraftRates(next);
                        }}
                      />
                    </label>
                  </div>
                ))
              )}
            </div>

            <h3>{t("finishingPrices")}</h3>
            <div className="xnv-price-grid">
              {finishingKeys.map((key) => (
                <div key={key} className="xnv-price-card">
                  <label>
                    {t(`finishing_${key}`)} (₹)
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={draftRates.finishing[key]}
                      onChange={(e) => {
                        const next = JSON.parse(JSON.stringify(draftRates));
                        next.finishing[key] = e.target.value;
                        setDraftRates(next);
                      }}
                    />
                  </label>
                </div>
              ))}
            </div>

            <div className="xnv-row">
              <button className="xnv-btn primary" onClick={savePricing}>
                {t("savePrices")}
              </button>
              <button
                className="xnv-btn"
                onClick={() => setDraftRates(JSON.parse(JSON.stringify(rates)))}
              >
                {t("cancelUnsaved")}
              </button>
              <button className="xnv-btn danger" onClick={restoreDefaultPricing}>
                {t("restoreDefaults")}
              </button>
            </div>
          </section>
        )}

        {activeTab === "profile" && (
          <section className="xnv-panel">
            <h2>{t("profileTitle")}</h2>
            <p>{t("authorizedAccount")}: <strong>{user?.email}</strong></p>
            <p>{t("roleLabel")}: <strong>{t("roleValue")}</strong></p>
            <AccountTools logout={onLogout}/>
          </section>
        )}

        {isQueue && <section className="xnv-panel queue">
          <div className="queue-heading">
            <h2>{ta?"ஆர்டர் பட்டியல்":"Order queue"} <small>{rows.length}</small></h2>
            <select aria-label={t("statusLabel")} value={activeTab} onChange={e=>go(e.target.value)}>
              {tabs.filter(([id])=>queueTabs.includes(id)).map(([id,label])=><option key={id} value={id}>{id==="overview"?(ta?"அனைத்தும்":"All statuses"):label}</option>)}
            </select>
          </div>
          {orderSearchError && <p role="alert">{orderSearchError}</p>}
          {loading || orderSearching ? <Skeleton/> : !rows.length ? <EmptyState>{orderSearchQuery?t("noSearchMatch"):t("noOrders")}</EmptyState> :
            <DataTable label={t("navPrintingQueue")} rows={rows} columns={columns}/>}
        </section>}
        {selected && <Sheet title={t("orderLabel")+" #"+code(selected)} onClose={()=>setSelectedId(null)}>
          {renderOrderCard(selected)}
        </Sheet>}

        {otpModalOrder && (
          <div className="xnv-modal-backdrop" onClick={() => !otpModalBusy && setOtpModalOrder(null)}>
            <div className="xnv-modal xnv-bill-modal" onClick={(e) => e.stopPropagation()}>
              <div className="xnv-modal-head">
                <strong>{t("collectedOtpDialogTitle")}</strong>
                <button
                  type="button"
                  className="xnv-btn"
                  disabled={otpModalBusy}
                  onClick={() => setOtpModalOrder(null)}
                >
                  {t("closeBtn")}
                </button>
              </div>
              <p className="xnv-muted" style={{ margin: 0 }}>
                {t("orderLabel")} #{otpModalOrder.order_code || otpModalOrder.id}
              </p>
              <p style={{ margin: 0 }}>{t("collectedOtpDialogSub")}</p>
              <form className="xnv-row" onSubmit={submitOtpModal}>
                <input
                  type="text"
                  maxLength={6}
                  inputMode="numeric"
                  autoFocus
                  placeholder={t("otpPlaceholder")}
                  value={otpModalCode}
                  onChange={(e) => {
                    setOtpModalCode(e.target.value);
                    if (otpModalError) setOtpModalError("");
                  }}
                  style={{
                    flex: "1 1 180px",
                    padding: "10px 12px",
                    border: "1px solid var(--line)",
                    borderRadius: "8px",
                    backgroundColor: "var(--cream)",
                    color: "var(--ink)",
                    minHeight: "44px",
                    fontSize: "16px",
                    fontWeight: 700,
                  }}
                />
                <button type="submit" className="xnv-btn primary" disabled={otpModalBusy}>
                  {otpModalBusy ? t("pleaseWait") : t("verifyOtpBtn")}
                </button>
              </form>
              {otpModalError && (
                <div className="xnv-toast" style={{ cursor: "default" }}>
                  {otpModalError}
                </div>
              )}
            </div>
          </div>
        )}

        {pdfPreviewState && (
          <div className="xnv-modal-backdrop" onClick={() => setPdfPreviewState(null)}>
            <div className="xnv-modal" onClick={(e) => e.stopPropagation()}>
              <div className="xnv-modal-head">
                <strong>{pdfPreviewState.filename || t("finalPdfTitle")}</strong>
                <div className="xnv-row">
                  {pdfPreviewState.url && (
                    <a className="xnv-btn primary" href={pdfPreviewState.url} target="_blank" rel="noreferrer">
                      {t("downloadPdfBtn")}
                    </a>
                  )}
                  <button className="xnv-btn" onClick={() => setPdfPreviewState(null)}>{t("closeBtn")}</button>
                </div>
              </div>
              {pdfPreviewState.loading && <p>{t("preparingPreviewMsg")}</p>}
              {!pdfPreviewState.loading && pdfPreviewState.error && (
                <div className="xnv-panel">{pdfPreviewState.error}</div>
              )}
              {!pdfPreviewState.loading && pdfPreviewState.url && (
                <iframe src={pdfPreviewState.url} title={t("finalPdfTitle")} className="xnv-pdf-frame" />
              )}
            </div>
          </div>
        )}

        <BillModal bill={activeBill} onClose={() => setActiveBill(null)} />
    </AppShell>
  );
}
