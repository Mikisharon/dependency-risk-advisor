import { useEffect, useState, type FormEvent } from "react";
import { loadCuratedIndex, type CuratedEntry } from "../lib/data";
import { AGENT_INFO } from "../lib/rules";
import { href, parseSpec } from "../lib/router";
import { AiLabel, RuleChip, Stamp } from "../components/common";
import type { RuleId } from "@dra/core/edge";

const EXAMPLES = ["express", "lodash@4.17.15", "request", "react"];

export function Home() {
  const [spec, setSpec] = useState("");
  const [curated, setCurated] = useState<CuratedEntry[] | null>(null);

  useEffect(() => {
    loadCuratedIndex().then(setCurated);
  }, []);

  const go = (value: string) => {
    const { name, version } = parseSpec(value);
    if (name) window.location.hash = href.live(name, version);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    go(spec);
  };

  return (
    <>
      <section className="hero">
        <div>
          <div className="eyebrow">npm dependency review</div>
          <h1>
            Should you <em>adopt</em> this package?
          </h1>
          <p className="lede">
            Five agents check the dependency tree, known vulnerabilities and malware, maintenance and license, and the cheapest safe upgrade. Code rules
            set the verdict; AI only explains it, and can never make it more lenient.
          </p>
          <form className="search" onSubmit={submit} role="search">
            <label htmlFor="pkg" className="sr-only">
              npm package, optionally with an exact version
            </label>
            <input
              id="pkg"
              value={spec}
              onChange={(e) => setSpec(e.target.value)}
              placeholder="package or package@1.2.3"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
            />
            <button className="btn" type="submit" disabled={!spec.trim()}>
              Analyze
            </button>
          </form>
          <div className="examples">
            Try
            {EXAMPLES.map((ex) => (
              <button key={ex} type="button" onClick={() => go(ex)}>
                {ex}
              </button>
            ))}
          </div>
        </div>

        <aside className="card ledger-preview" aria-label="The five agents">
          <div className="eyebrow">The pipeline</div>
          <ol>
            {Object.values(AGENT_INFO).map((a) => (
              <li key={a.n}>
                <span className="n">{a.n}</span>
                <span>
                  <strong>{a.title}</strong> — {a.what}
                </span>
                <span className="k">{a.kind}</span>
              </li>
            ))}
          </ol>
        </aside>
      </section>

      <section className="section">
        <h2>Curated reviews</h2>
        <p className="lede">Packages analyzed end to end, including AI-written explanations that passed the grounding guardrails.</p>
        {curated === null ? (
          <p className="muted">Loading…</p>
        ) : curated.length === 0 ? (
          <div className="empty">
            No curated runs published yet. Create one with <code>npm run curate -- &lt;pkg&gt;</code>, run the AI skills and{" "}
            <code>npm run guard</code>, then <code>npm run publish-runs</code>.
          </div>
        ) : (
          <div className="cards">
            {curated.map((c) => (
              <a key={c.path} className="card run-card" href={href.curated(c.path)}>
                <div className="pkg">
                  {c.name}
                  <span>@{c.version}</span>
                </div>
                {c.finalVerdict && (
                  <div>
                    <Stamp verdict={c.finalVerdict} size="small" />
                  </div>
                )}
                <div className="meta">
                  {c.firedRules.map((r) => (
                    <RuleChip key={r} id={r as RuleId} />
                  ))}
                  {c.confidence && <span className="chip">confidence {c.confidence.toLowerCase()}</span>}
                  {c.aiGenerated && <AiLabel>AI review</AiLabel>}
                </div>
              </a>
            ))}
          </div>
        )}
      </section>

      <section className="section split">
        <div>
          <h3>Rules decide</h3>
          <p>Seven hard rules (G1–R4) produce the verdict from the agents' data. Every verdict shows which rules fired and the evidence behind them.</p>
          <a href={href.how()}>How it works →</a>
        </div>
        <div>
          <h3>AI explains</h3>
          <p>For curated runs, AI writes the narrative and the breaking-change notes. Every ID, version and license it cites must exist in the data.</p>
          <a href={href.how()}>The guardrails →</a>
        </div>
        <div>
          <h3>Measured</h3>
          <p>A labeled set of real packages scores the rules. A false “Adopt” is the critical error; the release bar allows zero.</p>
          <a href={href.eval()}>Evaluation →</a>
        </div>
      </section>
    </>
  );
}
