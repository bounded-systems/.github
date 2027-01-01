// Structural checks on the workflow files themselves.
//
// ── Why this exists ──────────────────────────────────────────────────────────
// org-defaults.yml shipped a `gh pr create --body "..."` whose prose — blank
// lines, a `---` rule, a leading `_` — sat at COLUMN 0 inside a `run: |` block
// scalar. A non-empty line at column 0 ends the scalar, and `---` there starts
// a new YAML document, so the file stopped being a workflow at all.
//
// What makes that worth a gate rather than a fix is how it FAILED. GitHub does
// not report an unparseable workflow as a failing check on the PR; it records a
// run named by the file's raw path, and the jobs inside it — here `schema`, the
// job that runs every test in this repo — simply never happen. The pull request
// showed seven checks, all green, with the test suite never executed. A break
// that removes your gates does not look like a break.
//
// ── What this can and cannot see ─────────────────────────────────────────────
// It runs from the `schema` job, i.e. from inside org-defaults.yml. So it fully
// covers the other eleven workflows, and covers org-defaults.yml itself only
// before a push — locally, or on a PR where org-defaults.yml still parses. If
// org-defaults.yml is ALREADY broken on a branch, this cannot run to say so.
//
// The half that WOULD catch that is `schema` being a required status check: one
// that never reports blocks the merge. IT IS NOT ONE TODAY. Measured 2026-07-31,
// the same day this was written: `.github` is absent from the `ci-green` ruleset
// (which names `front-desk-scheduler` only), and this repo's default branch
// carries `pull_request`, `required_signatures`, `required_linear_history` and
// `non_fast_forward` — none of which look at CI at all. So the gap is open.
//
// Stating it as closed, which an earlier draft of this comment did, would be the
// exact mistake the file exists to catch: a mechanism asserted from how it ought
// to be wired rather than from how it is. `.github` does meet the documented
// prerequisite for joining `ci-green` — one always-run job with a stable name,
// which `schema` is — and that is a change to org/rulesets/ci-green.json in
// `.github-private`, not to this repo.
//
// A real YAML parser would be a better check and would need a dependency. This
// asserts the one structural property that broke, which is cheap and exact.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = ".github/workflows";
const files = readdirSync(DIR).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

// ── inbound licence policy (#241) ────────────────────────────────────────────
// The dependency-review job is the org's only inbound licence gate, and its
// policy is one `with:` key. Deleting that key leaves a job that still runs,
// still reports, and still goes green — a gate that stops gating without
// looking broken, which is the exact shape the rest of this file exists for.
// Asserted structurally, from the file, for the same reason as everything else
// here: from how it IS wired, not from how it ought to be.
test("repo-standard: dependency-review carries an inbound licence policy", () => {
  const src = readFileSync(join(DIR, "repo-standard.yml"), "utf8");
  assert.match(src, /deny-licenses:/, "dependency-review has no licence policy");

  // The families that would actually poison an MIT package. Spot-checked rather
  // than exhaustively pinned: this guards deletion of the policy, not edits to
  // it — narrowing the list is a reviewed diff, dropping it is an accident.
  for (const id of ["AGPL-3.0-only", "GPL-3.0-only", "SSPL-1.0", "BUSL-1.1",
                    "PolyForm-Noncommercial-1.0.0"]) {
    assert.ok(src.includes(id), `deny-licenses no longer names ${id}`);
  }

  // allow-licenses and deny-licenses are mutually exclusive in the action;
  // setting both makes it error at runtime rather than fail a review.
  assert.doesNotMatch(src, /allow-licenses:/,
    "allow-licenses and deny-licenses cannot both be set");
});

test("there are workflows to check", () => {
  // Guards the guard: a bad path here would make every test below vacuously
  // pass, which is the failure mode this whole file exists to complain about.
  assert.ok(files.length > 0, `no workflow files found in ${DIR}`);
});

for (const file of files) {
  test(`${file}: nothing but a top-level key starts at column 0`, () => {
    const offenders = readFileSync(join(DIR, file), "utf8")
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => line.length > 0 && !/^\s/.test(line))
      // A top-level mapping key (`name:`, `on:`, `jobs:`) or a comment. Anything
      // else at column 0 is block-scalar content that escaped its indentation.
      .filter(({ line }) => !/^[A-Za-z_][\w-]*:/.test(line) && !line.startsWith("#"));

    assert.deepEqual(
      offenders.map(({ n, line }) => `${n}: ${line.slice(0, 60)}`),
      [],
      `${file} has content at column 0 — a run: | block scalar has leaked. ` +
        `Prose belongs in a file passed with --body-file, not inline.`,
    );
  });
}

