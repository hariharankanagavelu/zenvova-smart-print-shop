/** A screen-printed desktop press, drawn on the same grid as the brand stamp. */
export default function PrintArt() {
  return <svg viewBox="0 0 420 300" aria-hidden="true" className="press">
    <g stroke="var(--ink)" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round">
      <ellipse cx="211" cy="264" rx="180" ry="12" fill="var(--ink)" opacity=".2"/>
      <g fill="var(--blue)">
        <path d="M56 40q0 34 33 34-33 0-33 34 0-34-33-34 33 0 33-34M352 71q0 23 24 23-24 0-24 23 0-23-24-23 24 0 24-23" stroke="none"/>
        <path d="M97 123V77h224v60"/>
        <path d="M124 125 107 15h154l38 32 10 76" fill="var(--cream)"/>
        <path d="M261 15l4 33 34-1M139 48h90m-86 17h121m-118 17h68" fill="none"/>
        <rect x="58" y="113" width="304" height="128" rx="20"/>
        <rect x="45" y="102" width="304" height="128" rx="20"/>
        <path d="M46 162h302M94 229v-37q0-11 11-11h181q11 0 11 11v37" fill="var(--ink)"/>
        <circle cx="79" cy="134" r="7" fill="var(--cream)"/>
        <path d="M261 134h54m-50-8v16m10-16v16m10-16v16"/>
        <path d="M123 196h156q-2 55-54 87H68q52-33 55-87" fill="var(--cream)"/>
        <path d="M138 217h116q-6 21-32 43H106q24-20 32-43" stroke="none"/>
        <path d="M122 252l49-24 18 16 38-15" fill="none"/>
      </g>
    </g>
  </svg>
}
