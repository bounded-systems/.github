/**
 * @module
 * The canonical form of a RELEASE REQUEST, and the digest a human authorization
 * is bound to. .github#434 release lane.
 *
 * A release PR (changesets, release-please) is exempt from the claim rule and
 * merges ONLY through `release-merge.yml`, which requires a human authorization
 * for exactly this request: this repo, this PR, this head commit, this approver.
 * Binding `head_sha` is what makes the approval mean "merge THIS release" rather
 * than "merge whatever the branch becomes" — a push after approval changes the
 * head and the authorization no longer matches.
 *
 * Same discipline as `claim-digest.mjs` and `enroll-digest.mjs`, for the same
 * reasons: fixed field ORDER, length-prefixed values, refusal of unknown fields,
 * and a committed conformance fixture (`release-digest.vectors.json`) that the
 * keeper (bounded-systems/infra) vendors and is tested against. This module
 * holds no credential, verifies no signature, and grants nothing.
 */

/** Version tag, and the FIRST field of the canonical form. */
export const RELEASE_REQUEST_V1 = "bounded.release-request.v1";

/** The canonical field order for v1. Order is part of the format. */
export const RELEASE_REQUEST_FIELDS_V1 = Object.freeze(["v", "repo", "pr", "head_sha", "approver"]);

// ── validation ───────────────────────────────────────────────────────────────

/** A repository NAME inside the org (no owner, no `/`) — the claim format's repo shape. */
const RE_REPO = /^[A-Za-z0-9._-]+$/;
/** A positive decimal integer, no leading zeros, as a canonical string. */
const RE_PR = /^[1-9][0-9]*$/;
/** A full git object id, lowercase: an abbreviation names more than one commit. */
const RE_SHA = /^[0-9a-f]{40}$/;
/** A GitHub login: alphanumerics and single hyphens, not at either end, max 39. */
const RE_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

const STRING_CHECKS = {
  repo: [RE_REPO, "must match [A-Za-z0-9._-]+"],
  head_sha: [RE_SHA, "must be 40 lowercase hex characters"],
  approver: [RE_LOGIN, "must be a GitHub login"],
};

/**
 * Validate a release request. Returns human-readable problems; empty means
 * valid — the same contract as the claim and enroll validators. `pr` is an
 * integer in the request object and a decimal string in the canonical bytes.
 */
export function validateReleaseRequest(req) {
  if (req === null || typeof req !== "object" || Array.isArray(req)) {
    return ["release request must be an object"];
  }
  const errs = [];

  if (req.v !== RELEASE_REQUEST_V1) {
    errs.push(`v: must be exactly "${RELEASE_REQUEST_V1}"`);
  }
  for (const [field, [re, why]] of Object.entries(STRING_CHECKS)) {
    const val = req[field];
    if (typeof val !== "string") {
      errs.push(`${field}: missing, or not a string`);
    } else if (!re.test(val)) {
      errs.push(`${field}: ${why}`);
    }
  }
  if (!Number.isSafeInteger(req.pr) || req.pr < 1) {
    errs.push("pr: must be a positive integer");
  }

  const unknown = Object.keys(req).filter((k) => !RELEASE_REQUEST_FIELDS_V1.includes(k));
  if (unknown.length > 0) {
    errs.push(`unknown field(s): ${unknown.sort().join(", ")} — a new field is a version bump`);
  }
  return errs;
}

// ── canonical form ───────────────────────────────────────────────────────────

const enc = new TextEncoder();

/**
 * The canonical byte string: each field in `RELEASE_REQUEST_FIELDS_V1` order as
 * `<utf8-byte-length>:<value>\n`. `pr` is written as its decimal digits.
 * REFUSES to encode an invalid request.
 */
export function canonicalReleaseRequest(req) {
  const errs = validateReleaseRequest(req);
  if (errs.length > 0) {
    throw new TypeError(`invalid release request: ${errs.join("; ")}`);
  }
  let out = "";
  for (const field of RELEASE_REQUEST_FIELDS_V1) {
    const value = String(req[field]);
    out += `${enc.encode(value).length}:${value}\n`;
  }
  return out;
}

/** SHA-256 of the canonical form, lowercase hex. */
export async function releaseDigest(req) {
  const bytes = enc.encode(canonicalReleaseRequest(req));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
