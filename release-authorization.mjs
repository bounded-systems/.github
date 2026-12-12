/**
 * @module
 * The verification leg of the release lane: redeem a passkey authorization at
 * the keeper for ONE exact release request, and fail closed on anything else.
 * Consumed by `.github/workflows/release-merge.yml`.
 *
 * The request is REBUILT here from the workflow's own inputs
 * (repo, pr, head_sha) plus the dispatcher (`github.actor`), never read from
 * the token. The token carries only `{authorizationId}`: the keeper's id is
 * single-use, and the head_sha inside the digest binds an approval to one
 * commit, so a stale or replayed token cannot merge a different head. There is
 * no nonce or issuedAt (`claim-authorization.mjs` requires both; a release
 * request has neither, so its token parser is not reused).
 *
 * The rung ladder, relying-party mapping and sanitising are the claim door's,
 * imported rather than copied, so the floor cannot drift between the two doors.
 */

import {
  MIN_ACCEPTED_RUNG,
  RUNG_AT_LEAST,
  belowFloorReason,
  recordFromRedemption,
  relyingPartyFor,
  sanitizeFromRp,
} from "./claim-authorization.mjs";
import { authorizationRung } from "./claim-digest.mjs";
import { RELEASE_REQUEST_V1, releaseDigest, validateReleaseRequest } from "./release-digest.mjs";

/** Fields the release token may carry. Anything else is a refusal. */
export const RELEASE_TOKEN_FIELDS = Object.freeze(["authorizationId"]);

const RE_AUTHORIZATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Parse `human_authorization`: base64url of `{"authorizationId":"..."}`, or the
 * bare JSON. Unknown fields are refused, not ignored.
 * @throws {TypeError}
 */
export function parseReleaseToken(raw) {
  if (typeof raw !== "string" || raw.trim() === "") throw new TypeError("release token: empty");
  const text = raw.trim();
  let json = text;
  if (!text.startsWith("{")) {
    if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new TypeError("release token: not JSON and not base64url");
    json = Buffer.from(text, "base64url").toString("utf8");
  }
  let obj;
  try {
    obj = JSON.parse(json);
  } catch {
    throw new TypeError("release token: not valid JSON once decoded");
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    throw new TypeError("release token: must decode to an object");
  }
  const errs = [];
  for (const k of Object.keys(obj)) {
    if (!RELEASE_TOKEN_FIELDS.includes(k)) errs.push(`unknown field: ${k}`);
  }
  if (typeof obj.authorizationId !== "string" || !RE_AUTHORIZATION_ID.test(obj.authorizationId)) {
    errs.push("authorizationId: missing, or not an id the keeper could have issued");
  }
  if (errs.length > 0) throw new TypeError(`release token: ${errs.join("; ")}`);
  return { authorizationId: obj.authorizationId };
}

/** The request the door acts on, built from its own inputs only. */
export function releaseRequestFrom({ repo, pr, headSha, approver }) {
  return { v: RELEASE_REQUEST_V1, repo, pr, head_sha: headSha, approver };
}

const refuse = (reasons, relyingParty) => ({ ok: false, rung: "unauthenticated", reasons, aal: "unknown", relyingParty });

/**
 * Redeem a token for one release request. Never throws. `ok` is true only when
 * the keeper verified a passkey assertion bound to this exact digest at
 * `human-authorized` or higher. An unreachable or refusing keeper is `ok: false`.
 */
export async function verifyReleaseAuthorization(
  { token, repo, pr, headSha, approver, keeperUrl },
  { fetchImpl = fetch } = {},
) {
  if (typeof keeperUrl !== "string" || keeperUrl.trim() === "") {
    return refuse(["KEEPER_URL is unset: nothing could verify the authorization"], null);
  }
  const relyingParty = relyingPartyFor(keeperUrl);
  let parsed;
  try {
    parsed = parseReleaseToken(token);
  } catch (err) {
    return refuse([err.message], relyingParty);
  }
  // `pr` arrives as a string from the environment; the canonical form wants an integer.
  const prNum = typeof pr === "string" && /^[0-9]+$/.test(pr) ? Number(pr) : pr;
  const request = releaseRequestFrom({ repo, pr: prNum, headSha, approver });
  const errs = validateReleaseRequest(request);
  if (errs.length > 0) {
    return refuse([`the request this door would act on is invalid: ${errs.join("; ")}`], relyingParty);
  }
  const digest = await releaseDigest(request);

  let res;
  let body;
  try {
    res = await fetchImpl(`${keeperUrl.replace(/\/$/, "")}/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorizationId: parsed.authorizationId, requestType: RELEASE_REQUEST_V1, request }),
    });
    body = await res.json();
  } catch (err) {
    return refuse([`the relying party could not be reached to verify the token: ${sanitizeFromRp(err.message)}`], relyingParty);
  }
  if (!res.ok || !body || typeof body.redeemed !== "object" || body.redeemed === null) {
    const why = body && typeof body.error === "string" ? sanitizeFromRp(body.error) : `HTTP ${res.status}`;
    return refuse([`the relying party refused the redemption: ${why}`], relyingParty);
  }
  const redeemed = body.redeemed;
  const record = recordFromRedemption(redeemed, { relyingParty });
  const { rung, reasons, aal } = authorizationRung(record, { digest, relyingParty });
  const accepted = RUNG_AT_LEAST(rung, MIN_ACCEPTED_RUNG);
  return {
    ok: accepted,
    rung,
    reasons: accepted ? reasons : [...reasons, belowFloorReason(rung)],
    aal,
    person: sanitizeFromRp(redeemed.person),
    credentialId: sanitizeFromRp(redeemed.credentialId),
    signCountRegressed: record.signCountRegressed,
    digest,
    relyingParty,
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function main() {
  const {
    HUMAN_AUTHORIZATION = "",
    RELEASE_REPO = "",
    RELEASE_PR = "",
    RELEASE_HEAD_SHA = "",
    RELEASE_APPROVER = "",
    KEEPER_URL = "",
    GITHUB_OUTPUT = "",
  } = process.env;
  const verdict = await verifyReleaseAuthorization({
    token: HUMAN_AUTHORIZATION,
    repo: RELEASE_REPO,
    pr: RELEASE_PR,
    headSha: RELEASE_HEAD_SHA,
    approver: RELEASE_APPROVER,
    keeperUrl: KEEPER_URL,
  });
  if (GITHUB_OUTPUT) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(GITHUB_OUTPUT, `rung=${verdict.rung}\ndigest=${verdict.digest ?? ""}\n`);
  }
  if (!verdict.ok) {
    console.error(`::error title=release-merge: authorization refused::${verdict.reasons.join("; ")}`);
    process.exit(1);
  }
  console.log(`release authorization verified: rung ${verdict.rung}, digest ${verdict.digest}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main();
}
