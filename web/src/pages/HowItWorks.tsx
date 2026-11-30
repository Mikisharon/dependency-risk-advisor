import type { RuleId } from "@dra/core/edge";
import { RuleChip, Stamp } from "../components/common";
import { RULES } from "../lib/rules";

function Box(p: { x: number; y: number; w: number; h: number; n: string; title: string; sub: string; ai?: boolean }) {
  return (
    <g>
      <rect x={p.x} y={p.y} width={p.w} height={p.h} rx="14" style={{ fill: "var(--tile)", stroke: "var(--line-2)" }} strokeWidth="1" />
      {p.ai && <rect x={p.x + 4} y={p.y + 4} width={p.w - 8} height={p.h - 8} rx="11" fill="none" style={{ stroke: "var(--accent)" }} strokeDasharray="4 3" />}
      <text x={p.x + 14} y={p.y + 22} style={{ fill: "var(--accent)", fontFamily: "var(--mono)" }} fontSize="11">
        {p.n}
      </text>
      <text x={p.x + 14} y={p.y + 44} fontSize="17" style={{ fontFamily: "var(--serif)" }} fontWeight="600">
        {p.title}
      </text>
      <text x={p.x + 14} y={p.y + 63} fontSize="11.5" style={{ fill: "var(--ink-3)", fontFamily: "var(--mono)" }}>
        {p.sub}
      </text>
    </g>
  );
}

function Arrow({ d }: { d: string }) {
  return <path d={d} fill="none" style={{ stroke: "var(--ink-2)" }} strokeWidth="1.5" markerEnd="url(#arrow)" />;
}

function Diagram() {
  return (
    <svg viewBox="0 0 960 300" role="img" aria-labelledby="diagram-title diagram-desc">
      <title id="diagram-title">Agent pipeline</title>
      <desc id="diagram-desc">
        Parser feeds Vulnerabilities and Health in parallel; both feed Fix; all feed the Verdict, where the rule engine sets the verdict and, for curated runs,
        AI writes an explanation checked by guardrails.
      </desc>
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M0,0 L10,5 L0,10 z" style={{ fill: "var(--ink-2)" }} />
        </marker>
      </defs>
      <Box x={10} y={110} w={160} h={80} n="01" title="Parser" sub="deps.dev tree" />
      <Box x={230} y={40} w={180} h={80} n="02" title="Vulnerabilities" sub="OSV.dev" />
      <Box x={230} y={180} w={180} h={80} n="03" title="Health" sub="npm · deps.dev · GitHub" />
      <Box x={470} y={110} w={160} h={80} n="04" title="Fix" sub="code + AI notes" ai />
      <Box x={690} y={20} w={260} h={110} n="05a" title="Rule engine" sub="G1–R4 → verdict, confidence" />
      <Box x={690} y={170} w={260} h={110} n="05b" title="AI narrative" sub="curated runs only" ai />
      <Arrow d="M170 140 C200 140 200 80 228 80" />
      <Arrow d="M170 160 C200 160 200 220 228 220" />
      <Arrow d="M410 80 C440 80 440 140 468 140" />
      <Arrow d="M410 220 C440 220 440 160 468 160" />
      <Arrow d="M630 140 C660 140 660 75 688 75" />
      <Arrow d="M820 130 L820 168" />
      <text x="830" y="146" fontSize="11" style={{ fill: "var(--accent)", fontFamily: "var(--mono)" }}>
        guardrails:
      </text>
      <text x="830" y="160" fontSize="11" style={{ fill: "var(--accent)", fontFamily: "var(--mono)" }}>
        stricter only
      </text>
      <text x="240" y="150" fontSize="11" style={{ fill: "var(--ink-3)", fontFamily: "var(--mono)" }}>
        in parallel
      </text>
    </svg>
  );
}

export function HowItWorks() {
  return (
    <>
      <div className="eyebrow">How it works</div>
      <h1 style={{ fontSize: "clamp(2rem, 4vw, 2.8rem)", maxWidth: "20ch" }}>Code decides. AI explains. Guardrails keep it honest.</h1>

      <section className="section">
        <h2>Five agents</h2>
        <p className="lede">
          Each agent is a pure function over public data with a typed output and a status. A failed source never stops the run: the signal becomes
          “unknown” and confidence drops. In the browser, each agent is one call to a Cloudflare Worker, which keeps every call within the free plan’s
          limits and caches results for 24 hours.
        </p>
        <div className="card diagram">
          <Diagram />
        </div>
      </section>

      <section className="section">
        <h2>The rules</h2>
        <p className="lede">The verdict is the most severe outcome among the rules that fire. If none fire, the package is adopted.</p>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Condition</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              {(Object.keys(RULES) as RuleId[]).map((id) => (
                <tr key={id}>
                  <td>
                    <RuleChip id={id} /> <strong style={{ marginLeft: "0.4rem" }}>{RULES[id].title}</strong>
                  </td>
                  <td>{RULES[id].text}</td>
                  <td>
                    <Stamp verdict={RULES[id].verdict} size="small" />
                  </td>
                </tr>
              ))}
              <tr>
                <td className="muted">—</td>
                <td>None of the above.</td>
                <td>
                  <Stamp verdict="ADOPT" size="small" />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="section two-col">
        <div>
          <h2>What code does</h2>
          <ul>
            <li>Resolves the exact version and up to 500 dependencies.</li>
            <li>Finds advisories and malware records for every package; maps severity from GitHub or CVSS.</li>
            <li>Reads license, deprecation, releases, downloads, repository and OpenSSF Scorecard.</li>
            <li>Picks the upgrade target: the smallest stable, non-deprecated version fixing every High and Critical finding.</li>
            <li>Applies the rules, sets confidence and writes the key reasons with evidence.</li>
          </ul>
        </div>
        <div>
          <h2>What AI does</h2>
          <ul>
            <li>Explains breaking changes between the current and target version, from the changelog.</li>
            <li>Writes the verdict narrative for curated packages.</li>
            <li>May make a verdict stricter, with a stated reason — never more lenient.</li>
            <li>Never chooses the target version or the verdict.</li>
          </ul>
          <p className="small muted">Live lookups use rules only; AI runs offline for curated packages and is labeled wherever it appears.</p>
        </div>
      </section>

      <section className="section">
        <h2>Guardrails</h2>
        <p className="lede">Enforced in code after every AI step. A failure drops or resets the AI output; it is never edited around.</p>
        <ol className="guardrails">
          <li className="card">
            <strong>No upgrades.</strong> If the AI’s verdict is less severe than the rule verdict, it is reset. Rule-engine fields are recomputed, so they
            can’t be edited either.
          </li>
          <li className="card">
            <strong>Grounding.</strong> Every advisory ID, version and license the narrative cites must exist in the agents’ data, or the narrative is dropped.
          </li>
          <li className="card">
            <strong>Published versions only.</strong> Versions in breaking-change notes must be real published versions, or the note is replaced with
            “Review the changelog before upgrading.”
          </li>
          <li className="card">
            <strong>Say the verdict.</strong> The narrative must name the final verdict, so text and badge can’t disagree.
          </li>
        </ol>
      </section>
    </>
  );
}