// One name for one broker (infra#41). CF_BROKER_URL replaced
// FRONT_DESK_BROKER_URL org-wide, and front-desk-scheduler's `broker-vars` job
// asserts the retirement on every run — but it asserts it from THAT repo, and
// its comment claims "no workflow reads it any more" while two workflows here
// still did. The rename simply never reached this repo, so front-desk-add sat
// gated on a variable that no longer resolves and printed "broker not
// configured — skipping" on every run it ever made. Dormant, green, and silent.
//
// broker-vars cannot see this repo; this test is that assertion's other half.
for (const file of files) {
  test(`${file}: reads CF_BROKER_URL, not the retired FRONT_DESK_BROKER_URL`, () => {
    const offenders = readFileSync(join(DIR, file), "utf8")
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      // A comment may name the old variable to explain the retirement; an
      // expression that READS it is the bug — it silently never resolves.
      .filter(({ line }) => !line.trim().startsWith("#"))
      .filter(({ line }) => line.includes("FRONT_DESK_BROKER_URL"));

    assert.deepEqual(
      offenders.map(({ n, line }) => `${n}: ${line.trim().slice(0, 70)}`),
      [],
      `${file} reads FRONT_DESK_BROKER_URL, which infra#41 retired in favour of ` +
        `CF_BROKER_URL. An unset variable fails open, so this does not go red — ` +
        `the step just skips forever. Use vars.CF_BROKER_URL.`,
    );
  });
}

// ── No workflow writes history with git; commits go through the API ─────────
//
// This repo's default branch requires verified signatures, and a commit made by
// `git commit` inside a runner carries none. The lane still goes entirely green
// — the branch pushes, the PR opens — and the PR is simply unmergeable forever.
// Every check passing while the outcome is impossible is the required-baseline
// failure shape (infra#135), and it has now happened twice here: org-defaults'
// `pin` hit it live (#128/#129), and registry-graph carried the identical defect
// unexercised the whole time, because it early-exits on "in sync" and had never
// once had real work to do. Two instances of one mistake is where a comment stops
// being enough.
//
// The fix both lanes use is `createCommitOnBranch`: commits made through the API
// are signed by GitHub as the token's identity, so the rule is satisfied with no
// signing key in the runner. This test is the ratchet — a third lane cannot
// reintroduce the shape by copying an older one.
//
// `git push` is covered by the same assertion for the same reason: pushing is how
// a runner-made commit reaches the branch. Comments may name either (both fixed
// lanes explain themselves at length); only an executable occurrence is the bug.
for (const file of files) {
  test(`${file}: creates commits through the API, not git`, () => {
    const offenders = readFileSync(join(DIR, file), "utf8")
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => !line.trim().startsWith("#"))
      .filter(({ line }) => /\bgit\s+(commit|push)\b/.test(line));

    assert.deepEqual(
      offenders.map(({ n, line }) => `${n}: ${line.trim().slice(0, 70)}`),
      [],
      `${file} runs git commit/push in the runner. Runner-made commits are ` +
        `unsigned and this repo requires verified signatures, so the lane goes ` +
        `green and produces a PR that can never merge (#129). Force the ref with ` +
        `the refs API, then carry the file changes in one createCommitOnBranch ` +
        `mutation — see the pin job in org-defaults.yml.`,
    );
  });
}

