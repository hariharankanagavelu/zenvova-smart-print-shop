import {useState} from "react";
import {getCurrentAccessToken} from "./supabaseClient";
import {useI18n} from "./i18n";
import {Button} from "./Workspace";

export default function DownloadBill({order}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const {lang}=useI18n();
  async function download(){
    if(busy)return;
    setBusy(true);
    setError("");
    try{
      const token=await getCurrentAccessToken();
      if(!token)throw new Error("Sign in again.");
      const api=(import.meta.env.VITE_API_BASE_URL||"http://127.0.0.1:8000").replace(/\/$/,"");
      const response=await fetch(api+"/orders/"+encodeURIComponent(order.id)+"/bill.pdf",
        {headers:{Authorization:"Bearer "+token},cache:"no-store"});
      if(!response.ok||!response.headers.get("content-type")?.includes("application/pdf")){
        const body=await response.json().catch(()=>({}));
        throw new Error(typeof body.detail==="string"?body.detail:"Bill download failed.");
      }
      const link=document.createElement("a");
      link.href=URL.createObjectURL(await response.blob());
      link.download="ZENVOVA-"+(order.order_code||order.id)+".pdf";
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),60000);
    }catch(e){setError(e.message)}finally{setBusy(false)}
  }
  return <div><Button variant="soft" disabled={busy} onClick={download}>
    {busy?"…":lang==="ta"?"ரசீதைப் பதிவிறக்கு":"Download Bill"}
  </Button>{error && <p role="alert">{error}</p>}</div>
}
