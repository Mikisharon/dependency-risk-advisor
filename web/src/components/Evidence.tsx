import { useMemo, useState } from "react";
import { thresholds, type DepNode, type Finding, type HealthOutput, type HealthSignal, type RunResult } from "@dra/core/edge";
import { AiLabel, fmtDate, fmtInt } from "./common";

export type TabId = "deps" | "vulns" | "health" | "fix";

export function Evidence({ run, tab, setTab }: { run: RunResult; tab: TabId; setTab: (t: TabId) => void }) {
  const findings = run.vulnerability.data?.findings ?? [];
  const tabs: { id: TabId; label: string; count?: number }[] = [
    { id: "deps", label: "Dependencies", count: run.parser.data?.nodes.length },
    { id: "vulns", label: "Vulnerabilities", count: run.vulnerability.data ? findings.length : undefined },
    { id: "health", label: "Health" },
    { id: "fix", label: "Fix" },
  ];
  return (
    <section className="tabs" id="evidence">
      <div className="tablist" role="tablist" aria-label="Evidence">
        {tabs.map((t) => (
          <button key={t.id} role="tab" id={`tab-${t.id}`} aria-selected={tab === t.id} aria-controls={`panel-${t.id}`} onClick={() => setTab(t.id)}>
            {t.label}
            {t.count !== undefined && <span className="count">{t.count}</span>}
          </button>
        ))}
      </div>
      <div className="tabpanel" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "deps" && <DepsTab run={run} />}
        {tab === "vulns" && <VulnsTab run={run} />}
        {tab === "health" && <HealthTab run={run} />}
        {tab === "fix" && <FixTab run={run} />}
      </div>
    </section>
  );
}

function Unavailable({ what, warnings }: { what: string; warnings: string[] }) {
  return (
    <div className="notice bad">
      <strong>{what} data unavailable.</strong> {warnings[0] ?? ""} This lowers the verdict's confidence.
    </div>
  );
}

// ---------- dependencies ----------

const key = (n: { name: string; version: string }) => `${n.name}@${n.version}`;

function DepsTab({ run }: { run: RunResult }) {
  const tree = run.parser.data;
  const findings = run.vulnerability.data?.findings ?? [];
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [expandAll, setExpandAll] = useState(false);

  const model = useMemo(() => {
    if (!tree) return null;
    const children = new Map<number, number[]>();
    for (const e of tree.edges) children.set(e.from, [...(children.get(e.from) ?? []), e.to]);
    const flagged = new Map<string, number>();
    for (const f of findings) flagged.set(key(f.package), (flagged.get(key(f.package)) ?? 0) + 1);
    // A node "leads to" a flag if it or any descendant is flagged.
    const leads = new Map<number, boolean>();
    const visit = (i: number, seen: Set<number>): boolean => {
      if (leads.has(i)) return leads.get(i)!;
      if (seen.has(i)) return false;
      seen.add(i);
      const self = flagged.has(key(tree.nodes[i]!));
      const below = (children.get(i) ?? []).map((c) => visit(c, seen)).some(Boolean);
      leads.set(i, self || below);
      return self || below;
    };
    visit(0, new Set());
    // Show each package's subtree once, at its shallowest position (breadth-first): that edge is
    // canonical; other edges to it render as "shown elsewhere".
    const canonical = new Set<string>();
    const seen = new Set<number>([0]);
    const queue = [0];
    while (queue.length) {
      const i = queue.shift()!;
      for (const c of children.get(i) ?? []) {
        if (seen.has(c)) continue;
        seen.add(c);
        canonical.add(`${i}>${c}`);
        queue.push(c);
      }
    }
    return { children, flagged, leads, canonical };
  }, [tree, findings]);

  if (!tree || !model) return <Unavailable what="Dependency" warnings={run.parser.warnings} />;
  const direct = tree.nodes.filter((n) => n.relation === "DIRECT").length;

  return (
    <div>
      <div className="tree-tools">
        <span className="muted">
          {tree.nodes.length - 1} dependencies · {direct} direct · {model.flagged.size} with findings
        </span>
        <label>
          <input type="checkbox" checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} /> only paths to findings
        </label>
        <label>
          <input type="checkbox" checked={expandAll} onChange={(e) => setExpandAll(e.target.checked)} /> expand all
        </label>
      </div>
      {tree.truncated && <div className="notice warn" style={{ marginBottom: "0.8rem" }}>The tree was capped at 500 packages; deeper dependencies are not shown or scanned.</div>}
      {tree.edges.length === 0 && tree.nodes.length > 1 && <div className="notice warn">Dependency graph unavailable; showing packages only.</div>}
      <div className="tree card" style={{ padding: "1rem 1.2rem" }}>
        <ul>
          <TreeNode i={0} parent={null} nodes={tree.nodes} model={model} onlyFlagged={onlyFlagged} expandAll={expandAll} depth={0} />
        </ul>
      </div>
    </div>
  );
}

