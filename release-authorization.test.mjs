/**
 * @module
 * The suite for the release lane's verification leg (`release-authorization.mjs`).
 * The keeper is injected as `fetchImpl`; nothing here touches a network. Each
 * refusal is its own named test so a red run names the property that broke.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { releaseDigest } from "./release-digest.mjs";
import {
  RELEASE_TOKEN_FIELDS,
  parseReleaseToken,
  releaseRequestFrom,
  verifyReleaseAuthorization,
} from "./release-authorization.mjs";

const KEEPER = "https://keeper.bounded.tools";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const INPUT = { repo: "prx", pr: "1121", headSha: SHA, approver: "bdelanghe", keeperUrl: KEEPER };
const REQUEST = releaseRequestFrom({ ...INPUT, pr: 1121 });

const b64url = (s) => Buffer.from(s, "utf8").toString("base64url");
const TOKEN = b64url(JSON.stringify({ authorizationId: "auth_01HZZ" }));
const hexToB64url = (hex) => Buffer.from(hex, "hex").toString("base64url");

function keeperReturning(redeemed, { status = 200 } = {}) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => (status >= 200 && status < 300 ? { redeemed } : redeemed),
  });
}

async function goodRedemption(over = {}) {
  return {
    person: "person:bdelanghe",
    credentialId: "cred_abc",
    digest: hexToB64url(await releaseDigest(REQUEST)),
    requestType: REQUEST.v,
    request: REQUEST,
    uvPerformed: true,
    backupEligible: true,
    backupState: true,
    signCountRegressed: false,
    ...over,
  };
}

const verify = (over = {}, fetchImpl) =>
  verifyReleaseAuthorization({ token: TOKEN, ...INPUT, ...over }, { fetchImpl });

test("the token carries exactly authorizationId", () => {
  assert.deepEqual(RELEASE_TOKEN_FIELDS, ["authorizationId"]);
  assert.deepEqual(parseReleaseToken(TOKEN), { authorizationId: "auth_01HZZ" });
  assert.deepEqual(parseReleaseToken('{"authorizationId":"auth_01HZZ"}'), { authorizationId: "auth_01HZZ" });
});

test("a token with an unknown field is refused, not trimmed", () => {
  assert.throws(
    () => parseReleaseToken(JSON.stringify({ authorizationId: "a", head_sha: SHA })),
    /unknown field: head_sha/,
  );
});

test("an empty or malformed token is refused", () => {
  assert.throws(() => parseReleaseToken(""), /empty/);
  assert.throws(() => parseReleaseToken("not a token!"), /not JSON and not base64url/);
  assert.throws(() => parseReleaseToken(JSON.stringify({ authorizationId: "../x" })), /authorizationId/);
});

test("the request is built from the door's inputs only", () => {
  assert.deepEqual(REQUEST, {
    v: "bounded.release-request.v1",
    repo: "prx",
    pr: 1121,
    head_sha: SHA,
    approver: "bdelanghe",
  });
});

test("a good redemption is accepted at human-authorized", async () => {
  const v = await verify({}, keeperReturning(await goodRedemption()));
  assert.equal(v.ok, true, v.reasons.join("; "));
  assert.equal(v.digest, await releaseDigest(REQUEST));
});

test("the keeper is asked for exactly this request", async () => {
  let seen;
  const f = async (url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return keeperReturning(await goodRedemption())();
  };
  await verify({}, f);
  assert.equal(seen.url, `${KEEPER}/redeem`);
  assert.equal(seen.body.authorizationId, "auth_01HZZ");
  assert.equal(seen.body.requestType, "bounded.release-request.v1");
  assert.deepEqual(seen.body.request, REQUEST);
});

test("an approval for a different head_sha is refused", async () => {
  const other = { ...REQUEST, head_sha: "f".repeat(40) };
  const v = await verify({}, keeperReturning(await goodRedemption({ digest: hexToB64url(await releaseDigest(other)) })));
  assert.equal(v.ok, false);
});

test("an approval without user verification is refused", async () => {
  const v = await verify({}, keeperReturning(await goodRedemption({ uvPerformed: false })));
  assert.equal(v.ok, false);
});

test("an unreachable keeper fails closed", async () => {
  const v = await verify({}, async () => {
    throw new Error("connect ECONNREFUSED");
  });
  assert.equal(v.ok, false);
  assert.match(v.reasons.join(";"), /could not be reached/);
});

test("a keeper refusal fails closed", async () => {
  const v = await verify({}, keeperReturning({ error: "already redeemed" }, { status: 409 }));
  assert.equal(v.ok, false);
  assert.match(v.reasons.join(";"), /refused the redemption/);
});

test("an invalid request is refused before the keeper is asked", async () => {
  let called = false;
  const v = await verify({ headSha: "nope" }, async () => {
    called = true;
    return keeperReturning(await goodRedemption())();
  });
  assert.equal(v.ok, false);
  assert.equal(called, false);
});

test("an unset keeper URL is refused", async () => {
  const v = await verify({ keeperUrl: "" }, keeperReturning(await goodRedemption()));
  assert.equal(v.ok, false);
  assert.match(v.reasons.join(";"), /KEEPER_URL/);
});
