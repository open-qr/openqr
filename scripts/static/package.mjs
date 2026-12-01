// pnpm package:static: dist/static (fresh `build:static` output) + licence and
// install texts -> dist/openqr-static.zip, plus its SHA-256 beside it.
//
// The source link in README.txt is the only ref-dependent content. CI sets
// OPENQR_SOURCE_REF to the tag (or commit) being built; locally it is HEAD.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { createZip } from "./zip.mjs";

const repo = resolve(import.meta.dirname, "../..");
const built = join(repo, "dist/static");
const out = join(repo, "dist/openqr-static.zip");

// Everything Vite emits for this app. Anything else (maps, dotfiles, server
// output, stray node_modules) fails the package rather than shipping.
const ALLOWED = /^(index\.html|THIRD_PARTY_LICENSES\.txt|favicon\.(ico|svg)|apple-touch-icon\.png|openqr-[a-z-]+\.svg|assets\/[\w.-]+\.(js|css|ttf|woff2?|png|svg|webp))$/;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const ref = process.env.OPENQR_SOURCE_REF || execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString().trim();
const sourceUrl = `https://github.com/open-qr/openqr/tree/${ref}`;
const version = /^v\d/.test(ref) ? ref : `development build ${ref.slice(0, 12)}`;

const readme = `OpenQR static build (${version})
${"=".repeat(60)}

A free, open-source QR code generator that runs entirely in the browser.
No server code, build step, API key or rewrite rules needed.

Install
  1. Extract this archive into a dedicated directory on your web server,
     for example /var/www/html/tools/qr/.
  2. Open that directory's URL WITH the trailing slash, for example
     https://example.com/tools/qr/

Try it locally
  python3 -m http.server 8000     (run inside the extracted directory)
  then open http://localhost:8000/

Notes
  - Serve it over HTTP(S); opening index.html from the file system does not
    work. Use HTTPS for browser features that need a secure context
    (clipboard copy, "use my location").
  - Your web server supplies the response headers (CSP, caching etc).
  - Everything runs locally except the optional Location map and place
    search, which load OpenStreetMap/CARTO tiles and Nominatim results.

Upgrading
  Extract the new release into a fresh directory, switch your server (or a
  symlink) to it once complete, and keep the old directory for rollback.
  Nothing updates an existing installation automatically.

Source code for this exact build (AGPL-3.0):
  ${sourceUrl}
Releases: https://github.com/open-qr/openqr/releases

Licences: LICENSE (OpenQR, AGPL-3.0), NOTICE, THIRD_PARTY_LICENSES.txt
(bundled npm packages and the Poppins font, SIL OFL 1.1).
`;

const entries = walk(built).map((p) => {
  const name = relative(built, p).split(sep).join("/");
  if (!ALLOWED.test(name)) throw new Error(`package:static: unexpected file in build output: ${name}`);
  return { name, data: readFileSync(p) };
});
for (const required of ["index.html", "THIRD_PARTY_LICENSES.txt"]) {
  if (!entries.some((e) => e.name === required)) throw new Error(`package:static: missing ${required}; run pnpm build:static`);
}
entries.push(
  { name: "LICENSE", data: readFileSync(join(repo, "LICENSE")) },
  { name: "NOTICE", data: readFileSync(join(repo, "NOTICE")) },
  { name: "README.txt", data: Buffer.from(readme) }
);

const zip = createZip(entries);
const sha256 = createHash("sha256").update(zip).digest("hex");
writeFileSync(out, zip);
writeFileSync(`${out}.sha256`, `${sha256}  openqr-static.zip\n`);
console.log(`dist/openqr-static.zip  ${entries.length} files  ${zip.length} bytes  sha256 ${sha256}`);
