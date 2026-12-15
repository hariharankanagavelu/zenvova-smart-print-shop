import { useEffect, useState } from "react";
import "./PortalSelection.css";
import { useI18n } from "./i18n";
import LanguageToggle from "./LanguageToggle";
import ZenvovaLogo from "./ZenvovaLogo";

function PortalSelection({ onSelectStudent, onSelectShopkeeper }) {
  const { t } = useI18n();
  const [installPrompt, setInstallPrompt] = useState(null);

  useEffect(() => {
    const handler = (e) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    window.addEventListener("beforeinstallprompt", handler);
    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);

  async function handleInstall() {
    if (!installPrompt) return;
    try {
      await installPrompt.prompt();
      await installPrompt.userChoice;
    } finally {
      setInstallPrompt(null);
    }
  }

  return (
    <>
      <LanguageToggle />
      <main className="portal-page">
        <header className="portal-header">
          <div className="portal-header-row">
            <ZenvovaLogo size={38} />
            {installPrompt && (
              <button
                type="button"
                className="portal-install-btn"
                onClick={handleInstall}
              >
                + {t("installPwaBtn")}
              </button>
            )}
          </div>
        </header>

        <section className="portal-content">
          <span className="portal-tag">{t("portalTag")}</span>

          <h1>{t("portalWelcome")}</h1>
          <p className="portal-description">{t("portalDescription")}</p>

          <div className="portal-cards">
            <article className="portal-card student-card">
              <div className="portal-icon">🎓</div>
              <h2>{t("studentPortalTitle")}</h2>
              <p>{t("studentPortalDesc")}</p>
              <button type="button" onClick={onSelectStudent}>{t("continueAsStudent")}</button>
            </article>

            <article className="portal-card shopkeeper-card">
              <div className="portal-icon">🏪</div>
              <h2>{t("shopkeeperPortalTitle")}</h2>
              <p>{t("shopkeeperPortalDesc")}</p>
              <button type="button" onClick={onSelectShopkeeper}>{t("continueAsShopkeeper")}</button>
            </article>
          </div>

          <footer className="portal-footer">{t("portalFooter")}</footer>
        </section>
      </main>
    </>
  );
}

export default PortalSelection;
