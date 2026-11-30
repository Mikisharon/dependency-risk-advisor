import type { RunResult } from "@dra/core/edge";
import { VERDICT_LABEL } from "../lib/rules";
import { AiLabel, EvidenceChip, RuleChip, Stamp, fmtDate } from "./common";

const CONF_LEVEL = { LOW: 1, MEDIUM: 2, HIGH: 3 } as const;

export function VerdictCard({ run, onSignal }: { run: RunResult; onSignal: (tab: string) => void }) {
  const s = run.summary.data;
  if (!s) return null;
  const downgraded = s.finalVerdict !== s.ruleVerdict;
  const level = CONF_LEVEL[s.confidence];

  return (
    <section className="card verdict" aria-label="Verdict">
      <div className="verdict-side">
        <div>
          <div className="eyebrow">Verdict</div>
          <Stamp verdict={s.finalVerdict} size="big" />
        </div>
        <dl className="kv">
          <dt>Confidence</dt>
          <dd>
            <div className="confidence" aria-label={`Confidence ${s.confidence}`}>
              {[1, 2, 3].map((i) => (
                <i key={i} className={i <= level ? "on" : ""} />
              ))}
            </div>
            <span className="small">{s.confidence.toLowerCase()}</span>
          </dd>
          <dt>Rules fired</dt>
          <dd style={{ display: "flex", gap: "0.3rem", flexWrap: "wrap" }}>
            {s.firedRules.length ? s.firedRules.map((r) => <RuleChip key={r} id={r} />) : <span className="small muted">none — all checks passed</span>}
          </dd>
          {downgraded && (
            <>
              <dt>Rule verdict</dt>
              <dd className="small">
                {VERDICT_LABEL[s.ruleVerdict]}, made stricter by the AI review
              </dd>
            </>
          )}
          <dt>Analyzed</dt>
          <dd className="small mono">
            {fmtDate(run.generatedAt)} · {run.rulesVersion}
          </dd>
        </dl>
      </div>

      <div className="verdict-main">
        <div>
          <div className="rule-label" style={{ marginBottom: "0.7rem" }}>
            Key reasons · from the rule engine
          </div>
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

        <div className="action">
          <span className="rule-label">Recommended action</span>
          <strong>{s.recommendedAction}</strong>
        </div>

        {s.aiGenerated && s.narrative ? (
          <div className="narrative">
            <AiLabel />
            <p>{s.narrative}</p>
            {downgraded && s.downgradeReason && (
              <p className="small" style={{ fontFamily: "var(--sans)" }}>
                <strong>Why stricter than the rules:</strong> {s.downgradeReason}
              </p>
            )}
          </div>
        ) : run.mode === "live" ? (
          <div className="notice">Rule-based verdict — AI analysis available for curated packages.</div>
        ) : (
          <div className="notice">Rule-based verdict — no AI narrative for this run.</div>
        )}
      </div>
    </section>
  );
}
