import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

function guard(name) {
  const source = readFileSync(new URL(`./.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const script = source.match(/# BEGIN claim generation guard[\s\S]*?# END claim generation guard/)[0];
  assert.match(source, /generation="\$\(claim_generation\)"/);
  assert.match(source, /mine="\$\(gh api .*comments/);
  return script.replace(/^ {10}/gm, "");
}
const script = guard("claim-ticket");
test("claim doors use the same generation rules", () => {
  assert.equal(script, guard("_claim"));
});

const event = (id, event) => ({ id, event, label: { name: "claimed" } });
const history = [event(1, "labeled"), event(2, "unlabeled")];
const current = [...history, event(3, "labeled")];
const claim = (id, epoch, second = 0) => ({
  id, user: { login: "github-actions[bot]" },
  created_at: `2027-01-01T00:00:0${second}Z`,
  body: `🎫 **Claimed** by same\n\n<!-- claim-generation:${epoch} -->`,
});

function owns(mine, comments, after = current) {
  const result = spawnSync("bash", ["-c", [
    "set -euo pipefail", script,
    'api=repos/org/repo/issues/1 LABEL=claimed',
    'gh() { case "$*" in */events*) echo "$events" ;; */comments*) echo "$comments" ;; *) exit 2 ;; esac; }',
    'events="$before"',
    "claim_start",
    'events="$during"',
    'generation="$(claim_generation)"',
    'tag="<!-- claim-generation:$generation -->"',
    'events="$after"',
    'if claim_owner; then echo won; else echo lost; fi',
  ].join("\n")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, mine: String(mine),
      before: JSON.stringify([history]), during: JSON.stringify([current]),
      after: JSON.stringify([after]), comments: JSON.stringify(comments) },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout.trim() === "won";
}

test("same-second reclaim ignores old generation and orders numeric comment IDs", () => {
  const records = [[claim(7, 1), claim(10, 3)], [claim(9, 3)]];
  assert.ok(owns(9, records));
  assert.ok(!owns(10, records));
});

test("delayed old writer cannot take a new generation or survive a silent release", () => {
  const records = [[claim(11, 1, 2), claim(12, 3, 3)]];
  assert.ok(owns(12, records));
  assert.ok(!owns(11, records));
  assert.ok(!owns(12, records, [...current, event(4, "unlabeled")]));
  assert.ok(!owns(12, records, [...current, event(4, "unlabeled"), event(5, "labeled")]));
});

test("ignore release and spoofed records and fail closed on missing evidence", () => {
  const release = { ...claim(1, 3), body: "Released\n<!-- claim-generation:3 -->" };
  const spoof = { ...claim(2, 3), user: { login: "guest" } };
  assert.ok(owns(3, [[release, spoof, claim(3, 3)]]));
  assert.ok(!owns(3, [[]]));
});

test("record steps parse as complete shell scripts", () => {
  for (const name of ["claim-ticket", "_claim"]) {
    const file = new URL(`./.github/workflows/${name}.yml`, import.meta.url);
    const steps = readFileSync(file, "utf8").split(/^        run: \|\n/m);
    const record = steps.find((step) => step.includes("# BEGIN claim generation guard"));
    const input = record.split(/^(?=\S| {1,9}\S)/m)[0].replace(/^ {10}/gm, "");
    const syntax = spawnSync("bash", ["-n"], { input, encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
});
