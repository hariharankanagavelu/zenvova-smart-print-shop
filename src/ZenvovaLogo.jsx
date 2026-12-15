export default function ZenvovaLogo({ size = 38, showWordmark = true, subtitle = "" }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "10px" }}>
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-label="ZENVOVA Printing"
        style={{ flexShrink: 0 }}
      >
        <rect width="64" height="64" rx="14" fill="#2C3540" stroke="#FFD21F" strokeWidth="2.5" />
        <path
          d="M17 12 H39 L47 20 V51 C47 52.657 45.657 54 44 54 H17 C15.343 54 14 52.657 14 51 V15 C14 13.343 15.343 12 17 12 Z"
          fill="#DCE7F6"
        />
        <path d="M39 12 L47 20 H41 C39.895 20 39 19.105 39 18 V12 Z" fill="#FFD21F" />
        <rect x="20" y="25" width="20" height="3.5" rx="1.75" fill="#2C3540" />
        <rect x="20" y="32" width="14" height="3.5" rx="1.75" fill="#2C3540" />
        <circle cx="42" cy="43" r="10" fill="#FFD21F" stroke="#2C3540" strokeWidth="2.5" />
        <path d="M43.2 37 L38.2 43.2 H41.8 L40.6 49 L45.8 42.5 H42.1 Z" fill="#2C3540" />
      </svg>
      {showWordmark && (
        <span style={{ display: "inline-flex", flexDirection: "column", lineHeight: 1.1 }}>
          <strong style={{ letterSpacing: "0.04em", fontWeight: 800 }}>ZENVOVA</strong>
          {subtitle ? <small style={{ fontSize: "11px", fontWeight: 600 }}>{subtitle}</small> : null}
        </span>
      )}
    </span>
  );
}
