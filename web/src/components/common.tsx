import type { RuleId, Verdict } from "@dra/core/edge";
import { RULES, VERDICT_CLASS, VERDICT_LABEL } from "../lib/rules";

export function Stamp({ verdict, size = "normal" }: { verdict: Verdict; size?: "small" | "normal" | "big" }) {
  return (
    <span className={`stamp ${size === "normal" ? "" : size} ${VERDICT_CLASS[verdict]}`} role="img" aria-label={`Verdict: ${VERDICT_LABEL[verdict]}`}>
      {VERDICT_LABEL[verdict]}
    </span>
  );
}

export function RuleChip({ id }: { id: RuleId }) {
  const r = RULES[id];
  return (
    <span className={`chip rule-chip ${VERDICT_CLASS[r.verdict]}`} title={`${id} · ${r.title}: ${r.text}`}>
      {id}
      <span className="sr-only">: {r.title}</span>
    </span>
  );
}

export function AiLabel({ children = "AI-generated" }: { children?: string }) {
  return <span className="ai-label">{children}</span>;
}

/** A finding ID links to OSV; anything else (signal names) is shown as a plain chip. */
export function EvidenceChip({ value, onSignal }: { value: string; onSignal?: (tab: string) => void }) {
  if (/^(GHSA|CVE|MAL|OSV|PYSEC|RUSTSEC)-/.test(value)) {
    return (
      <a className="chip" href={`https://osv.dev/vulnerability/${encodeURIComponent(value)}`} target="_blank" rel="noreferrer">
        {value} ↗
      </a>
    );
  }
  const tab = value.split(".")[0] ?? "";
  const target = { health: "health", fix: "fix", vulnerability: "vulns", parser: "deps" }[tab];
  if (target && onSignal) {
    return (
      <button type="button" className="chip" onClick={() => onSignal(target)} style={{ cursor: "pointer" }}>
        {value}
      </button>
    );
  }
  return <span className="chip">{value}</span>;
}

export function Pkg({ name, version }: { name: string; version: string | null }) {
  return (
    <>
      {name}
      {version && <span>@{version}</span>}
    </>
  );
}

export function fmtDate(iso: string | null): string {
  if (!iso) return "unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(0, 10);
}

export function fmtInt(n: number | null): string {
  return n === null ? "unknown" : new Intl.NumberFormat("en").format(n);
}