function TreeNode(props: {
  i: number;
  parent: number | null;
  nodes: DepNode[];
  model: { children: Map<number, number[]>; flagged: Map<string, number>; leads: Map<number, boolean>; canonical: Set<string> };
  onlyFlagged: boolean;
  expandAll: boolean;
  depth: number;
}) {
  const { i, parent, nodes, model, onlyFlagged, expandAll, depth } = props;
  const [open, setOpen] = useState(depth < 1);
  const node = nodes[i]!;
  const count = model.flagged.get(key(node)) ?? 0;
  const repeat = parent !== null && !model.canonical.has(`${parent}>${i}`);
  const kids = (model.children.get(i) ?? []).filter((c) => !onlyFlagged || model.leads.get(c));
  const isOpen = (expandAll || open || (onlyFlagged && model.leads.get(i))) && !repeat;

  return (
    <li>
      <span className={`node ${count ? "flagged" : ""}`}>
        {kids.length > 0 && !repeat ? (
          <button className="toggle" aria-expanded={!!isOpen} aria-label={`${isOpen ? "Collapse" : "Expand"} ${node.name}`} onClick={() => setOpen(!isOpen)}>
            {isOpen ? "▾" : "▸"}
          </button>
        ) : (
          <span style={{ width: "1.1rem", display: "inline-block" }} />
        )}
        <span className="nm">{node.name}</span>
        <span className="ver">{node.version}</span>
        {count > 0 && <span className="sev HIGH">{count} finding{count === 1 ? "" : "s"}</span>}
        {repeat && kids.length > 0 && <span className="dupe">shown elsewhere in the tree</span>}
      </span>
      {isOpen && kids.length > 0 && (
        <ul>
          {kids.map((c) => (
            <TreeNode key={c} {...props} i={c} parent={i} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

// ---------- vulnerabilities ----------

function VulnsTab({ run }: { run: RunResult }) {
  const v = run.vulnerability.data;
  if (!v) return <Unavailable what="Vulnerability" warnings={run.vulnerability.warnings} />;
  if (!v.findings.length) {
    return <div className="notice">No known vulnerabilities in any of the {v.scannedNodes} packages scanned (OSV.dev).</div>;
  }
  return (
    <div className="table-wrap">
      <p className="small muted">
        {v.findings.length} findings across {v.scannedNodes} packages ·{" "}
        {(["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"] as const)
          .filter((s) => v.counts[s])
          .map((s) => `${v.counts[s]} ${s.toLowerCase()}`)
          .join(" · ")}
        {v.counts.malicious ? ` · ${v.counts.malicious} malicious` : ""}
      </p>
      <table className="data">
        <thead>
          <tr>
            <th>Severity</th>
            <th>Advisory</th>
            <th>Package</th>
            <th>Fixed in</th>
            <th>Summary</th>
          </tr>
        </thead>
        <tbody>
          {v.findings.map((f: Finding) => (
            <tr key={`${f.id}-${key(f.package)}`}>
              <td>
                <span className={`sev ${f.severity}`}>{f.severity}</span>
                {f.malicious && <span className="mal">MALWARE</span>}
              </td>
              <td className="mono">
                <a href={f.url} target="_blank" rel="noreferrer">
                  {f.id} ↗
                </a>
                {f.aliases.length > 0 && <div className="small muted">{f.aliases.join(", ")}</div>}
              </td>
              <td className="mono">
                {key(f.package)}
                <div className="small muted">{f.relation === "SELF" ? "this package" : f.relation.toLowerCase()}</div>
              </td>
              <td className="mono">{f.fixedVersions.length ? f.fixedVersions.join(", ") : <span className="muted">no fix</span>}</td>
              <td>{f.summary}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- health ----------

function Signal(props: { label: string; signal?: HealthSignal<unknown>; value?: React.ReactNode; note?: React.ReactNode; tone?: "flag" | "warn" }) {
  const { label, signal, note, tone } = props;
  const known = props.value !== undefined ? props.value !== null : signal?.value !== null && signal?.value !== undefined;
  const value = props.value !== undefined ? props.value : String(signal?.value ?? "");
  return (
    <div className={`card signal ${tone ?? ""}`}>
      <div className="label">{label}</div>
      <div className={`value ${known ? "" : "unknown"}`}>{known ? value : signal?.source ? "none" : "unknown"}</div>
      {note && <div className="note">{note}</div>}
      <div className="src">{signal?.source ? `source: ${signal.source}` : signal ? "source: unavailable" : ""}</div>
    </div>
  );
}

const LICENSE_NOTE: Record<HealthOutput["licenseRisk"], string> = {
  permissive: "Permissive — few obligations.",
  "weak-copyleft": "Weak copyleft — obligations on modified files.",
  "strong-copyleft": "Strong copyleft — may impose obligations on your code (R2).",
  unknown: "Could not be classified — review it.",
  none: "No license granted (R2).",
};

function HealthTab({ run }: { run: RunResult }) {
  const h = run.health.data;
  if (!h) return <Unavailable what="Health" warnings={run.health.warnings} />;
  const stale = h.monthsSinceRelease !== null && h.monthsSinceRelease >= thresholds.staleMonths;
  const repoUrl = h.repo.value ? `https://${h.repo.value}` : null;
  return (
    <div className="signals">
      <Signal
        label="License"
        signal={h.license}
        note={LICENSE_NOTE[h.licenseRisk]}
        tone={h.licenseRisk === "strong-copyleft" || h.licenseRisk === "none" ? "flag" : h.licenseRisk === "unknown" ? "warn" : undefined}
      />
      <Signal
        label="Deprecated"
        signal={h.deprecated}
        value={h.deprecated.value ?? (h.deprecated.source ? "No" : null)}
        tone={h.deprecated.value ? "flag" : undefined}
        note={h.deprecated.value ? "Deprecated on npm (G3)." : undefined}
      />
      <Signal
        label="Last release"
        signal={h.lastReleaseAt}
        value={h.lastReleaseAt.value ? fmtDate(h.lastReleaseAt.value) : null}
        note={
          h.monthsSinceRelease !== null
            ? `${h.monthsSinceRelease} months ago · stale after ${thresholds.staleMonths} months${stale ? " (stale)" : ""}`
            : undefined
        }
        tone={stale ? "warn" : undefined}
      />
      <Signal
        label="Repository"
        signal={h.repo}
        value={repoUrl ? <a href={repoUrl} target="_blank" rel="noreferrer" className="mono" style={{ fontSize: "0.85rem" }}>{h.repo.value} ↗</a> : null}
        note={!h.repo.value && h.repo.source ? "No source repository linked." : undefined}
        tone={!h.repo.value && h.repo.source ? "warn" : undefined}
      />
      <Signal
        label="Archived"
        signal={h.archived}
        value={h.archived.value === null ? null : h.archived.value ? "Yes" : "No"}
        tone={h.archived.value ? "flag" : undefined}
        note={h.archived.value ? "Archived repositories get no fixes (R3)." : undefined}
      />
      <Signal label="Last commit" signal={h.lastCommitAt} value={h.lastCommitAt.value ? fmtDate(h.lastCommitAt.value) : null} />
      <Signal label="Weekly downloads" signal={h.weeklyDownloads} value={h.weeklyDownloads.value === null ? null : fmtInt(h.weeklyDownloads.value)} />
      <Signal label="Maintainers" signal={h.maintainersCount} value={h.maintainersCount.value === null ? null : String(h.maintainersCount.value)} note="Listed when this version was published." />
      <Signal label="Open issues" signal={h.openIssues} value={h.openIssues.value === null ? null : fmtInt(h.openIssues.value)} />
      <Signal
        label="OpenSSF Scorecard"
        signal={h.scorecard}
        value={h.scorecard.value === null ? null : `${h.scorecard.value.toFixed(1)} / 10`}
        note={h.scorecard.value === null && !h.scorecard.source ? "No Scorecard for this project." : undefined}
      />
    </div>
  );
}

// ---------- fix ----------

function FixTab({ run }: { run: RunResult }) {
  const f = run.fix.data;
  const current = run.parser.data?.root.version ?? run.input.version ?? "";
  if (!f) return <Unavailable what="Fix" warnings={run.fix.warnings} />;
  const findings = new Map((run.vulnerability.data?.findings ?? []).map((x) => [x.id, x]));
  const rec = f.recommended;

  return (
    <div style={{ display: "grid", gap: "1.2rem" }}>
      {rec ? (
        <div className="card upgrade">
          <div>
            <div className="eyebrow">Recommended upgrade · {rec.semverJump}</div>
            <div className="path">
              {current}
              <span>→</span>
              {rec.targetVersion}
            </div>
          </div>
          <div className="small">
            Resolves {rec.resolves.length} finding{rec.resolves.length === 1 ? "" : "s"}
            {rec.remaining.length > 0 && <> · leaves {rec.remaining.length} (fixed in a later option)</>}. The target is chosen by code: the smallest
            published, non-deprecated, stable version that fixes every High and Critical finding.
          </div>
          {rec.breakingNotes && (
            <div className="narrative" style={{ gridColumn: "1 / -1" }}>
              <AiLabel>AI-generated · breaking changes</AiLabel>
              <p>{rec.breakingNotes}</p>
              {rec.breakingNotesSource && (
                <a className="small" href={rec.breakingNotesSource} target="_blank" rel="noreferrer">
                  Based on {rec.breakingNotesSource} ↗
                </a>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className={`notice ${f.unfixable.length ? "bad" : ""}`}>
          {findings.size === 0 ? "Nothing to fix: no known vulnerabilities." : "No single upgrade of this package resolves every High and Critical finding."}
        </div>
      )}

      {f.options.length > 1 && (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Target</th>
                <th>Jump</th>
                <th>Resolves</th>
                <th>Remaining</th>
              </tr>
            </thead>
            <tbody>
              {f.options.map((o) => (
                <tr key={o.targetVersion}>
                  <td className="mono">{o.targetVersion}</td>
                  <td>{o.semverJump}</td>
                  <td className="mono small">{o.resolves.join(", ") || "—"}</td>
                  <td className="mono small">{o.remaining.join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {f.unfixable.length > 0 && (
        <div className="notice bad">
          <strong>No fixed version exists</strong> for {f.unfixable.map((id) => `${id}${findings.get(id) ? ` (${key(findings.get(id)!.package)})` : ""}`).join(", ")}.
        </div>
      )}
      {f.transitiveOnly.length > 0 && (
        <div className="notice warn">
          <strong>{f.transitiveOnly.length} finding{f.transitiveOnly.length === 1 ? "" : "s"} in dependencies</strong> ({f.transitiveOnly.join(", ")}): fixed by updating the
          dependency, or by a newer version of this package that pulls a fixed one — verify with <code>npm ls</code>.
        </div>
      )}
    </div>
  );
}
