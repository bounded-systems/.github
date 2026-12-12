import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("./scripts/release-lane.sh", import.meta.url).pathname;
const WF = (n) => readFileSync(new URL(`./.github/workflows/${n}`, import.meta.url), "utf8");

const SHA = "0123456789abcdef0123456789abcdef01234567";
const goodPr = () => ({
  state: "OPEN",
  headRefOid: SHA,
  headRefName: "changeset-release/main",
  isCrossRepository: false,
  body: "",
  author: { __typename: "Bot", login: "bs-door-forge" },
  files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "CHANGELOG.md" }, { path: "package.json" }] },
  commits: {
    pageInfo: { hasNextPage: false },
    nodes: [{ commit: { oid: SHA, message: "version", author: { user: { login: "bs-door-forge[bot]" } }, signature: { isValid: true, signer: { login: "web-flow" } } } }],
  },
});

function run(pr, { fail = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rl-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, fail ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\ncat <<'J'\n${JSON.stringify({ data: { repository: { pullRequest: pr } } })}\nJ\n`);
  chmodSync(gh, 0o755);
  const r = spawnSync("bash", [SCRIPT, "bounded-systems/prx", "7"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
  return { code: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null };
}

test("a pure release PR matches and is ok, with state and head reported", () => {
  const r = run(goodPr());
  assert.equal(r.code, 0);
  assert.deepEqual([r.out.matched, r.out.ok, r.out.state, r.out.headRefOid], [true, true, "OPEN", SHA]);
});

test("a label cannot make a PR a release PR: a human author on a lane branch is not ok", () => {
  const pr = goodPr();
  pr.author = { __typename: "User", login: "someone" };
  pr.labels = { nodes: [{ name: "release" }] };
  const r = run(pr);
  assert.equal(r.out.matched, true);
  assert.equal(r.out.ok, false);
});

test("an off-allowlist file makes it not ok", () => {
  const pr = goodPr();
  pr.files.nodes.push({ path: "src/index.ts" });
  assert.equal(run(pr).out.ok, false);
});

test("an ordinary branch does not match", () => {
  const pr = goodPr();
  pr.headRefName = "feature/x";
  assert.deepEqual([run(pr).out.matched, run(pr).out.ok], [false, false]);
});

test("a failed read exits non-zero with no verdict", () => {
  const r = run(goodPr(), { fail: true });
  assert.notEqual(r.code, 0);
  assert.equal(r.out, null);
});

test("the extracted predicate is the one _pr-claim.yml runs", () => {
  const src = readFileSync(new URL("./.github/workflows/_pr-claim.yml", import.meta.url), "utf8");
  assert.equal(src.split("# >>> release-lane.jq").length, 2);
  assert.equal(src.split("# <<< release-lane.jq").length, 2);
});

test("release-merge.yml: dispatch inputs, serializer, fail-closed order, pinned merge", () => {
  const y = WF("release-merge.yml");
  for (const i of ["repo:", "pr:", "head_sha:", "human_authorization:"]) assert.ok(y.includes(`      ${i}`), i);
  assert.match(y, /group: release-\$\{\{ inputs\.repo \}\}-\$\{\{ inputs\.pr \}\}\n\s+cancel-in-progress: false/);
  const at = (s) => y.indexOf(s);
  assert.ok(at("node release-authorization.mjs") > 0);
  assert.ok(at("node release-authorization.mjs") < at("app: release-merge"), "verify before mint");
  assert.ok(at("app: release-merge") < at("scripts/release-lane.sh"), "mint before the live read");
  assert.ok(at("scripts/release-lane.sh") < at('-f sha="$HEAD_SHA"'), "re-read before merge");
  assert.match(y, /merge_method=squash -f sha="\$HEAD_SHA"/);
  assert.match(y, /RELEASE_APPROVER: \$\{\{ github\.actor \}\}/);
  assert.match(y, /RELEASE_HEAD_SHA: \$\{\{ inputs\.head_sha \}\}/);
  assert.doesNotMatch(y, /gh api[^\n]*update-branch/);
  assert.match(y, /require: contents, pull_requests/);
  assert.doesNotMatch(y, /secrets\.GITHUB_TOKEN|github\.token/);
});

test("pr-sweep.yml re-evaluates the predicate before any merge or close", () => {
  const y = WF("pr-sweep.yml");
  const guard = y.indexOf("scripts/release-lane.sh");
  assert.ok(guard > 0);
  assert.ok(guard < y.indexOf('-X PUT "repos/$R/pulls/$n/merge"'));
  assert.ok(guard < y.indexOf("-f state=closed"));
  assert.match(y, /continue\n/);
});

test("pr-sweep.yml keeps any PR whose base is not the default branch, before any merge or close", () => {
  const y = WF("pr-sweep.yml");
  assert.match(y, /default="\$\(gh api "repos\/\$R" --jq \.default_branch/);
  const guard = y.indexOf('[ "$base" != "$default" ]');
  assert.ok(guard > 0, "the base is compared with the default branch");
  assert.match(y, /if \[ -z "\$default" \] \|\| \[ "\$base" != "\$default" \]; then[\s\S]*?continue\n/, "an unreadable default or another base is kept");
  assert.ok(guard < y.indexOf('-X PUT "repos/$R/pulls/$n/merge"'), "before the merge");
  assert.ok(guard < y.indexOf("-f state=closed"), "before the stale close");
});

test("_auto-merge.yml refuses lane branches before arming or merging, and still has no checkout", () => {
  const y = WF("_auto-merge.yml");
  const guard = y.indexOf("release-please--branches--*");
  assert.ok(guard > 0);
  assert.ok(guard < y.indexOf("gh pr merge"));
  assert.doesNotMatch(y, /actions\/checkout/);
});
