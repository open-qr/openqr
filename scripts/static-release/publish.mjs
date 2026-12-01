// Attaches the tested openqr-static.zip to the GitHub Release for a pushed tag.
// Run only by the `publish` job of .github/workflows/static-release.yml.
//
//   node scripts/static-release/publish.mjs --tag v1.2.3 --zip dist/openqr-static.zip --sha256 <hex>
//
// Decisions live in `publishStatic` behind a small API seam so every branch is
// exercised by publish.test.mjs without GitHub. Never moves a tag, never
// replaces a finished asset, never edits release notes.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";

export const ASSET = "openqr-static.zip";
/** Marks a draft this workflow created, so a retry may finish publishing it. */
export const MARKER = "<!-- openqr-static-release: draft created by the static-release workflow -->";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
export const isPrerelease = (tag) => tag.includes("-");

export class ReleaseConflict extends Error {}

/**
 * @param {object} o
 * @param {string} o.tag
 * @param {Buffer} o.zip       the exact bytes the build job tested
 * @param {string} o.expected  digest recorded by the build job
 * @param {ReturnType<typeof ghApi>} o.api
 * @param {(msg: string) => void} [o.log]
 */
export async function publishStatic({ tag, zip, expected, api, log = console.log }) {
  const digest = sha256(zip);
  if (digest !== expected) {
    throw new ReleaseConflict(`artifact digest ${digest} != tested digest ${expected}; refusing to publish`);
  }

  // A full listing (drafts included). Any error here propagates: an API or
  // permission failure must never be read as "no release yet".
  let release = (await api.listReleases()).find((r) => r.tag_name === tag);
  if (!release) {
    log(`no release for ${tag}: creating a draft (verified tag, generated notes)`);
    release = await api.createDraft(tag, isPrerelease(tag));
  }
  const ownedDraft = release.draft && (release.body ?? "").includes(MARKER);

  let asset = release.assets.find((a) => a.name === ASSET);
  if (asset && asset.state !== "uploaded") {
    if (!release.draft) throw new ReleaseConflict(`${ASSET} on published ${tag} is in state "${asset.state}"; fix by hand`);
    log(`removing incomplete ${ASSET} (state "${asset.state}") from draft ${tag}`);
    await api.deleteAsset(asset);
    asset = undefined;
  }

  if (asset) {
    const remote = asset.digest?.startsWith("sha256:") ? asset.digest.slice(7) : sha256(await api.downloadAsset(asset));
    if (remote !== digest) {
      throw new ReleaseConflict(
        `${tag} already carries a different ${ASSET} (sha256 ${remote}, this run ${digest}). ` +
          "Not overwriting: ship a new patch tag."
      );
    }
    log(`${ASSET} already attached to ${tag} with matching sha256 ${digest}; not uploading again`);
  } else {
    if (!release.draft && release.immutable) {
      throw new ReleaseConflict(
        `${tag} is an immutable published release without ${ASSET}; assets cannot be added. Ship a new patch tag.`
      );
    }
    log(`uploading ${ASSET} (${zip.length} bytes, sha256 ${digest}) to ${tag}`);
    const uploaded = await api.uploadAsset(release, zip);
    if (uploaded.digest?.startsWith("sha256:") && uploaded.digest.slice(7) !== digest) {
      throw new ReleaseConflict(`GitHub reports ${uploaded.digest} for the uploaded asset, expected sha256:${digest}`);
    }
  }

  if (release.draft) {
    if (ownedDraft) {
      const prerelease = isPrerelease(tag);
      // "legacy" lets GitHub pick Latest by semver + date, so finishing an older
      // tag's retry never steals Latest from a newer release.
      log(`publishing ${tag} (${prerelease ? "prerelease, not Latest" : "Latest chosen by semver"})`);
      await api.publish(release, { prerelease, makeLatest: prerelease ? "false" : "legacy" });
    } else {
      log(`${tag} is a maintainer-created draft: asset attached, publication left to the maintainer`);
    }
  }
  return { digest, releaseId: release.id };
}

/** The real seam: GitHub REST via the gh CLI and the workflow's GITHUB_TOKEN. */
export function ghApi(repo, zipPath) {
  const gh = (args, opts = {}) => execFileSync("gh", args, { maxBuffer: 1 << 28, ...opts });
  const json = (args) => JSON.parse(gh(args).toString());
  const list = () => json(["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`]).flat();
  return {
    listReleases: async () => list(),
    async createDraft(tag, prerelease) {
      // Same guarantee as `gh release create --verify-tag`: the tag must already
      // exist (this 404s, and throws, if it does not). Never creates a tag.
      gh(["api", `repos/${repo}/git/ref/tags/${tag}`]);
      // Create via REST and use the response: re-listing straight after creation
      // can miss the new draft (read-after-write lag, first live run v1.1.0).
      return json(["api", "--method", "POST", `repos/${repo}/releases`,
        "-f", `tag_name=${tag}`, "-F", "draft=true", "-F", `prerelease=${prerelease}`,
        "-F", "generate_release_notes=true", "-f", `body=${MARKER}`]);
    },
    async uploadAsset(release) {
      const url = `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${ASSET}`;
      return json(["api", "--method", "POST", url, "-H", "Content-Type: application/zip", "--input", zipPath]);
    },
    downloadAsset: async (asset) =>
      gh(["api", "-H", "Accept: application/octet-stream", `repos/${repo}/releases/assets/${asset.id}`]),
    deleteAsset: async (asset) => void gh(["api", "--method", "DELETE", `repos/${repo}/releases/assets/${asset.id}`]),
    publish: async (release, { prerelease, makeLatest }) =>
      void gh(["api", "--method", "PATCH", `repos/${repo}/releases/${release.id}`,
        "-F", "draft=false", "-F", `prerelease=${prerelease}`, "-f", `make_latest=${makeLatest}`]),
  };
}

if (process.argv[1] && basename(process.argv[1]) === "publish.mjs") {
  const { values } = parseArgs({ options: { tag: { type: "string" }, zip: { type: "string" }, sha256: { type: "string" } } });
  const repo = process.env.GITHUB_REPOSITORY;
  if (!values.tag || !values.zip || !values.sha256 || !repo) {
    console.error("usage: GITHUB_REPOSITORY=o/r publish.mjs --tag vX --zip file --sha256 hex");
    process.exit(2);
  }
  publishStatic({ tag: values.tag, zip: readFileSync(values.zip), expected: values.sha256, api: ghApi(repo, values.zip) })
    .then(({ digest }) => console.log(`done: ${values.tag} carries ${ASSET} sha256 ${digest}`))
    .catch((e) => {
      console.error(`::error::${e.message}`);
      process.exit(1);
    });
}
