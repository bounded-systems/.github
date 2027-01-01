import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { receipt, safe, status, WITHHELD } from "./receipt.mjs";

const SHA = "a".repeat(40);
const TREE = "c".repeat(40);
const DIGEST = "b".repeat(64);
const now = new Date("2027-01-01T12:00:00Z");
const base = {
  phase: "end", id: "promote", action: "worker.deploy", target: "https://example.com",
  subject: `ghcr.io/o/site@sha256:${DIGEST}`, authorization: "", outcome: "success", verified: "success",
  timeoutMinutes: "", ids: "", repository: "o/r", commit: SHA, tree: TREE,
  workflow: "o/r/.github/workflows/deploy.yml@refs/heads/main", job: "promote", runId: "1", attempt: "2",
};

test("a receipt carries every field the format names", () => {
  const r = receipt({ ...base, authorization: "abc", ids: "version_id=1f0e-22\nempty=" }, now);
  assert.deepEqual(r.subject, [{ name: "ghcr.io/o/site", digest: { sha256: DIGEST } }]);
  assert.deepEqual(r.predicate, {
    phase: "end", action: "worker.deploy", target: "https://example.com",
    input: { repository: "o/r", commit: SHA, tree: TREE },
    authorization: { sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
    result: { status: "succeeded", verified: "yes", ids: { version_id: "1f0e-22" } },
    execution: { workflow: base.workflow, job: "promote", runId: "1", attempt: 2 },
    at: "2027-01-01T12:00:00.000Z",
  });
});

test("without a digest the subject is the commit, as in-toto needs one", () => {
  for (const subject of ["", "ghcr.io/o/site:latest", "ghcr.io/o/site@sha256:short"]) {
    assert.deepEqual(receipt({ ...base, subject }, now).subject,
      [{ name: "git+https://github.com/o/r", digest: { gitCommit: SHA } }]);
  }
});

test("status: only a reported success is a success", () => {
  const end = (outcome, more = {}) => status({ phase: "end", outcome, elapsedSeconds: 5, timeoutMinutes: "", ...more });
  assert.equal(end("success"), "succeeded");
  assert.equal(end("failure"), "failed");
  assert.equal(end("skipped"), "not-attempted");
  assert.equal(end("cancelled"), "unknown");
  assert.equal(end(""), "unknown");
  assert.equal(end("failure", { timeoutMinutes: "1", elapsedSeconds: 61 }), "unknown");
  assert.equal(end("failure", { timeoutMinutes: "1", elapsedSeconds: 59 }), "failed");
  assert.equal(end("failure", { timeoutMinutes: "1", elapsedSeconds: NaN }), "unknown");
  assert.equal(status({ phase: "begin", outcome: "success" }), "unknown");
});

test("values that could be a secret or a private detail are withheld", () => {
  // Built from parts so that no secret scanner reads this file as a leak.
  const bad = [
    "gh" + "s_0123", "github" + "_pat_0123", "ey" + "JhbGciOi", "s" + "k-0123", "AK" + "IA0123",
    "https://user:pw@example.com", "https://example.com/?token=1", "someone@example.com",
    "two words", "line\nbreak", "Ab3".repeat(14), "x".repeat(301), "",
  ];
  for (const value of bad) assert.equal(safe(value), WITHHELD, JSON.stringify(value));
});

test("ordinary ids pass", () => {
  const good = [
    "1f0e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", SHA, `sha256:${DIGEST}`, "@bounded-systems/mint@1.2.3",
    "https://1f0e2d3c-site.example.workers.dev", "ghcr.io/o/site:sha-1f0e2d3", "desk-deploy",
  ];
  for (const value of good) assert.equal(safe(value), value);
});

test("a secret passed by mistake is nowhere in the receipt", () => {
  const secret = "gh" + "s_" + "Zz9".repeat(12);
  const text = JSON.stringify(receipt({
    ...base, action: secret, target: secret, subject: `${secret}@sha256:${DIGEST}`,
    authorization: secret, ids: `token=${secret}\n${secret}=1\n${secret}`,
  }, now));
  assert.ok(!text.includes(secret));
  assert.ok(text.includes(WITHHELD));
});

test("a wrong phase or id stops the job before anything changes", () => {
  assert.throws(() => receipt({ ...base, phase: "middle" }, now), /phase/);
  for (const id of ["", "Upper", "a/b"]) assert.throws(() => receipt({ ...base, id }, now), /id must/);
});

// CI sets RECEIPTS_DIR to the receipts that the self-test's own jobs uploaded.
test("receipts left by real jobs", { skip: !process.env.RECEIPTS_DIR }, () => {
  const read = (id, phase) => JSON.parse(readFileSync(
    join(process.env.RECEIPTS_DIR, `receipt-selftest-${id}-${process.env.GITHUB_RUN_ATTEMPT}-${phase}.json`), "utf8")).predicate;
  for (const id of ["succeeds", "fails", "times-out", "dies"]) assert.equal(read(id, "begin").result.status, "unknown");
  assert.match(read("succeeds", "end").input.tree, /^[0-9a-f]{40}$/);
  assert.equal(read("succeeds", "end").result.status, "succeeded");
  assert.equal(read("succeeds", "end").result.verified, "yes");
  assert.equal(read("fails", "end").result.status, "failed");
  assert.equal(read("times-out", "end").result.status, "unknown");
  assert.throws(() => read("dies", "end"), /ENOENT/);
});
