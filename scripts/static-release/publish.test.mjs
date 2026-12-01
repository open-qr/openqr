// pnpm test:release: every publication decision against an in-memory GitHub.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ASSET, MARKER, ReleaseConflict, publishStatic } from "./publish.mjs";

const ZIP = Buffer.from("tested zip bytes");
const SHA = createHash("sha256").update(ZIP).digest("hex");
const OTHER = Buffer.from("different bytes");
const OTHER_SHA = createHash("sha256").update(OTHER).digest("hex");

function fakeGitHub(releases = [], { failList = false, omitDigests = false } = {}) {
  const calls = [];
  let nextId = 100;
  const blobs = new Map();
  const asset = (bytes, state = "uploaded") => {
    const a = { id: nextId++, name: ASSET, state, digest: omitDigests ? null : `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
    blobs.set(a.id, bytes);
    return a;
  };
  const api = {
    async listReleases() {
      calls.push("list");
      if (failList) throw new Error("HTTP 403: Resource not accessible by integration");
      return structuredClone(releases);
    },
    async createDraft(tag, prerelease) {
      calls.push(`create ${tag} prerelease=${prerelease}`);
      const r = { id: nextId++, tag_name: tag, draft: true, prerelease, immutable: false, body: `${MARKER}\n\n## What's Changed`, assets: [] };
      releases.push(r);
      return structuredClone(r);
    },
    async uploadAsset(release, bytes) {
      calls.push(`upload ${release.tag_name}`);
      const a = asset(bytes);
      releases.find((r) => r.id === release.id).assets.push(a);
      return a;
    },
    async downloadAsset(a) {
      calls.push(`download ${a.id}`);
      return blobs.get(a.id);
    },
    async deleteAsset(a) {
      calls.push(`delete ${a.id}`);
      for (const r of releases) r.assets = r.assets.filter((x) => x.id !== a.id);
    },
    async publish(release, opts) {
      calls.push(`publish ${release.tag_name} prerelease=${opts.prerelease} latest=${opts.makeLatest}`);
      Object.assign(releases.find((r) => r.id === release.id), { draft: false });
    },
  };
  return { api, calls, releases, asset };
}

const run = (gh, tag = "v1.2.0", zip = ZIP, expected = SHA) => publishStatic({ tag, zip, expected, api: gh.api, log: () => {} });
const rel = (o) => ({ id: 1, tag_name: "v1.2.0", draft: false, prerelease: false, immutable: false, body: "notes", assets: [], ...o });

test("missing release: verified draft, upload, then publish with legacy Latest", async () => {
  const gh = fakeGitHub();
  await run(gh);
  assert.deepEqual(gh.calls, ["list", "create v1.2.0 prerelease=false", "upload v1.2.0", "publish v1.2.0 prerelease=false latest=legacy"]);
  assert.equal(gh.releases[0].assets[0].name, ASSET);
});

test("prerelease tag: marked prerelease and kept out of Latest", async () => {
  const gh = fakeGitHub();
  await run(gh, "v1.3.0-rc.1");
  assert.deepEqual(gh.calls, ["list", "create v1.3.0-rc.1 prerelease=true", "upload v1.3.0-rc.1", "publish v1.3.0-rc.1 prerelease=true latest=false"]);
});

test("interrupted run, workflow draft without asset: upload and finish publishing", async () => {
  const gh = fakeGitHub([rel({ draft: true, body: `${MARKER}\nnotes` })]);
  await run(gh);
  assert.deepEqual(gh.calls, ["list", "upload v1.2.0", "publish v1.2.0 prerelease=false latest=legacy"]);
});

test("interrupted run, workflow draft with matching asset: no re-upload, finish publishing", async () => {
  const gh = fakeGitHub();
  gh.releases.push(rel({ draft: true, body: MARKER, assets: [gh.asset(ZIP)] }));
  await run(gh);
  assert.deepEqual(gh.calls, ["list", "publish v1.2.0 prerelease=false latest=legacy"]);
});

