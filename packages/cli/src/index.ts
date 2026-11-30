#!/usr/bin/env node
// CLI entry point. Implemented: analyze, curate, guard, publish-runs, eval, eval:record.
// Still to come: eval:ai.
import { runAnalyze } from "./analyze.js";
import { runCurate } from "./curate.js";
import { runEval, runEvalRecord } from "./eval.js";
import { runGuard } from "./guard.js";
import { runPublish } from "./publish.js";

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "analyze": {
      const { output, exitCode } = await runAnalyze(rest);
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return exitCode;
    }
    case "curate":
    case "guard":
    case "publish-runs":
    case "eval":
    case "eval:record": {
      const run = { curate: runCurate, guard: runGuard, "publish-runs": runPublish, eval: runEval, "eval:record": runEvalRecord }[command];
      const { report, exitCode } = await run(rest);
      process.stdout.write(`${report}
`);
      return exitCode;
    }
    default:
      console.error(
        command ? `Unknown command: ${command}` : "Usage: dra <command> …  (commands: analyze, curate, guard, publish-runs, eval, eval:record)",
      );
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  },
);
