// Build-only config for the portable static ZIP (`pnpm build:static`). The Next
// app is untouched by this: it renders the same Home component through Vite
// with a relative base, so the output works under any directory.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const repo = dirname(fileURLToPath(import.meta.url));

/** Emits THIRD_PARTY_LICENSES.txt for exactly the packages that reach the bundle. */
function bundledLicences(): Plugin {
  return {
    name: "openqr-bundled-licences",
    apply: "build",
    generateBundle(_, bundle) {
      const dirs = new Set<string>();
      for (const out of Object.values(bundle)) {
        if (out.type !== "chunk") continue;
        for (const id of out.moduleIds) {
          const m = id.replace(/\0/g, "").match(/^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/);
          if (m) dirs.add(m[1]);
        }
      }
      // Tailwind ships no JS into the bundle, but its preflight CSS does.
      dirs.add(resolve(repo, "node_modules/tailwindcss"));

      const sections = [...dirs]
        .map((dir) => {
          const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
          const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\..*)?$/i.test(f));
          const text = file ? readFileSync(join(dir, file), "utf8").trim() : `License: ${pkg.license ?? "see package"}`;
          return { name: pkg.name as string, body: `${pkg.name}@${pkg.version} (${pkg.license ?? "unknown"})\n\n${text}` };
        })
        .filter((s, i, all) => all.findIndex((o) => o.name === s.name) === i)
        .sort((a, b) => a.name.localeCompare(b.name));

      const poppins = readFileSync(resolve(repo, "app/fonts/OFL.txt"), "utf8").trim();
      const rule = `\n\n${"=".repeat(78)}\n\n`;
      this.emitFile({
        type: "asset",
        fileName: "THIRD_PARTY_LICENSES.txt",
        source:
          "Third-party software bundled in this OpenQR static build.\n" +
          rule +
          [...sections.map((s) => s.body), `Poppins font (app/fonts, SIL OFL 1.1)\n\n${poppins}`].join(rule) +
          "\n",
      });
    },
  };
}

export default defineConfig({
  root: resolve(repo, "static"),
  base: "./",
  publicDir: resolve(repo, "public"),
  resolve: { alias: [{ find: /^@\//, replacement: `${repo}${sep}` }] },
  plugins: [react(), bundledLicences()],
  build: {
    outDir: resolve(repo, "dist/static"),
    emptyOutDir: true,
    sourcemap: false,
    reportCompressedSize: false,
  },
});
