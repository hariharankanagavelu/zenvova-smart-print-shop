import {useState} from "react";
import {createPortal} from "react-dom";
import {Button, Sheet} from "./Workspace";
import {useI18n} from "./i18n";

export default function PdfTools({item, busy, apply, preview, estimate}) {
  const {lang,t}=useI18n();
  const ta=lang==="ta";
  const [tool,setTool]=useState("");
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const blank="addBlankBackPage", border="consistentBorder";
  const labels={
    [blank]:item[blank]?t("removeBlankPageBtn"):t("addBlankPageBtn"),
    [border]:item[border]?(ta?"பார்டரை நீக்கு":"Remove PDF Border"):(ta?"பார்டர் சேர்க்க":"Apply PDF Border")
  };
  async function confirm(){
    if(busy)return;
    setError("");
    const result=await apply(item,{[tool]:!item[tool]});
    if(result.error){setError(result.error);return;}
    setNotice(ta?"மாற்றம் சேமிக்கப்பட்டது":"PDF updated");
    setTool("");
  }
  return <section className="pdf-tools">
    <strong>{item.pageCount} {t("pagesLabel")} · {t("estimatedPriceLabel")} {estimate}</strong>
    <div>
      {[blank,border].map(key=><Button key={key} variant="soft" disabled={busy}
        onClick={()=>{setTool(key);setError("");setNotice("");}}>{labels[key]}</Button>)}
      {item.printablePdf && <Button disabled={busy} onClick={preview}>{t("blankBackPreviewPdfBtn")}</Button>}
    </div>
    <small role="status">{notice} {item[blank] && (ta?" · பக்கம் 2 காலி":" · Blank added at page 2")} {item[border] && (ta?" · பார்டர் உள்ளது":" · Border applied")}</small>
    {tool && createPortal(<Sheet kind="pdf-tool" title={labels[tool]} onClose={()=>!busy&&setTool("")}>
      <div className="pdf-tools">
        <strong>{item.file.name}</strong>
        <p>{tool===blank
          ? (ta?"முதல் பக்கத்திற்குப் பின் அதே அளவில் ஒரு வெற்றுப் பக்கம் மட்டும்.":"One blank directly after page 1, matching its size and orientation.")
          : (ta?"வெற்றுப் பக்கம் உட்பட அனைத்துப் பக்கங்களுக்கும் ஒரே பார்டர்.":"Use the same frame on every page, including any inserted blank. Original artwork is retained.")}</p>
        {item[tool] && <p>{ta?"இந்த மாற்றத்தை நீக்கவா?":"Remove this change and keep the other settings?"}</p>}
        {error && <p role="alert">{error}</p>}
        <div><Button disabled={busy} onClick={confirm}>{busy?t("blankBackPreparing"):ta?"உறுதி செய்":"Confirm"}</Button>
        <Button disabled={busy} variant="soft" onClick={()=>setTool("")}>{ta?"ரத்து":"Cancel"}</Button></div>
      </div>
    </Sheet>,document.body)}
  </section>
}
