#!/usr/bin/env node
// CLI entry point. Implemented: analyze. Still to come (build plan): curate, guard, publish-runs,
// eval, eval:record, eval:ai.
import { runAnalyze } from "./analyze.js";

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "analyze": {
      const { output, exitCode } = await runAnalyze(rest);
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return exitCode;
    }
    default:
      console.error(command ? `Unknown command: ${command}` : "Usage: dra <command> …  (commands: analyze)");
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