test("incomplete upload on a workflow draft is removed and replaced", async () => {
  const gh = fakeGitHub();
  const half = gh.asset(Buffer.from("half"), "open");
  gh.releases.push(rel({ draft: true, body: MARKER, assets: [half] }));
  await run(gh);
  assert.deepEqual(gh.calls, ["list", `delete ${half.id}`, "upload v1.2.0", "publish v1.2.0 prerelease=false latest=legacy"]);
});

test("maintainer-created draft: asset attached, publication left to the maintainer", async () => {
  const gh = fakeGitHub([rel({ draft: true, body: "hand-written notes" })]);
  await run(gh);
  assert.deepEqual(gh.calls, ["list", "upload v1.2.0"]);
  assert.equal(gh.releases[0].draft, true);
  assert.equal(gh.releases[0].body, "hand-written notes");
});

test("published release with matching asset: success without upload", async () => {
  const gh = fakeGitHub();
  gh.releases.push(rel({ assets: [gh.asset(ZIP)] }));
  await run(gh);
  assert.deepEqual(gh.calls, ["list"]);
});

test("matching asset without a server digest: downloaded and hashed", async () => {
  const gh = fakeGitHub([], { omitDigests: true });
  const a = gh.asset(ZIP);
  gh.releases.push(rel({ assets: [a] }));
  await run(gh);
  assert.deepEqual(gh.calls, ["list", `download ${a.id}`]);
});

test("conflicting asset: fails visibly, nothing overwritten", async () => {
  const gh = fakeGitHub();
  gh.releases.push(rel({ assets: [gh.asset(OTHER)] }));
  await assert.rejects(run(gh), (e) => e instanceof ReleaseConflict && e.message.includes(OTHER_SHA) && /new patch tag/.test(e.message));
  assert.deepEqual(gh.calls, ["list"]);
});

test("published release without asset keeps notes and other assets", async () => {
  const other = { id: 9, name: "something-else.tar.gz", state: "uploaded", digest: "sha256:00" };
  const gh = fakeGitHub([rel({ body: "keep me", assets: [other] })]);
  await run(gh);
  assert.deepEqual(gh.calls, ["list", "upload v1.2.0"]);
  assert.equal(gh.releases[0].body, "keep me");
  assert.deepEqual(gh.releases[0].assets.map((a) => a.name), ["something-else.tar.gz", ASSET]);
});

test("immutable published release missing the asset: conflict, ship a patch tag", async () => {
  const gh = fakeGitHub([rel({ immutable: true })]);
  await assert.rejects(run(gh), (e) => e instanceof ReleaseConflict && /immutable/.test(e.message));
  assert.deepEqual(gh.calls, ["list"]);
});

test("API failure while resolving the release is not treated as missing", async () => {
  const gh = fakeGitHub([], { failList: true });
  await assert.rejects(run(gh), /403/);
  assert.deepEqual(gh.calls, ["list"]);
});

test("bytes differing from the tested digest never reach GitHub", async () => {
  const gh = fakeGitHub();
  await assert.rejects(run(gh, "v1.2.0", OTHER, SHA), ReleaseConflict);
  assert.deepEqual(gh.calls, []);
});

test("workflow: PRs have no publish path; publish is tag-guarded, write-scoped, serialised", () => {
  const wf = readFileSync(new URL("../../.github/workflows/static-release.yml", import.meta.url), "utf8");
  const [top, jobs] = wf.split(/^jobs:\n/m);
  assert.match(top, /^permissions:\n  contents: read$/m, "workflow default is read-only");
  const [build, publish] = jobs.split(/^  publish:\n/m);
  assert.ok(publish, "publish job exists");
  assert.doesNotMatch(build, /contents: write/, "build job cannot write");
  assert.doesNotMatch(build, /publish\.mjs/, "build job never publishes");
  assert.match(publish, /if: github\.event_name == 'push' && github\.ref_type == 'tag' && startsWith\(github\.ref_name, 'v'\)/);
  assert.match(publish, /permissions:\n      contents: write/);
  assert.match(publish, /cancel-in-progress: false/);
  assert.match(publish, /needs: build/);
  assert.doesNotMatch(publish, /pnpm (build|package)/, "publish ships the tested artifact, never a rebuild");
});