// ── Every local broker-gh-token caller declares the scopes it needs ──────────
//
// The action exports `permissions` so callers can assert their scope before
// doing work, and for months exactly one caller did — asserting `pull_requests`
// and then dying on the unasserted `contents` at `git push`, exit 128, before
// any of its own failure annotations could run (#87). #93 moved the assertion
// into the action behind a `require:` input; this is the half that keeps a
// fourth caller from silently opting out of it.
//
// Scoped to `uses: ./` — the LOCAL action. front-desk-add.yml pins a published
// SHA of an older version where the input does not exist, and is deliberately
// `continue-on-error` (the central sweep is its backstop), so requiring a
// declaration there would be both impossible and pointless.
for (const file of files) {
  const source = readFileSync(join(DIR, file), "utf8");
  if (!source.includes("uses: ./.github/actions/broker-gh-token")) continue;

  test(`${file}: every local broker-gh-token step declares require:`, () => {
    // Each `uses:` line through to the end of its `with:` block. Indentation
    // ends the step, which is enough structure without a YAML dependency —
    // the same trade this file's header records.
    const lines = source.split("\n");
    const missing = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes("uses: ./.github/actions/broker-gh-token")) continue;
      const indent = lines[i].search(/\S/);
      let declared = false;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === "") continue;
        // Strictly less, not `<=`: a step's sibling keys (`with:`, `env:`) sit at
        // the SAME indent as `uses:`, so `<=` stopped at `with:` and never saw
        // the input inside it — reporting both correctly-declared callers as
        // missing. The next step's `- ` marker dedents further, which is what
        // actually ends the block.
        if (line.search(/\S/) < indent) break;
        if (/^\s*require:/.test(line)) { declared = true; break; }
      }
      if (!declared) missing.push(i + 1);
    }

    assert.deepEqual(
      missing,
      [],
      `${file} mints a broker token without declaring require: at line(s) ` +
        `${missing.join(", ")}. State every scope the job will use — a partial ` +
        `preflight is worse than none, because it turns "check your scopes" into ` +
        `"scopes were checked". If the job genuinely only reads, say so in a ` +
        `comment on the step rather than leaving the input off.`,
    );
  });
}

// ── _labels defaults to reporting, and never to deleting ────────────────────
//
// Two inputs on `_labels.yml` are safety properties rather than preferences,
// and both fail SILENTLY if they flip:
//
//   apply: true  — every caller that meant to run a drift CHECK starts writing
//                  instead. The run still goes green, so nothing says so.
//   prune: true  — an undeclared live label is deleted, which strips it from
//                  every issue that carried it. There is no undo, and the
//                  Front Desk projection reads `claimed` by exact name.
//
// A default is one word in a file nobody re-reads, which is exactly the shape
// this file exists to ratchet. Asserted structurally, from the file.
test("_labels: apply and prune default false, strict defaults true", () => {
  const src = readFileSync(join(DIR, "_labels.yml"), "utf8");

  // strict is the third of the same kind: it decides whether a drift REPORT is
  // an alarm or a preview. Flipped to false org-wide, every drift check goes
  // quietly green and the lane still looks like it is watching.
  for (const [input, want] of [["apply", "false"], ["prune", "false"], ["strict", "true"]]) {
    // The input's own block: from `      apply:` to the next key at that
    // indent. Same indentation-bounded read as the broker-gh-token check
    // above, for the same reason — no YAML dependency.
    const lines = src.split("\n");
    const start = lines.findIndex((l) => new RegExp(`^\\s{6}${input}:\\s*$`).test(l));
    assert.notEqual(start, -1, `_labels.yml declares no '${input}' input`);

    const indent = lines[start].search(/\S/);
    let dflt = null;
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].trim() === "") continue;
      if (lines[i].search(/\S/) <= indent) break;
      const m = /^\s*default:\s*(\S+)/.exec(lines[i]);
      if (m) { dflt = m[1]; break; }
    }

    assert.equal(
      dflt,
      want,
      `_labels.yml input '${input}' defaults to ${dflt}, must be ${want}. ` +
        `apply:true silently turns every drift CHECK into a write; prune:true ` +
        `silently deletes undeclared labels off every issue carrying them; ` +
        `strict:false silently downgrades every drift alarm to a preview. All ` +
        `three regressions stay green, which is why this is a test not a comment.`,
    );
  }
});

