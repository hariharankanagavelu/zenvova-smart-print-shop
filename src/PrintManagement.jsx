import {useEffect, useState} from "react";
import {PDFDocument} from "pdf-lib";
import {Button, EmptyState, StatusBadge} from "./Workspace";
import {getCurrentAccessToken} from "./supabaseClient";

const categories=[
  ["bw","single","B&W Single-Sided"],
  ["color","single","Colour Single-Sided"],
  ["bw","double","B&W Double-Sided"],
  ["color","double","Colour Double-Sided"],
];
const ref=o=>o.order_code || o.id;
const sum=(list,fn)=>list.reduce((n,row)=>n+fn(row.file),0);
const keyOf=({order,file})=>JSON.stringify([file.paper_size,file.colour_mode,file.print_sides,file.finishing,order.special_instructions||""]);

export default function PrintManagement({orders,open,view}){
  const [active,setActive]=useState(0);
  const [building,setBuilding]=useState(false);
  const rows=orders.flatMap(order=>{
    const files=order.order_files || [];
    if(files.some(f=>f.colour_mode==="mixed"||f.colour_storage_path||f.assembly_sequence?.length))return [];
    return files.map(file=>({order,file}));
  });
  const groups=categories.map(([mode,side])=>rows.filter(({file})=>file.colour_mode===mode&&file.print_sides===side));
  return <section className="print-room">
    <div className="print-groups">
      {categories.map(([, ,name],i)=><button key={name} disabled={building} aria-pressed={active===i} onClick={()=>setActive(i)}>
        <strong>{name}</strong>
        <span>{new Set(groups[i].map(r=>r.order.id)).size} pending orders</span>
        <small>{groups[i].length} PDFs · {sum(groups[i],f=>Number(f.page_count))} original pages</small>
      </button>)}
    </div>
    <Batch setBuilding={setBuilding} key={active} category={categories[active][2]} rows={groups[active]} open={open} view={view}/>
  </section>
}

function Batch({setBuilding,rows,category,open,view}){
  const [ids,setIds]=useState([]);
  const [progress,setProgress]=useState("");
  const [error,setError]=useState("");
  const [result,setResult]=useState(null);
  const selected=ids.map(id=>rows.find(r=>r.file.id===id)).filter(Boolean);
  const compatible=row=>!selected.length||keyOf(row)===keyOf(selected[0]);
  const valid=selected.length===ids.length && selected.every(compatible);
  const refs=selected.map(r=>ref(r.order)).join(" → ");
  const pages=sum(selected,f=>Number(f.page_count));
  const copies=sum(selected,f=>f.page_count*f.copies);
  const blanks=sum(selected,f=>f.print_sides==="double"?(f.page_count%2)*f.copies:0);
  const busy=!!progress;
  useEffect(()=>()=>{if(result)URL.revokeObjectURL(result.url)},[result]);
  function change(next){setResult(null);setError("");setIds(next)}
  function all(){
    const first=selected[0]||rows[0];
    change([...new Set([...ids,...rows.filter(r=>keyOf(r)===keyOf(first)).map(r=>r.file.id)])]);
  }
  async function merge(){
    if(busy||!valid||selected.length<2)return;
    setBuilding(true);
    setProgress("Checking files…");setError("");
    try{
      const token=await getCurrentAccessToken();
      if(!token)throw new Error("Sign in again.");
      setProgress("Building print-ready PDF…");
      const api=(import.meta.env.VITE_API_BASE_URL||"http://127.0.0.1:8000").replace(/\/$/,"");
      const response=await fetch(api+"/shopkeeper/print-batches",{
        method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
        body:JSON.stringify({file_ids:ids,expected:selected.map(({file:f,order:o})=>
          [o.id,f.paper_size,f.colour_mode,f.print_sides,f.finishing,f.page_count,f.copies,o.special_instructions||""])})
      });
      if(!response.ok){
        const body=await response.json().catch(()=>({}));
        throw new Error(typeof body.detail==="string"?body.detail:"Unable to build batch. Refresh your orders.");
      }
      setProgress("Checking page count…");
      const bytes=await response.arrayBuffer();
      const pdf=await PDFDocument.load(bytes);
      if(pdf.getPageCount()!==copies+blanks)throw new Error("Page count changed. Refresh your orders.");
      const url=URL.createObjectURL(new Blob([bytes],{type:"application/pdf"}));
      setResult({url,paper:selected[0].file.paper_size,name:pdf.getTitle()||"ZENVOVA-batch.pdf",refs,pages,copies,blanks,count:ids.length});
    }catch(e){setError(e.message)}finally{setBuilding(false);setProgress("")}
  }
  return <div className="xnv-panel">
    <h2>{category}</h2>
    <p>Open an order to print individually. Select All follows the first selection’s paper, finishing and instructions. Copies are included. Print the batch once.</p>
    {!!rows.length && <div className="batch-actions">
      <Button variant="soft" disabled={busy} onClick={all}>Select All</Button>
      <Button variant="soft" disabled={busy||!ids.length} onClick={()=>change([])}>Deselect All</Button>
      <strong>{selected.length} PDFs · {pages} pages · {copies+blanks} print pages</strong>
      <Button disabled={!valid||busy||selected.length<2||!!result} onClick={merge}>Merge PDFs</Button>
    </div>}
    {refs && <p>Selection order · {refs}</p>}
    {!valid && <p role="alert">Orders changed. Deselect all and review again.</p>}
    {progress && <p role="status"><progress/> {progress}</p>}
    {error && <p role="alert">{error}</p>}
    {result && <div className="batch-result">
      <strong>Ready · {result.name}</strong>
      <p>{result.paper} · {category} · {result.refs} · {result.count} PDFs</p>
      <p>{result.pages} originals · {result.copies} with copies + {result.blanks} blanks = {result.copies+result.blanks} pages</p>
      <div className="batch-actions"><a href={result.url} target="_blank" rel="noreferrer">Preview PDF</a>
      <a className="action solid" href={result.url} download={result.name}>Download</a></div>
      <iframe title="Batch PDF" src={result.url}/>
    </div>}
    {!rows.length && !result && <EmptyState>No pending PDFs in this category</EmptyState>}
    {rows.map(row=>{
      const {file:f,order:o}=row;
      const index=ids.indexOf(f.id);
      return <div className="print-row" key={f.id}>
        <label><input type="checkbox" checked={index>=0} disabled={busy||!f.id||(!compatible(row)&&index<0)}
          aria-label={f.original_filename} onChange={()=>change(index>=0?ids.filter(id=>id!==f.id):[...ids,f.id])}/>
          {index>=0 && index+1}</label>
        <button className="row-link" onClick={()=>open(o.id)}>{ref(o)} · {o.student_name||o.student_id}</button>
        <div><strong>{f.original_filename}</strong><p>{f.page_count} pages × {f.copies} copies · {f.paper_size} · {f.finishing}</p>{o.special_instructions}</div>
        <StatusBadge status={o.status}/>
        <Button variant="soft" onClick={()=>view(o.id,f.id)}>View PDF</Button>
      </div>
    })}
  </div>
}
