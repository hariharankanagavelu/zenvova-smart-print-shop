import { useEffect, useRef, useState } from "react";
import {Bell, Menu, PanelLeftClose, PanelLeftOpen, X, Search, Inbox, LogOut, ChevronRight} from "lucide-react";
import {useI18n} from "./i18n";
import LanguageToggle from "./LanguageToggle";
import ZenvovaLogo from "./ZenvovaLogo";
import "./Workspace.css";

export function Button({children, variant="solid", ...props}) {
  return <button type="button" className={"action "+variant} {...props}>{children}</button>;
}

export function Input({placeholder, ...props}) {
  return <label className="query"><Search size={18}/><input type="search" aria-label={placeholder} placeholder={placeholder} {...props}/></label>;
}

export function EmptyState({children}) {
  return <div className="empty" role="status"><Inbox size={32}/>{children}</div>;
}

export function Skeleton() {
  const {t}=useI18n();
  return <div className="skeleton" aria-label={t("loadingOrders")} role="status"><div/><div/><div/></div>;
}

export function Toast({children, dismiss}) {
  const {t}=useI18n();
  return <div role="status" className="notice">{children}<button aria-label={t("closeBtn")} onClick={dismiss}><X/></button></div>;
}

export function StatusBadge({status}) {
  const {translateStatus,normalizeStatus}=useI18n();
  return <span className="status" data-stage={normalizeStatus(status).split(" ")[0]}>{translateStatus(status)}</span>;
}

export function Sheet({title,onClose,children,kind="details"}) {
  const {t}=useI18n();
  const ref=useRef(null);
  useEffect(()=>{
    const saved=document.activeElement;
    const previous=document.body.style.overflow;
    document.body.style.overflow="hidden";
    ref.current.focus();
    return ()=>{document.body.style.overflow=previous;saved?.focus({preventScroll:true});};
  },[]);
  function keyDown(e){
    if(e.key==="Escape") onClose();
    if(e.key!=="Tab")return;
    const items=ref.current.querySelectorAll('button:enabled, input:enabled, a[href], select:enabled, textarea:enabled');
    const start=items[0], end=items[items.length-1];
    if(e.shiftKey && [ref.current,start].includes(document.activeElement)){e.preventDefault();end?.focus();}
    if(!e.shiftKey && document.activeElement===end){e.preventDefault();start?.focus();}
  }
  return <div className={"veil "+kind} onClick={e=>{if(e.target===e.currentTarget)onClose();}}>
    <section ref={ref} tabIndex={-1} className="sheet" role="dialog" aria-label={title} aria-modal="true" onKeyDown={keyDown}>
      <header><h2>{title}</h2><button aria-label={t("closeBtn")} onClick={onClose}><X/></button></header>
      {children}
    </section>
  </div>;
}

function NavItems({items,active,go}){
  return items.map(([id,label,Icon,count])=><button key={id} aria-label={label} title={label}
    aria-current={active===id?"page":undefined} onClick={()=>go(id)}>
    <Icon size={21}/><span>{label}</span>{count>0 && <small>{count}</small>}
  </button>);
}
function BottomNav(props){
  return <nav className="bottom"><NavItems {...props} items={props.items.slice(0,5)}/></nav>;
}
function Sidebar({logout,...props}){
  const {t}=useI18n();
  return <>
    <div className="rail-brand"><ZenvovaLogo size={31}/></div>
    <nav><NavItems {...props}/></nav>
    <button className="exit" aria-label={t("navLogout")} onClick={logout}><LogOut size={18}/><span>{t("navLogout")}</span></button>
  </>;
}
function TopBar({shop,go,toggle,collapsed,menu,title,toolbar,badge,profile}){
  const {t,lang}=useI18n();
  return <header className="topbar">
    {shop && <>
      <button className="collapse" onClick={toggle} aria-expanded={!collapsed} aria-label={lang==="ta"?"பக்கப்பட்டி":"Sidebar"}>{collapsed?<PanelLeftOpen/>:<PanelLeftClose/>}</button>
      <button className="menu" aria-label={t("studentMenu")} onClick={menu}><Menu/></button>
    </>}
    <h1>{title}</h1>{toolbar}
    <div className="top-tools">
      <button className="bell" aria-label={t("navNotifications")} onClick={()=>go(shop?"new":"notifications")}><Bell size={22}/>{badge>0 && <sup>{badge}</sup>}</button>
      <button className="identity" aria-label={t("navProfile")} onClick={()=>go("profile")}>{profile?.trim().slice(0,1).toUpperCase()}</button>
    </div>
  </header>;
}

export function AppShell({shop=false,items,active,onNavigate,title,toolbar,badge,profile,logout,children}){
  const {t}=useI18n();
  const [collapsed,setCollapsed]=useState(false);
  const [drawer,setDrawer]=useState(false);
  const go=id=>{setDrawer(false);onNavigate(id);};
  useEffect(()=>{window.scrollTo(0,0);},[active]);
  const props={items,active,go,logout};
  return <div className={["shell",shop?"counter":"student",collapsed?"compact":""].join(" ")}>
    <aside className="rail"><Sidebar {...props}/></aside>
    {drawer && <Sheet kind="menu-sheet" title={t("shopkeeperConsole")} onClose={()=>setDrawer(false)}><Sidebar {...props}/></Sheet>}
    <main className="workspace">
      <TopBar {...{shop,go,collapsed,title,toolbar,badge,profile}} menu={()=>setDrawer(true)} toggle={()=>setCollapsed(!collapsed)}/>
      <div className="canvas">{children}</div>
    </main>
    {!shop && <BottomNav {...props}/>}
  </div>;
}

export function AccountTools({logout,help,install}) {
  const {t}=useI18n();
  return <section className="account-tools">
    <LanguageToggle/>
    {help && <button onClick={help}>{t("navHelpSupport")} <ChevronRight/></button>}
    {install && <button onClick={install}>{t("installPwaBtn")} <ChevronRight/></button>}
    <button onClick={logout}>{t("signOutBtn")} <LogOut size={18}/></button>
  </section>;
}
