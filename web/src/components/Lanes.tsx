import type { AgentName } from "@dra/core/edge";
import type { Lane, Lanes as LanesState } from "../lib/orchestrator";
import { AGENT_INFO } from "../lib/rules";

function LaneBox({ agent, lane }: { agent: AgentName; lane: Lane }) {
  const info = AGENT_INFO[agent];
  return (
    <div className="lane" data-status={lane.status} aria-live="polite">
      <div className="n">
        <span>
          {info.n} · {info.kind}
        </span>
        <span className={`status ${lane.status}`}>{lane.status}</span>
      </div>
      <div className="title">{info.title}</div>
      <div className="detail">
        {lane.detail ?? (lane.status === "waiting" ? "—" : lane.status === "running" ? "working…" : "")}
        {lane.durationMs !== null && lane.status !== "running" && (
          <span className="muted">
            {lane.detail ? " · " : ""}
            {lane.durationMs < 1000 ? `${lane.durationMs} ms` : `${(lane.durationMs / 1000).toFixed(1)} s`}
          </span>
        )}
      </div>
      {lane.warnings.length > 0 && (
        <details>
          <summary>
            {lane.warnings.length} warning{lane.warnings.length === 1 ? "" : "s"}
          </summary>
          <ul>
            {lane.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="bar" />
    </div>
  );
}

/** Parser → (Vulnerabilities ∥ Health) → Fix → Verdict, as a ledger of five lanes. */
export function Lanes({ lanes }: { lanes: LanesState }) {
  return (
    <section className="ledger" aria-label="Agent progress">
      <LaneBox agent="parser" lane={lanes.parser} />
      <div className="lane parallel">
        <LaneBox agent="vulnerability" lane={lanes.vulnerability} />
        <LaneBox agent="health" lane={lanes.health} />
      </div>
      <LaneBox agent="fix" lane={lanes.fix} />
      <LaneBox agent="summary" lane={lanes.summary} />
    </section>
  );
}
