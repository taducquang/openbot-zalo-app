// Print one Docker-compatible SemVer, or nothing for a main push without a bump.
// All git reads refer to the event's checked-out commit, never the current tip of main.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const numeric = "(?:0|[1-9][0-9]*)";
const identifier = `(?:${numeric}|[0-9]*[a-zA-Z-][a-zA-Z0-9-]*)`;
const semver = new RegExp(
  `^${numeric}\\.${numeric}\\.${numeric}(?:-${identifier}(?:\\.${identifier})*)?$`,
);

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
    if (
      before &&
      !/^0+$/.test(before) &&
      git("ls-tree", "--name-only", before, "--", "package.json")
    ) {
      const previous = JSON.parse(git("show", `${before}:package.json`));
      if (previous.version === version) return "";
    }
  } else if (ref === `refs/tags/v${version}`) {
    git("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main");
  } else {
    throw new Error(`Only main or a tag matching package.json (v${version}) may release.`);
  }
  return version;
}

console.log(releaseVersion());
