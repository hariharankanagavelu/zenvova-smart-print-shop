import { useEffect, useState } from "react";
import { useI18n } from "./i18n";

export default function LanguageToggle() {
  const { lang, setLang, t } = useI18n();
  const [canInstall, setCanInstall] = useState(() => Boolean(window.__zenvovaInstallPrompt));
  const [isOffline, setIsOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);

  useEffect(() => {
    const onInstallable = () => setCanInstall(Boolean(window.__zenvovaInstallPrompt));
    const onInstalled = () => setCanInstall(false);
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);

    window.addEventListener("zenvova-pwa-installable", onInstallable);
    window.addEventListener("zenvova-pwa-installed", onInstalled);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      window.removeEventListener("zenvova-pwa-installable", onInstallable);
      window.removeEventListener("zenvova-pwa-installed", onInstalled);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  async function handleInstallClick() {
    const promptEvent = window.__zenvovaInstallPrompt;
    if (!promptEvent) return;
    promptEvent.prompt();
    try {
      await promptEvent.userChoice;
    } finally {
      window.__zenvovaInstallPrompt = null;
      setCanInstall(false);
    }
  }

  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        flexWrap: "wrap",
        padding: "8px 16px",
        backgroundColor: "#2C3540",
        color: "#DCE7F6",
        borderBottom: "1px solid #FFD21F",
        fontSize: "13px",
        gap: "8px",
      }}
      role="region"
      aria-label="Language Selector"
    >
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        {isOffline && (
          <span
            role="status"
            style={{
              backgroundColor: "#FFD21F",
              color: "#2C3540",
              borderRadius: "6px",
              padding: "4px 10px",
              fontWeight: 800,
            }}
          >
            {t("offlineConnectionBanner")}
          </span>
        )}
        {canInstall && (
          <button
            type="button"
            onClick={handleInstallClick}
            style={{
              backgroundColor: "#FFD21F",
              color: "#2C3540",
              border: "1px solid #FFD21F",
              borderRadius: "6px",
              padding: "5px 10px",
              cursor: "pointer",
              fontWeight: 800,
              minHeight: "44px",
            }}
          >
            {t("installPwaBtn")}
          </button>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto" }}>
        <span style={{ color: "#FFD21F", fontWeight: 700 }}>ZENVOVA</span>
        <span style={{ color: "#DCE7F6" }}>•</span>
        <button
          type="button"
          onClick={() => setLang("en")}
          style={{
            backgroundColor: lang === "en" ? "#FFD21F" : "#2C3540",
            color: lang === "en" ? "#2C3540" : "#DCE7F6",
            border: "1px solid #DCE7F6",
            borderRadius: "6px",
            padding: "5px 10px",
            cursor: "pointer",
            fontWeight: lang === "en" ? 700 : 500,
            minHeight: "44px",
          }}
        >
          English
        </button>
        <span style={{ color: "#DCE7F6" }}>|</span>
        <button
          type="button"
          onClick={() => setLang("ta")}
          style={{
            backgroundColor: lang === "ta" ? "#FFD21F" : "#2C3540",
            color: lang === "ta" ? "#2C3540" : "#DCE7F6",
            border: "1px solid #DCE7F6",
            borderRadius: "6px",
            padding: "5px 10px",
            cursor: "pointer",
            fontWeight: lang === "ta" ? 700 : 500,
            minHeight: "44px",
          }}
        >
          தமிழ்
        </button>
      </div>
    </div>
  );
}
