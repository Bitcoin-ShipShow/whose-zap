// Bundles the three browser pages into public/build/. Run with --watch while developing.
import * as esbuild from "esbuild";

const opts = {
  entryPoints: ["src/client/board.ts", "src/client/play.ts", "src/client/host.ts"],
  outdir: "public/build",
  bundle: true,
  format: "esm",
  splitting: true,
  minify: true,
  sourcemap: true,
  target: "es2020",
  logLevel: "info",
  // lightning-tools lazily imports node:crypto on a path the browser never takes.
  external: ["crypto"],
};
if (process.argv.includes("--watch")) (await esbuild.context(opts)).watch();
else await esbuild.build(opts);
