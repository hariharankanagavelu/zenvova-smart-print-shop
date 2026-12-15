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
    <div className="language" role="group" aria-label="Language">
      {isOffline && <small role="status">{t("offlineConnectionBanner")}</small>}
      {canInstall && <button onClick={handleInstallClick}>{t("installPwaBtn")}</button>}
      {[["en", "English"], ["ta", "தமிழ்"]].map(([id, label]) =>
        <button key={id} type="button" lang={id} aria-pressed={lang === id} onClick={() => setLang(id)}>{label}</button>
      )}
    </div>
  );
}
