import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Tests run against source, so they don't need a prior `npm run build`.
    alias: [
      { find: /^@dra\/core\/edge$/, replacement: fileURLToPath(new URL("./packages/core/src/edge.ts", import.meta.url)) },
      { find: /^@dra\/core$/, replacement: fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)) },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "web/test/**/*.test.ts"],
    environment: "node",
  },
});
