// Print one Docker-compatible SemVer, or nothing for a main push without a bump.
// Compare the checked-out main manifest to the push event's exact previous tip.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const numeric = "(?:0|[1-9][0-9]*)";
const identifier = `(?:${numeric}|[0-9]*[a-zA-Z-][a-zA-Z0-9-]*)`;
const semver = new RegExp(
  `^${numeric}\\.${numeric}\\.${numeric}(?:-${identifier}(?:\\.${identifier})*)?$`,
);

function previousVersion(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Expected a full commit SHA for BEFORE_SHA.");
  try {
    git("rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
  } catch {
    // A force-push can leave the old tip outside even a full checkout.
    // Let a failed fetch stop the plan; an unknown base is not a version bump.
    git("fetch", "--no-tags", "--depth=1", "origin", sha);
  }
  if (!git("ls-tree", "--name-only", sha, "--", "package.json")) return undefined;
  return JSON.parse(git("show", `${sha}:package.json`)).version;
}

function releaseVersion() {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  if (
    typeof version !== "string" ||
    version.trim() !== version ||
    version.length > 128 ||
    !semver.test(version)
  )
    throw new Error(
      "Expected package.json version MAJOR.MINOR.PATCH with optional prerelease (no +build metadata).",
    );

  const { GITHUB_REF: ref, BEFORE_SHA: before } = process.env;
  if (ref === "refs/heads/main") {
    if (before && before !== "0".repeat(40) && previousVersion(before) === version) return "";
  } else if (ref === `refs/tags/v${version}`) {
    git("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main");
  } else {
    throw new Error(`Only main or a tag matching package.json (v${version}) may release.`);
  }
  return version;
}

console.log(releaseVersion());
