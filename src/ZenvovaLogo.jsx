export default function ZenvovaLogo({ size = 38, subtitle = "" }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "10px" }}>
      <img
        src="/zenvova-white.png"
        alt="ZENVOVA Smart Print Shop"
        width={size * 3}
        height={size * 2}
        style={{ objectFit: "contain", background: "white", maxWidth: "100%", height: "auto" }}
      />
      {subtitle && <small style={{ fontSize: "11px", fontWeight: 600 }}>{subtitle}</small>}
    </span>
  );
}
