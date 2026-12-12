// The release-request format (.github#434 release lane).
//
// Same protection as enroll-digest.test.mjs: the ENCODING, against silent drift.
// release-digest.vectors.json is a committed fixture, not regenerated here; the
// keeper (bounded-systems/infra) vendors it and conformance-tests against it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RELEASE_REQUEST_FIELDS_V1,
  RELEASE_REQUEST_V1,
  canonicalReleaseRequest,
  releaseDigest,
  validateReleaseRequest,
} from "./release-digest.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(ROOT, "release-digest.vectors.json"), "utf8"));

test("there are vectors to check", () => {
  assert.ok(vectors.valid.length >= 5, `expected vectors, got ${vectors.valid.length}`);
  assert.ok(vectors.invalid.length >= 10, `expected refusal vectors, got ${vectors.invalid.length}`);
  assert.equal(vectors.format, RELEASE_REQUEST_V1);
  assert.deepEqual(vectors.fieldOrder, [...RELEASE_REQUEST_FIELDS_V1]);
});

test("every valid vector reproduces its canonical form and digest", async () => {
  for (const v of vectors.valid) {
    assert.deepEqual(validateReleaseRequest(v.request), [], v.name);
    assert.equal(canonicalReleaseRequest(v.request), v.canonical, `canonical form drifted: ${v.name}`);
    assert.equal(await releaseDigest(v.request), v.digest, `digest drifted: ${v.name}`);
  }
});

test("every invalid vector is refused, and refused for a stated reason", () => {
  for (const v of vectors.invalid) {
    const errs = validateReleaseRequest(v.request);
    assert.ok(errs.length > 0, `should have been refused: ${v.name}`);
    assert.deepEqual(errs, v.errors, `refusal reason changed: ${v.name}`);
  }
});

test("canonicalReleaseRequest refuses rather than hashing unvalidated input", () => {
  assert.throws(() => canonicalReleaseRequest({ ...vectors.valid[0].request, pr: "1" }), /invalid release request/);
  assert.throws(() => canonicalReleaseRequest(null), /invalid release request/);
});

test("the digest is 64 lowercase hex and binds every field", async () => {
  const base = vectors.valid[0].request;
  const d0 = await releaseDigest(base);
  assert.match(d0, /^[0-9a-f]{64}$/);
  const variants = [
    { ...base, repo: "site" },
    { ...base, pr: base.pr + 1 },
    { ...base, head_sha: "f".repeat(40) },
    { ...base, approver: "someone-else" },
  ];
  for (const v of variants) assert.notEqual(await releaseDigest(v), d0, JSON.stringify(v));
});

test("adjacent fields cannot be slid into one another", async () => {
  // repo "a1" + pr 2 vs repo "a" + pr 12: same characters, different digest.
  const base = vectors.valid[0].request;
  const a = { ...base, repo: "a1", pr: 2 };
  const b = { ...base, repo: "a", pr: 12 };
  assert.notEqual(await releaseDigest(a), await releaseDigest(b));
});

test("an unknown field is refused by name", () => {
  const errs = validateReleaseRequest({ ...vectors.valid[0].request, nonce: "x" });
  assert.deepEqual(errs, ["unknown field(s): nonce — a new field is a version bump"]);
});
