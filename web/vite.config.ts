import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// GitHub Pages project site: https://mikisharon.github.io/dependency-risk-advisor/
// Routing is hash-based (#/run/…), so a refresh always requests index.html; public/404.html
// also turns path-style links (…/dependency-risk-advisor/run/express) into hash routes.
export const BASE = "/dependency-risk-advisor/";

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  if (command === "build" && !env.VITE_API_URL) {
    console.warn("\n⚠ VITE_API_URL is not set: live lookups will call http://127.0.0.1:8787.\n");
  }
  return {
    base: BASE,
    plugins: [react()],
    server: {
      port: 5173,
      // The Evaluation page bundles ../eval/results/*/report.json at build time.
      fs: { allow: [".."] },
    },
  };
});
