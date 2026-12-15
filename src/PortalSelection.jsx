import { ArrowUpRight, GraduationCap, Store } from "lucide-react";
import { useI18n } from "./i18n";
import LanguageToggle from "./LanguageToggle";
import ZenvovaLogo from "./ZenvovaLogo";
import PrintArt from "./PrintArt";
import "./PortalSelection.css";

export default function PortalSelection({ onSelectStudent, onSelectShopkeeper }) {
  const { t, lang } = useI18n();
  return <main className="portal-page">
    <header><ZenvovaLogo size={32}/><LanguageToggle/></header>
    <div className="portal-layout">
      <section className="print-poster">
        <div><small className="eyebrow">Zenvova / Smart Print Shop</small>
          <h1>{lang === "ta" ? "உங்கள் அச்சகம்." : <>Your print<br/>shop<span>.</span></>}</h1></div>
        <PrintArt/>
      </section>
      <section className="portal-content">
        <h2>{lang === "ta" ? "தளத்தைத் தேர்வு செய்யவும்" : "Choose your portal"}</h2>
        {[[GraduationCap,"student",onSelectStudent],[Store,"shopkeeper",onSelectShopkeeper]].map(([Icon,id,action])=>
          <article className={id+"-card"} key={id}>
            <Icon size={28}/><div><h3>{t(id+"PortalTitle")}</h3><p>{t(id+"PortalDesc")}</p></div>
            <button aria-label={t(id==="student"?"continueAsStudent":"continueAsShopkeeper")} onClick={action}><ArrowUpRight/></button>
          </article>)}
      </section>
    </div>
    <footer>{t("portalFooter")}</footer>
  </main>;
}
