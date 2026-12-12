import test from "node:test";
import assert from "node:assert/strict";

import { parseReleaseToken } from "./release-authorization.mjs";
import { validateReleaseRequest } from "./release-digest.mjs";
import { buildReleaseRequest, encodeReleaseToken, runReleaseCeremony } from "./release-ceremony.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const DOOR = { repo: "prx", pr: "1121", headSha: SHA, approver: "bdelanghe", keeperUrl: "https://keeper.bounded.tools/" };
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function scripted(steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
    const next = steps.shift();
    if (!next) throw new Error("called more times than scripted");
    return next;
  };
  return { fetchImpl, calls };
}
const clock = () => {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
};

test("the request is valid and has an integer pr", () => {
  const r = buildReleaseRequest(DOOR);
  assert.deepEqual(validateReleaseRequest(r), []);
  assert.equal(r.pr, 1121);
});

test("a bad head_sha is refused before any keeper call", async () => {
  const { fetchImpl, calls } = scripted([]);
  await assert.rejects(runReleaseCeremony({ ...DOOR, headSha: "main" }, { fetchImpl }), /invalid/);
  assert.equal(calls.length, 0);
});

test("the token round-trips into what the door parses", () => {
  assert.deepEqual(parseReleaseToken(encodeReleaseToken({ authorizationId: "auth_1" })), { authorizationId: "auth_1" });
});

test("a completed ceremony returns the door's token", async () => {
  const { fetchImpl, calls } = scripted([
    jsonRes({ ceremonyId: "c1", ttlSeconds: 120 }),
    jsonRes({}, 202),
    jsonRes({ authorizationId: "auth_1" }),
  ]);
  const c = clock();
  const { token, request } = await runReleaseCeremony(DOOR, { fetchImpl, ...c });
  assert.equal(calls[0].url, "https://keeper.bounded.tools/authorize/start");
  assert.equal(calls[0].body.requestType, "bounded.release-request.v1");
  assert.deepEqual(calls[0].body.request, request);
  assert.deepEqual(parseReleaseToken(token), { authorizationId: "auth_1" });
});

test("a refused open and a gone ceremony are distinct failures", async () => {
  await assert.rejects(
    runReleaseCeremony(DOOR, { fetchImpl: scripted([jsonRes({ error: "nope" }, 400)]).fetchImpl }),
    /keeper refused to open a ceremony: nope/,
  );
  await assert.rejects(
    runReleaseCeremony(DOOR, { fetchImpl: scripted([jsonRes({ ceremonyId: "c" }), jsonRes({ error: "expired" }, 410)]).fetchImpl, ...clock() }),
    /ended without an authorization: expired/,
  );
});

test("polling stops at the keeper's window", async () => {
  const steps = [jsonRes({ ceremonyId: "c", ttlSeconds: 10 })];
  for (let i = 0; i < 20; i++) steps.push(jsonRes({}, 202));
  await assert.rejects(runReleaseCeremony(DOOR, { fetchImpl: scripted(steps).fetchImpl, ...clock() }), /no passkey approval/);
});
