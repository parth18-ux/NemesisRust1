// Builds to service/static/assets/ui/ with fixed names (index.html, app.js, app.css): no hashes and one chunk, so the server can
// embed the three files by name (crates/rusetect-server/src/lib.rs, ASSETS) and no deployment needs Node.
// esbuild compiles the TSX (React's automatic JSX runtime); no React plugin, so `npm run dev` reloads the page on change.
import {defineConfig} from "vitest/config";

export default defineConfig({
  base: "/assets/ui/",
  esbuild: {jsx: "automatic"},
  // results/ and research/out/ sit outside web/: the landing page imports its numbers from there at build time.
  // `npm run dev` proxies the API to a local server on :8000.
  server: {fs: {allow: [".."]}, proxy: {"/api": "http://localhost:8000"}},
  build: {
    outDir: "../service/static/assets/ui",
    emptyOutDir: true,
    modulePreload: false,
    cssCodeSplit: false,
    assetsInlineLimit: 0,
    rollupOptions: {output: {entryFileNames: "app.js", assetFileNames: "app.css", inlineDynamicImports: true}},
  },
  test: {environment: "node", include: ["test/**/*.test.ts"]},
});