// ── _auto-merge holds contents:write only through the broker, and never fetches the PR ──
//
// The arming lane (.github#386) is called from every gated repo on every PR. Three
// properties make that safe, and each is one line that fails silently if it moves:
//   - it is `pull_request`-shaped and never `pull_request_target` — the PR's code gets no
//     write token and no run in the base repo's context;
//   - it checks nothing out — nothing from the PR is fetched or executed;
//   - its only write identity is the broker door `pr-arm`, asserted for both scopes it
//     uses, so a caller that forgets `id-token: write` fails at the mint naming the gap.
// Asserted structurally, from the file.
test("_auto-merge: broker-minted identity, no checkout, never pull_request_target", () => {
  // Comments are stripped first: the header NAMES pull_request_target to say never.
  const src = readFileSync(join(DIR, "_auto-merge.yml"), "utf8")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(src, /pull_request_target/, "_auto-merge must never run in the base repo's context on a fork PR");
  assert.doesNotMatch(src, /actions\/checkout/, "_auto-merge must not fetch the PR (or anything)");
  assert.match(src, /uses: bounded-systems\/\.github\/\.github\/actions\/broker-gh-token@[0-9a-f]{40}/, "the broker action is SHA-pinned");
  assert.match(src, /app: pr-arm/, "the door is pr-arm");
  assert.match(src, /require: contents, pull_requests/, "both scopes the job uses are asserted at mint");
  assert.match(src, /id-token: write/, "the job declares the OIDC grant it needs from its caller");
  // The only token that arms is the minted one — GITHUB_TOKEN reads the rules and nothing more.
  const armStep = src.slice(src.indexOf("name: Arm auto-merge"));
  assert.match(armStep, /GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/, "the arm step uses the minted token");
  assert.doesNotMatch(armStep, /github\.token/, "the arm step never falls back to GITHUB_TOKEN");
});

// ── _auto-merge arms only PRs into the default branch ──
//
// The gate reads the DEFAULT branch's rules. A PR into any other branch (a stacked PR,
// based on another PR's unprotected branch) was armed on rules that do not apply to it,
// and merged into that branch within a minute (.github#439). Both the event-time `if`
// and the live re-read in the arm step must compare the base with the default branch.
test("_auto-merge: only a PR whose base is the default branch is armed", () => {
  const src = readFileSync(join(DIR, "_auto-merge.yml"), "utf8")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const jobIf = src.slice(src.indexOf("arm:"), src.indexOf("runs-on:"));
  assert.match(jobIf, /github\.event\.pull_request\.base\.ref == github\.event\.repository\.default_branch/,
    "the job's if skips a PR whose base is not the default branch");
  const armStep = src.slice(src.indexOf("name: Arm auto-merge"));
  assert.match(armStep, /baseRefName/, "the arm step re-reads the live base");
  assert.match(armStep, /if \[ "\$base_ref" != "\$DEFAULT_BRANCH" \]; then[\s\S]*?exit 0/,
    "a live base other than the default branch exits before any merge call");
  assert.ok(armStep.indexOf('"$base_ref" != "$DEFAULT_BRANCH"') < armStep.indexOf("gh pr merge"),
    "the base check comes before the first merge call");
});

