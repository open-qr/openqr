import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(__dirname, "../..");
export const ZIP = resolve(process.env.OPENQR_STATIC_ZIP ?? join(repo, "dist/openqr-static.zip"));
export const SENTINEL = "OPENQR-NESTED-FIXTURE-ROOT-SENTINEL";

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });
}

async function waitFor(url: string, proc: ChildProcess) {
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error(`server for ${url} exited (${proc.exitCode})`);
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function serveDir(dir: string): Promise<{ origin: string; proc: ChildProcess }> {
  const port = await freePort();
  const proc = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1", "--directory", dir], { stdio: "ignore" });
  const origin = `http://127.0.0.1:${port}`;
  await waitFor(`${origin}/`, proc);
  return { origin, proc };
}

export default async function globalSetup() {
  if (!existsSync(ZIP)) throw new Error(`${ZIP} not found: run pnpm build:static && pnpm package:static`);
  const work = mkdtempSync(join(tmpdir(), "openqr-static-"));
  const procs: ChildProcess[] = [];

  // Fixture A: the ZIP extracted at the web root.
  const rootDir = join(work, "root");
  mkdirSync(rootDir);
  execFileSync("unzip", ["-q", ZIP, "-d", rootDir]);

  // Fixture B: a different origin whose `/` is an unrelated page, with OpenQR
  // only under /tools/qr/. A root-absolute asset URL hits the sentinel (or a
  // 404) here instead of silently loading from fixture A.
  const nestedDir = join(work, "nested");
  mkdirSync(join(nestedDir, "tools/qr"), { recursive: true });
  writeFileSync(join(nestedDir, "index.html"), `<!doctype html><title>sentinel</title><h1>${SENTINEL}</h1>`);
  execFileSync("unzip", ["-q", ZIP, "-d", join(nestedDir, "tools/qr")]);

  const a = await serveDir(rootDir);
  const b = await serveDir(nestedDir);
  procs.push(a.proc, b.proc);
  const mounts = [
    { name: "zip-root", url: `${a.origin}/`, full: true },
    { name: "zip-nested", url: `${b.origin}/tools/qr/`, full: true },
  ];

  // Optional: the ordinary Next standalone build, laid out as the Dockerfile
  // does, smoke-tested through the same spec at `/`.
  if (process.env.OPENQR_TEST_NEXT === "1") {
    const sa = join(repo, ".next/standalone");
    if (!existsSync(join(sa, "server.js"))) throw new Error("no .next/standalone: run pnpm build");
    const app = join(work, "next");
    cpSync(sa, app, { recursive: true, verbatimSymlinks: true });
    cpSync(join(repo, "public"), join(app, "public"), { recursive: true });
    cpSync(join(repo, ".next/static"), join(app, ".next/static"), { recursive: true });
    const port = await freePort();
    const proc = spawn(process.execPath, ["server.js"], {
      cwd: app,
      env: { ...process.env, PORT: String(port), HOSTNAME: "127.0.0.1", NODE_ENV: "production" },
      stdio: "ignore",
    });
    procs.push(proc);
    await waitFor(`http://127.0.0.1:${port}/`, proc);
    mounts.push({ name: "next-standalone", url: `http://127.0.0.1:${port}/`, full: false });
  }

  process.env.OPENQR_MOUNTS = JSON.stringify(mounts);
  return async () => {
    for (const p of procs) p.kill();
    rmSync(work, { recursive: true, force: true });
  };
}
