import {useState} from "react";
import {ArrowDown, ArrowUp, ArrowUpDown} from "lucide-react";

export default function DataTable({rows,columns,label}) {
  const [sort,setSort]=useState({id:"date",dir:-1});
  const column=columns.find(c=>c.id===sort.id);
  const sorted=column?.value ? [...rows].sort((a,b)=>{
    const x=column.value(a), y=column.value(b);
    return sort.dir*(typeof x==="number" ? x-y : String(x).localeCompare(String(y),undefined,{numeric:true}));
  }):rows;
  return <table className="data-table" aria-label={label}>
    <thead><tr>{columns.map(({id,label,value})=>{
      const selected=sort.id===id;
      const Icon=selected?(sort.dir===1?ArrowUp:ArrowDown):ArrowUpDown;
      return <th key={id} scope="col" aria-sort={selected?(sort.dir===1?"ascending":"descending"):undefined}>
        {value?<button onClick={()=>setSort({id,dir:selected?-sort.dir:1})}>{label}<Icon size={14}/></button>:label}
      </th>;
    })}</tr></thead>
    <tbody>{sorted.map(row=><tr key={row.id}>{columns.map(c=>
      <td key={c.id} data-label={c.label}>{c.render?c.render(row):c.value(row)}</td>
    )}</tr>)}</tbody>
  </table>;
}