// ── _auto-merge's gate: "gated" means a CI context is required — the claim alone is not one ──
//
// `required-baseline` requires `pr-claim / pr-claim` on every default branch in the org.
// A gate that COUNTED required_status_checks rules was therefore never zero, and the lane
// armed wherever its caller was rolled: a claimed PR merged on the claim with its CI red
// (#397) — the fail-open .github-private#913 exists to close. The gate now reads the
// contexts themselves and drops the claim, the rule `classifyRepo` applies in
// scripts/repo-standard-conformance.mjs (#392). Two lines fail silently if they move:
// the exclusion, and the fail-closed exit on an unreadable read. Asserted from the file.
test("_auto-merge: gated means a CI context is required — the claim is excluded, an unreadable read fails closed", () => {
  const src = readFileSync(join(DIR, "_auto-merge.yml"), "utf8")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const start = src.indexOf("name: Is this repo gated?");
  const end = src.indexOf("name: Mint the arming identity");
  assert.ok(start !== -1 && end > start, "the gate step precedes the mint step");
  const gateStep = src.slice(start, end);
  assert.match(gateStep, /required_status_checks\[\]\.context/, "the gate reads the required CONTEXTS — the same path classifyRepo reads");
  assert.doesNotMatch(gateStep, /\| length/, "a count of rules is what armed on the claim alone (#397); it must not come back");
  assert.match(gateStep, /grep -vxF 'pr-claim \/ pr-claim'/, "pr-claim / pr-claim is dropped before deciding: the claim is not a gate (#392's rule)");
  assert.match(gateStep, /gated=false/, "an empty remainder records gated=false, so the mint and the arm are skipped");
  // Fail closed: a read that is not 200 exits 1 before any decision is recorded.
  assert.match(gateStep, /refusing to decide whether to arm"\n\s*exit 1/, "an unreadable ruleset read exits 1 — it never reads as 'no rules'");
  assert.ok(gateStep.indexOf("exit 1") < gateStep.indexOf("gated=false"), "the fail-closed exit comes before any gated= decision");
  // Both privileged steps still hang off that one output.
  const conditioned = src.match(/if: steps\.gate\.outputs\.gated == 'true'/g) ?? [];
  assert.equal(conditioned.length, 2, "the mint and the arm are each conditioned on the gate's output");
});

// ── signed-commit opens PRs ready, not draft (#398) ──────────────────────────
//
// Under the arming lane a draft is the one state the factory never merges:
// `_auto-merge.yml` skips it, `pr-sweep.yml` skips it, and nothing else marks
// it ready. So a bot that publishes a commit and opens a DRAFT has opened a PR
// nothing will pick up — 128 of them, measured 2026-09-10 (`.github-private`#913).
// The input stays, so a caller can still ask for a draft explicitly; only the
// default is ratcheted. Same indentation-bounded read as `_labels` above.
test("signed-commit: pr-draft defaults to false — PRs open ready", () => {
  const src = readFileSync(".github/actions/signed-commit/action.yml", "utf8");
  const lines = src.split("\n");
  const start = lines.findIndex((l) => /^\s{2}pr-draft:\s*$/.test(l));
  assert.notEqual(start, -1, "signed-commit declares no 'pr-draft' input — a caller can no longer ask for a draft");

  const indent = lines[start].search(/\S/);
  let dflt = null;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    if (lines[i].search(/\S/) <= indent) break;
    const m = /^\s*default:\s*(\S+)/.exec(lines[i]);
    if (m) { dflt = m[1]; break; }
  }
  assert.equal(
    dflt,
    '"false"',
    `signed-commit input 'pr-draft' defaults to ${dflt}, must be "false". A draft ` +
      `default re-opens the state the arming lane ignores, and every such PR ` +
      `sits green and unmerged — which is why this is a test, not a comment.`,
  );

  // The gate on `--draft` must stay an explicit string compare: under `set -e`
  // a truthiness test on the value "false" would abort the step.
  assert.match(src, /if \[ "\$PR_DRAFT" = "true" \]; then pr_args\+=\(--draft\); fi/);
});

// The convention text that sessions read every start says the same thing.
test("CLAUDE.md no longer tells a session to open PRs as draft", () => {
  const src = readFileSync("CLAUDE.md", "utf8");
  assert.doesNotMatch(src, /Open PRs as draft/i, "CLAUDE.md §3 must say PRs open ready (#398)");
  assert.match(src, /Open PRs \*\*ready\*\*/, "CLAUDE.md §3 states the ready convention");
});

// CLAUDE.md's pre-push line is followed literally by a session, so a test file it
// omits is a file that never runs locally. `scripts/` was omitted outright, and it
// is also the one directory node cannot run: it needs `Bun.YAML`, so widening the
// existing globs to `node --test scripts/*.test.mjs` fails most of the suite on the
// runner alone and reads as a broken repo (#418). CI was always correct
// (org-defaults.yml runs the bun line); only the instructions were wrong, which is
// why this asserts on the text rather than on a lane.
test("CLAUDE.md's pre-push commands cover scripts/, and name bun as its runner", () => {
  const src = readFileSync("CLAUDE.md", "utf8");
  // Newlines are permitted between the words: the sentence wraps in the source.
  assert.match(
    src,
    /bun test\s+scripts\/\*\.test\.mjs/,
    "CLAUDE.md must tell a session to run scripts/ — neither node glob reaches it (#418)",
  );
  assert.doesNotMatch(
    src,
    /node --test\s+scripts\//,
    "scripts/ under `node --test` fails 22 of 34 on the runner alone; CLAUDE.md must not send a session there",
  );
});

