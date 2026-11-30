import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Static build for GitHub Pages: relative base + hash routing, so it works under any repo path.
export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    port: 5173,
    // The Evaluation page bundles ../eval/results/*/report.json at build time.
    fs: { allow: [".."] },
  },
});
