import { useState } from "react";
import { Stamp, fmtDate } from "../components/common";
import { evalReports, type EvalReport, type Verdict } from "../lib/data";
import { VERDICT_LABEL } from "../lib/rules";

const VERDICTS: Verdict[] = ["ADOPT", "ADOPT_WITH_CONDITIONS", "AVOID"];
const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);

function Matrix({ report }: { report: EvalReport }) {
  const c = report.metrics.confusion;
  return (
    <div className="matrix" role="table" aria-label="Confusion matrix: rows expected, columns actual">
      <div className="h" role="columnheader">
        expected ↓ · actual →
      </div>
      {VERDICTS.map((v) => (
        <div key={v} className="h" role="columnheader">
          {VERDICT_LABEL[v]}
        </div>
      ))}
      {VERDICTS.map((e) => [
        <div key={`${e}-h`} className="h" role="rowheader">
          {VERDICT_LABEL[e]}
        </div>,
        ...VERDICTS.map((a) => {
          const n = c[e][a];
          const critical = a === "ADOPT" && e !== "ADOPT" && n > 0;
          return (
            <div
              key={`${e}-${a}`}
              role="cell"
              className={e === a ? "diag" : ""}
              style={critical ? { background: "var(--avoid-bg)", color: "var(--avoid)", fontWeight: 700 } : n && e !== a ? { background: "var(--cond-bg)" } : undefined}
            >
              {n}
            </div>
          );
        }),
      ])}
    </div>
  );
}

export function Evaluation() {
  const reports = evalReports();
  const [i, setI] = useState(0);
  const report = reports[i];

  return (
    <>
      <div className="eyebrow">Evaluation</div>
      <h1 style={{ fontSize: "clamp(2rem, 4vw, 2.8rem)", maxWidth: "22ch" }}>Scored against labeled packages, before anyone trusts a verdict.</h1>
      <p className="lede" style={{ marginTop: "1rem", color: "var(--ink-2)", maxWidth: "62ch" }}>
        Each case is a real npm package with its expected verdict written down before the first run. Upstream responses are frozen as fixtures, so a score is
        reproducible. The costs are asymmetric: a false <strong>Adopt</strong> is the critical error.
      </p>

      {!report ? (
        <div className="empty section">
          No evaluation report yet. Record fixtures with <code>npm run eval:record -- &lt;case-id&gt;</code>, then run <code>npm run eval</code> and rebuild the site.
        </div>
      ) : (
        <>
          <section className="section">
            <div style={{ display: "flex", gap: "1rem", alignItems: "baseline", flexWrap: "wrap" }}>
              <h2>
                Release bar · <span className="mono">{report.rulesVersion}</span>
              </h2>
              {reports.length > 1 && (
                <select value={i} onChange={(e) => setI(Number(e.target.value))} aria-label="Rules version">
                  {reports.map((r, j) => (
                    <option key={r.rulesVersion} value={j}>
                      {r.rulesVersion}
                    </option>
                  ))}
                </select>
              )}
              <span className="small muted">
                {fmtDate(report.generatedAt)} · {report.set === "all" ? "all cases" : `${report.set} set only`}
              </span>
            </div>
            <div className="metric-row" style={{ margin: "1rem 0 1.4rem" }}>
              <div className={`card metric ${report.metrics.falseAdopt.length ? "alarm" : ""}`}>
                <div className="rule-label">False Adopt</div>
                <div className="big">{report.metrics.falseAdopt.length}</div>
                <div className="small muted">critical · target 0</div>
              </div>
              <div className="card metric">
                <div className="rule-label">Tuning accuracy</div>
                <div className="big">{pct(report.metrics.tuning.verdictAccuracy)}</div>
                <div className="small muted">
                  {report.metrics.tuning.scored}/{report.metrics.tuning.cases} scored · target 90%
                </div>
              </div>
              <div className="card metric">
                <div className="rule-label">Holdout accuracy</div>
                <div className="big">{pct(report.metrics.holdout.verdictAccuracy)}</div>
                <div className="small muted">
                  {report.metrics.holdout.scored}/{report.metrics.holdout.cases} scored · target 80%
                </div>
              </div>
              <div className="card metric">
                <div className="rule-label">False Avoid</div>
                <div className="big">{report.metrics.falseAvoid.length}</div>
                <div className="small muted">minor</div>
              </div>
            </div>
            <div className="bar-list">
              {report.releaseBar.map((b) => (
                <div key={b.metric} className="card bar-item">
                  <span className={`mark ${b.pass === null ? "na" : b.pass ? "pass" : "fail"}`}>{b.pass === null ? "N/A" : b.pass ? "PASS" : "FAIL"}</span>
                  <span>
                    {b.metric}
                    <div className="small muted">{b.actual}</div>
                  </span>
                  <span className="small mono muted">target {b.target}</span>
                </div>
              ))}
            </div>
            <p className="small" style={{ marginTop: "0.8rem" }}>
              Overall: <strong>{report.passed ? "release bar passed" : "release bar not met"}</strong>
            </p>
          </section>

          <section className="section">
            <h2>Confusion matrix</h2>
            <p className="lede">Rule verdicts against the labels. Anything in the Adopt column below the diagonal is a false Adopt.</p>
            <Matrix report={report} />
          </section>

          <section className="section">
            <h2>Cases</h2>
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Case</th>
                    <th>Set</th>
                    <th>Expected</th>
                    <th>Rules said</th>
                    <th>Fired</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {report.cases.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <span className="mono">{c.id}</span>
                        <div className="small muted">{c.category}</div>
                      </td>
                      <td>{c.set}</td>
                      <td>
                        <Stamp verdict={c.expectedVerdict} size="small" />
                      </td>
                      <td>{c.actual ? <Stamp verdict={c.actual.ruleVerdict} size="small" /> : <span className="muted">—</span>}</td>
                      <td className="mono small">{c.actual?.firedRules.join(", ") || "—"}</td>
                      <td>
                        {c.status !== "scored" ? (
                          <span className="status waiting">{c.status}</span>
                        ) : c.pass ? (
                          <span className="status ok">pass</span>
                        ) : (
                          <details>
                            <summary>
                              <span className="status failed">fail</span>
                            </summary>
                            <ul className="small">
                              {c.failures.map((f) => (
                                <li key={f}>{f}</li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </>
  );
}
