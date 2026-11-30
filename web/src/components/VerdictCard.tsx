import type { RunResult, Severity } from "@dra/core/edge";
import { VERDICT_CLASS, VERDICT_LABEL } from "../lib/rules";
import { AiLabel, EvidenceChip, RuleChip, fmtDate } from "./common";

const CONF_LEVEL = { LOW: 1, MEDIUM: 2, HIGH: 3 } as const;
const SEV_ORDER: Severity[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];
const SEV_COLOR: Record<Severity, string> = {
  CRITICAL: "var(--avoid-solid)",
  HIGH: "var(--avoid)",
  MEDIUM: "var(--cond-solid)",
  LOW: "var(--line-2)",
  UNKNOWN: "var(--line-2)",
};
const LICENSE_CLASS = {
  permissive: "Permissive",
  "weak-copyleft": "Weak copyleft",
  "strong-copyleft": "Strong copyleft",
  unknown: "Unclassified",
  none: "No license",
} as const;

/** The verdict as a bento grid: a solid verdict block plus the numbers behind it. */
export function VerdictCard({ run, onSignal }: { run: RunResult; onSignal: (tab: string) => void }) {
  const s = run.summary.data;
  if (!s) return null;
  const downgraded = s.finalVerdict !== s.ruleVerdict;
  const level = CONF_LEVEL[s.confidence];
  const v = run.vulnerability.data;
  const f = run.fix.data;
  const h = run.health.data;
  const current = run.parser.data?.root.version ?? "";
  const total = v ? v.findings.length : null;

  return (
    <section className="bento" aria-label="Verdict">
      <div className={`tile tile-verdict ${VERDICT_CLASS[s.finalVerdict]}`}>
        <div className="label">
          Verdict · {run.mode === "live" ? "rule-based" : "rules + AI review"} · {fmtDate(run.generatedAt)}
        </div>
        <div className="word">{VERDICT_LABEL[s.finalVerdict]}</div>
        <div className="meta">
          {s.firedRules.length ? s.firedRules.map((r) => <RuleChip key={r} id={r} />) : <span className="chip">No rules fired</span>}
          <span className="chip">{run.rulesVersion}</span>
        </div>
        {downgraded && (
          <div className="why">
            The rules said {VERDICT_LABEL[s.ruleVerdict].toLowerCase()}; the AI review made it stricter.
          </div>
        )}
        <div className="action">
          <span className="label">Recommended</span>
          <strong>{s.recommendedAction}</strong>
        </div>
      </div>

      <button type="button" className="tile" onClick={() => onSignal("vulns")} style={{ textAlign: "left", font: "inherit", color: "inherit", cursor: "pointer" }}>
        <span className="label">Findings</span>
        <span className="num">{total ?? "—"}</span>
        <span className="sub">
          {total === null
            ? "Scan unavailable"
            : total === 0
              ? `None in ${v!.scannedNodes} packages`
              : SEV_ORDER.filter((x) => v!.counts[x]).map((x) => `${v!.counts[x]} ${x.toLowerCase()}`).join(" · ")}
          {v?.counts.malicious ? ` · ${v.counts.malicious} malicious` : ""}
        </span>
        {v && total! > 0 && (
          <span className="sev-bar" aria-hidden="true">
            {SEV_ORDER.map((x) => (v.counts[x] ? <span key={x} style={{ width: `${(v.counts[x] / total!) * 100}%`, background: SEV_COLOR[x] }} /> : null))}
          </span>
        )}
      </button>

      <button type="button" className="tile" onClick={() => onSignal("fix")} style={{ textAlign: "left", font: "inherit", color: "inherit", cursor: "pointer" }}>
        <span className="label">Fix</span>
        {f?.recommended ? (
          <>
            <span className="num mono">→ {f.recommended.targetVersion}</span>
            <span className="sub">
              {f.recommended.semverJump} from {current} · resolves {f.recommended.resolves.length}
            </span>
          </>
        ) : (
          <>
            <span className="num mono">{f ? (total ? "None" : "—") : "?"}</span>
            <span className="sub">{!f ? "Unavailable" : total ? (f.unfixable.length ? `${f.unfixable.length} with no fix` : "Fix in dependencies") : "Nothing to fix"}</span>
          </>
        )}
      </button>

      <div className="tile">
        <span className="label">Confidence</span>
        <span className="num" style={{ fontSize: "1.7rem" }}>
          {s.confidence.charAt(0) + s.confidence.slice(1).toLowerCase()}
        </span>
        <div className="confidence" aria-hidden="true">
          {[1, 2, 3].map((i) => (
            <i key={i} className={i <= level ? "on" : ""} />
          ))}
        </div>
      </div>

      <button type="button" className="tile" onClick={() => onSignal("health")} style={{ textAlign: "left", font: "inherit", color: "inherit", cursor: "pointer" }}>
        <span className="label">License</span>
        <span className="num" style={{ fontSize: "1.7rem", wordBreak: "break-word" }}>
          {h ? (h.license.value ?? "None") : "?"}
        </span>
        <span className="sub">{h ? LICENSE_CLASS[h.licenseRisk] : "Health data unavailable"}</span>
      </button>

      <div className="tile span-2">
        <span className="label">Key reasons · from the rule engine</span>
        <ol className="reasons">
          {s.reasons.map((r) => (
            <li key={r.text}>
              <div className="text">{r.text}</div>
              {r.evidence.length > 0 && (
                <div className="ev">
                  {r.evidence.map((e) => (
                    <EvidenceChip key={e} value={e} onSignal={onSignal} />
                  ))}
                </div>
              )}
            </li>
          ))}
        </ol>
      </div>

      <div className="tile span-2">
        {s.aiGenerated && s.narrative ? (
          <div className="narrative">
            <AiLabel />
            <p>{s.narrative}</p>
            {downgraded && s.downgradeReason && (
              <p className="small">
                <strong>Why stricter than the rules:</strong> {s.downgradeReason}
              </p>
            )}
          </div>
        ) : (
          <>
            <span className="label">Explanation</span>
            <p className="sub" style={{ fontSize: "0.95rem", margin: 0 }}>
              {run.mode === "live"
                ? "Rule-based verdict — AI analysis available for curated packages."
                : "Rule-based verdict — no AI narrative for this run."}
            </p>
          </>
        )}
      </div>
    </section>
  );
}
