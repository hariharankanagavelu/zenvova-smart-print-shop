import { useI18n } from "./i18n";

export default function BillModal({ bill, onClose }) {
  const { t, translateStatus } = useI18n();
  if (!bill) return null;

  const isSimulated =
    Boolean(bill.is_simulated) ||
    bill.payment_method === "TEST_MODE" ||
    bill.payment_status === "simulated";

  const paymentDisplay = isSimulated
    ? t("testModePaidLabel")
    : bill.payment_status === "paid"
    ? t("paidLabel")
    : t("payAtShopLabel");

  const methodLabel =
    bill.payment_method === "TEST_MODE"
      ? "TEST_MODE"
      : bill.payment_method || (isSimulated ? "TEST_MODE" : "Online / Wallet");

  return (
    <div
      role="presentation"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        backgroundColor: "var(--ink)",
        display: "grid",
        placeItems: "center",
        padding: "16px",
        zIndex: 2000,
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: "var(--cream)",
          color: "var(--ink)",
          border: "2px solid var(--blue)",
          borderRadius: "14px",
          padding: "20px",
          width: "min(560px, 96vw)",
          maxHeight: "90dvh",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: "14px",
        }}
      >
        <div
          style={{
            border: "1px solid var(--line)",
            borderRadius: "10px",
            padding: "18px",
            backgroundColor: "var(--cream)",
            color: "var(--ink)",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <div>
              <h2 style={{ margin: 0, color: "var(--ink)" }}>{t("brandName")}</h2>
              <p style={{ margin: "4px 0 0", fontSize: "13px", color: "var(--ink)" }}>{t("billSubtitle")}</p>
            </div>
            {isSimulated && (
              <span
                style={{
                  backgroundColor: "var(--blue)",
                  color: "var(--ink)",
                  border: "1px solid var(--line)",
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

          <hr style={{ border: "none", borderTop: "1px solid var(--line)", margin: "12px 0" }} />

          <p><strong>{t("billNoLabel")}:</strong> {bill.bill_number}</p>
          <p><strong>{t("orderNoLabel")}:</strong> {bill.order_number}</p>
          <p><strong>{t("dateLabel")}:</strong> {bill.generated_at ? new Date(bill.generated_at).toLocaleString() : ""}</p>
          <p><strong>{t("fileLabel")}:</strong> {bill.original_filename}</p>
          <p>
            <strong>{t("specsLabel")}:</strong> {bill.paper_size} • {bill.print_type} • {bill.sides} •{" "}
            {t("copiesLabel")}: {bill.copies}
            {bill.page_count ? ` • ${t("pagesLabel")}: ${bill.page_count}` : ""}
          </p>
          <p><strong>{t("finishingLabel")}:</strong> {bill.finishing}</p>
          {bill.special_instructions && (
            <p><strong>{t("specialInstructionsLabel")}:</strong> {bill.special_instructions}</p>
          )}

          <hr style={{ border: "none", borderTop: "1px solid var(--line)", margin: "12px 0" }} />

          <h3 style={{ margin: "6px 0", color: "var(--ink)" }}>
            {t("totalLabel")}: ₹{Number(bill.total_amount || 0).toFixed(2)}
          </h3>
          <p><strong>{t("paymentMethodLabel")}:</strong> {methodLabel}</p>
          <p><strong>{t("paymentStatusLabel")}:</strong> {paymentDisplay}</p>
          <p><strong>{t("collectionStatusLabel")}:</strong> {translateStatus(bill.collection_status)}</p>

          {isSimulated && (
            <div
              style={{
                marginTop: "10px",
                padding: "10px",
                backgroundColor: "var(--ink)",
                color: "var(--blue)",
                borderRadius: "8px",
                fontSize: "13px",
                fontWeight: 600,
              }}
            >
              {t("testModeNotice")}
            </div>
          )}

          <p
            style={{
              marginTop: "14px",
              paddingTop: "10px",
              borderTop: "1px dashed var(--ink)",
              fontStyle: "italic",
              color: "var(--ink)",
            }}
          >
            {t("billThankYou")}
          </p>
        </div>

        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", justifyContent: "flex-end" }}>
          <button
            type="button"
            onClick={() => window.print()}
            style={{
              padding: "10px 16px",
              borderRadius: "8px",
              border: "1px solid var(--line)",
              backgroundColor: "var(--blue)",
              color: "var(--ink)",
              fontWeight: 700,
              cursor: "pointer",
              minHeight: "44px",
            }}
          >
            {t("printSaveBillBtn")}
          </button>
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "10px 16px",
              borderRadius: "8px",
              border: "1px solid var(--line)",
              backgroundColor: "var(--cream)",
              color: "var(--ink)",
              fontWeight: 700,
              cursor: "pointer",
              minHeight: "44px",
            }}
          >
            {t("closeBtn")}
          </button>
        </div>
      </section>
    </div>
  );
}
