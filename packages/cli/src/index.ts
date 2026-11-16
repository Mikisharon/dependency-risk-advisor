#!/usr/bin/env node
// CLI entry point. Commands (analyze, curate, guard, publish-runs, eval, eval:record, eval:ai)
// are added in later build-plan steps.
import type { RunResult } from "@dra/core";

export type { RunResult };

const [command] = process.argv.slice(2);
if (command) {
  console.error(`Unknown command: ${command}. No commands are implemented yet.`);
  process.exitCode = 1;
}