// ── The reference caller triggers on merge_group ─────────────────────────────
//
// A merge queue re-runs a branch's required contexts on `merge_group` and on
// nothing else. A caller of repo-standard that declares only `pull_request`
// never reports there, so the queue waits on `standard / test` until its check
// timeout and every queued PR fails without a red line anywhere
// (.github-private#913 step 5). repo-standard-selftest.yml is the caller every
// repo's standard.yml copies, and the conformance lane measures each copy for
// the same key (`merge-group-absent`), so the reference must carry it first.
//
// The second half is the two elevated jobs: under `merge_group` they must stay
// as dormant as under `pull_request`, or a queue run instantiates contents:
// write and runs Scorecard against a queue commit. Both asserted from the file,
// with comments stripped first — the header names the key to explain it.
test("repo-standard-selftest: triggers on merge_group, and the elevated jobs stay gated under it", () => {
  const src = readFileSync(join(DIR, "repo-standard-selftest.yml"), "utf8")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  // The `on:` block: from the key to the next top-level key.
  const on = /^on:\n([\s\S]*?)^[A-Za-z_][\w-]*:/m.exec(src);
  assert.ok(on, "repo-standard-selftest.yml has no on: block");
  assert.match(on[1], /^ {2}pull_request:/m, "the reference caller must still trigger on pull_request");
  assert.match(on[1], /^ {2}merge_group:/m,
    "repo-standard-selftest.yml no longer triggers on merge_group. A merge queue " +
    "re-runs required contexts on that event only; a caller without it hangs the " +
    "queue on standard / test until the check timeout.");

  const gates = [...src.matchAll(/^\s*if: \$\{\{ (.*) \}\}\s*$/gm)].map((m) => m[1]);
  assert.ok(gates.length >= 2, "expected the scorecard and release jobs to be event-gated");
  for (const g of gates) {
    if (!g.includes("github.event_name != 'pull_request'")) continue;
    assert.ok(g.includes("github.event_name != 'merge_group'"),
      `a job gated \`${g}\` runs under merge_group — a queue run would instantiate ` +
      `its elevated grant. Gate it on both events.`);
  }
});

// ── branch-sweep keeps the BASE branch of an open PR, not only its head ──────
//
// Deleting a base branch closes every open PR into it, so the open-PR exclusion
// lists bases as well as heads. Asserted from the file, comments stripped first.
test("branch-sweep: the open-PR exclusion keeps base branches as well as heads", () => {
  const src = readFileSync(join(DIR, "branch-sweep.yml"), "utf8")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const line = src.split("\n").find((l) => l.includes("pulls?state=open"));
  assert.ok(line, "branch-sweep.yml no longer reads the open PR list");
  assert.match(line, /\.head\.ref/, "the exclusion keeps open PR head branches");
  assert.match(line, /\.base\.ref/,
    "the exclusion must also keep open PR base branches: deleting a base closes its PRs");
});

// Each change site-deploy makes at Cloudflare sits between two receipts. The first must come
// before it, or a lost runner leaves nothing; the second must run however the change ended.
test("site-deploy: every wrangler change has a receipt before it and after it", () => {
  const src = readFileSync(join(DIR, "site-deploy.yml"), "utf8")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const jobs = src.slice(src.indexOf("\njobs:")).split(/\n(?=  [a-z]+:\n)/).slice(1);
  let changes = 0;
  for (const job of jobs) {
    const steps = job.split(/\n(?=      - )/).slice(1);
    steps.forEach((step, i) => {
      if (!/wrangler versions (upload|deploy)/.test(step)) return;
      changes++;
      const id = step.match(/^\s+id: (\S+)$/m)?.[1];
      assert.ok(id, "the change step has an id for its receipt to read");
      const before = steps[i - 1];
      assert.match(before, /actions\/receipt@[0-9a-f]{40}/, `${id}: the step right before it is a receipt`);
      assert.match(before, /phase: begin/);
      assert.doesNotMatch(before, /continue-on-error/, `${id}: no change without a receipt`);
      const name = before.match(/^\s+id: (\S+)$/m)[1];
      const after = steps.slice(i + 1).find((s) => /phase: end/.test(s));
      assert.ok(after, `${id}: a receipt after it`);
      assert.match(after, /actions\/receipt@[0-9a-f]{40}/);
      assert.match(after, /^\s+if: always\(\)$/m);
      assert.match(after, new RegExp(`^\\s+id: ${name}$`, "m"), `${id}: both receipts name the same change`);
      assert.ok(after.includes(`outcome: \${{ steps.${id}.outcome }}`), `${id}: the receipt reads its outcome`);
    });
  }
  assert.equal(changes, 2, "the preview upload and the promote");
});
