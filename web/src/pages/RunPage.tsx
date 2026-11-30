import { useEffect, useRef, useState } from "react";
import type { AgentName, RunResult } from "@dra/core/edge";
import { Evidence, type TabId } from "../components/Evidence";
import { Lanes } from "../components/Lanes";
import { VerdictCard } from "../components/VerdictCard";
import { Pkg } from "../components/common";
import { WORKER_URL, loadCuratedRun } from "../lib/data";
import { AGENTS, initialLanes, runLive, type Lanes as LanesState, type LiveState } from "../lib/orchestrator";
import { href } from "../lib/router";

/** Lanes for a finished run (curated, or replayed from a RunResult). */
function lanesOf(run: RunResult): LanesState {
  const lanes = initialLanes();
  for (const a of AGENTS) {
    const r = run[a as AgentName];
    lanes[a] = { status: r.status, durationMs: r.durationMs, detail: null, warnings: r.warnings };
  }
  return lanes;
}

function RunView({ run, lanes }: { run: RunResult; lanes: LanesState }) {
  const [tab, setTab] = useState<TabId>("deps");
  const jump = (t: string) => {
    setTab(t as TabId);
    document.getElementById("evidence")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  return (
    <>
      <Lanes lanes={lanes} />
      <VerdictCard run={run} onSignal={jump} />
      <Evidence run={run} tab={tab} setTab={setTab} />
    </>
  );
}

function Header({ name, version, mode }: { name: string; version: string | null; mode: string }) {
  return (
    <header className="run-head">
      <div>
        <div className="eyebrow">Review</div>
        <h1>
          <Pkg name={name} version={version} />
        </h1>
      </div>
      <span className="mode-tag">{mode}</span>
    </header>
  );
}

export function LiveRun({ name, version }: { name: string; version: string | null }) {
  const [state, setState] = useState<LiveState | null>(null);
  const runId = useRef(0);

  useEffect(() => {
    const id = ++runId.current;
    setState(null);
    runLive({ name, version }, { baseUrl: WORKER_URL, onUpdate: (s) => id === runId.current && setState(s) }).then(
      (s) => id === runId.current && setState(s),
    );
  }, [name, version]);

  const resolved = state?.results.parser?.data?.root.version ?? version;
  const lanes = state?.lanes ?? initialLanes();

  return (
    <>
      <Header name={name} version={resolved} mode="live lookup · rules only" />
      {state?.run && state.run.summary.data ? (
        <RunView run={state.run} lanes={lanes} />
      ) : (
        <>
          <Lanes lanes={lanes} />
          {state?.fatal && state.done && (
            <div className="notice bad" style={{ marginTop: "1.5rem" }}>
              <strong>No verdict.</strong> {/[.!?]$/.test(state.fatal) ? state.fatal : `${state.fatal}.`}{" "}
              {/unreachable/.test(state.fatal) ? (
                <>
                  Check that the Worker is running at <code>{WORKER_URL}</code>.
                </>
              ) : (
                <a href={href.home()}>Try another package</a>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}

export function CuratedRun({ path }: { path: string }) {
  const [run, setRun] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRun(null);
    setError(null);
    loadCuratedRun(path).then(setRun, (e: Error) => setError(e.message));
  }, [path]);

  if (error) {
    return (
      <div className="notice bad">
        {error}. <a href={href.home()}>Back to curated reviews</a>
      </div>
    );
  }
  if (!run) return <p className="muted">Loading…</p>;
  const root = run.parser.data?.root;
  return (
    <>
      <Header name={root?.name ?? run.input.name} version={root?.version ?? run.input.version} mode="curated review · rules + AI" />
      <RunView run={run} lanes={lanesOf(run)} />
    </>
  );
}
