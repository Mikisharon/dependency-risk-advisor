// Hash routing (GitHub Pages serves one index.html; no server rewrites needed).
//   #/                      Home
//   #/run/<name>[@version]  Live run (Worker)
//   #/curated/<path>        Curated run (data/runs/<path>)
//   #/how                   How it works
//   #/eval                  Evaluation

import { useEffect, useState } from "react";

export type Route =
  | { page: "home" }
  | { page: "live"; name: string; version: string | null }
  | { page: "curated"; path: string }
  | { page: "how" }
  | { page: "eval" }
  | { page: "missing" };

/** `lodash@4.17.15` → { lodash, 4.17.15 }; `@colors/colors` → { @colors/colors, null }. */
export function parseSpec(spec: string): { name: string; version: string | null } {
  const s = spec.trim();
  const at = s.lastIndexOf("@");
  if (at <= 0) return { name: s, version: null };
  return { name: s.slice(0, at), version: s.slice(at + 1) || null };
}

export function parseRoute(hash: string): Route {
  const path = decodeURIComponent(hash.replace(/^#\/?/, ""));
  if (path === "") return { page: "home" };
  if (path === "how") return { page: "how" };
  if (path === "eval") return { page: "eval" };
  if (path.startsWith("run/") && path.length > 4) return { page: "live", ...parseSpec(path.slice(4)) };
  if (path.startsWith("curated/") && path.length > 8) return { page: "curated", path: path.slice(8) };
  return { page: "missing" };
}

export const href = {
  home: () => "#/",
  live: (name: string, version: string | null) => `#/run/${encodeURIComponent(version ? `${name}@${version}` : name)}`,
  curated: (path: string) => `#/curated/${encodeURIComponent(path)}`,
  how: () => "#/how",
  eval: () => "#/eval",
};

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const on = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}
