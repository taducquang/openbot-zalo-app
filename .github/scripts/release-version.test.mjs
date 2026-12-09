import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("release planning uses the pushed version, not any package.json edit or arbitrary tag", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zalo-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const manifest = (version) =>
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  const script = fileURLToPath(new URL("./release-version.mjs", import.meta.url));
  const plan = (ref, before = "") =>
    spawnSync(process.execPath, [script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REF: ref, BEFORE_SHA: before },
    });
  const main = "refs/heads/main";
  git("init", "-qb", "main");
  git("config", "user.name", "Release Test");
  git("config", "user.email", "test@example.invalid");
  manifest("0.1.0");
  git("add", "package.json");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  const unchanged = plan(main, base);
  assert.equal(unchanged.status, 0);
  assert.equal(unchanged.stdout.trim(), "");
  assert.equal(plan("refs/tags/v0.1.0").stdout.trim(), "0.1.0");
  assert.notEqual(plan("refs/tags/v1.0.0").status, 0);
  manifest("0.2.0-rc.1");
  assert.equal(plan(main, base).stdout.trim(), "0.2.0-rc.1");
  git("-c", "commit.gpgsign=false", "commit", "-qam", "not on origin/main");
  assert.notEqual(plan("refs/tags/v0.2.0-rc.1").status, 0);
  for (const invalid of ["1.02.3", "1.2.3-01", "1.2.3+build", "1.2.3\nother=value", null]) {
    manifest(invalid);
    assert.notEqual(plan(main, base).status, 0);
  }
});
