import { thresholds } from "@dra/core/edge";
import { CuratedRun, LiveRun } from "./pages/RunPage";
import { Evaluation } from "./pages/Evaluation";
import { Home } from "./pages/Home";
import { HowItWorks } from "./pages/HowItWorks";
import { href, useRoute, type Route } from "./lib/router";

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case "home":
      return <Home />;
    case "live":
      return <LiveRun key={`${route.name}@${route.version}`} name={route.name} version={route.version} />;
    case "curated":
      return <CuratedRun key={route.path} path={route.path} />;
    case "how":
      return <HowItWorks />;
    case "eval":
      return <Evaluation />;
    default:
      return (
        <div className="notice">
          Page not found. <a href={href.home()}>Go home</a>
        </div>
      );
  }
}

export function App() {
  const route = useRoute();
  const current = (p: Route["page"]) => (route.page === p ? "page" : undefined);
  return (
    <>
      <header className="masthead">
        <div className="masthead-inner">
          <a className="wordmark" href={href.home()}>
            Dependency <span>Risk</span> Advisor
          </a>
          <span className="docref">{thresholds.rulesVersion}</span>
          <nav aria-label="Main">
            <a href={href.home()} aria-current={current("home")}>
              Review
            </a>
            <a href={href.how()} aria-current={current("how")}>
              How it works
            </a>
            <a href={href.eval()} aria-current={current("eval")}>
              Evaluation
            </a>
          </nav>
        </div>
      </header>
      <main>
        <Page route={route} />
      </main>
      <footer>
        <span>Data: deps.dev, OSV.dev, npm, GitHub, OpenSSF Scorecard.</span>
        <span>Not legal or security advice — a starting point for review.</span>
      </footer>
    </>
  );
}
