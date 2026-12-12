/**
 * @module
 * Start a release ceremony at the keeper and wait for the passkey: the half that
 * produces the `human_authorization` token `release-merge.yml` consumes.
 *
 * The request is `bounded.release-request.v1` (release-digest.mjs): repo, pr,
 * head_sha and approver. The token is `{authorizationId}` only, because the
 * door rebuilds the request from its own inputs and the head_sha inside the
 * digest is what binds the approval to one commit.
 *
 * How a session starts it:
 *
 *   RELEASE_REPO=prx RELEASE_PR=1121 RELEASE_HEAD_SHA=<40 hex> RELEASE_APPROVER=<github login> \
 *   KEEPER_URL=https://keeper.bounded.tools node release-ceremony.mjs
 *
 * It prints the approval URL on stderr and the token alone on stdout. A human
 * approves with a passkey; then dispatch release-merge.yml with the same
 * repo, pr and head_sha plus the token, as the approver. If the PR gains a
 * commit, head_sha no longer matches: run a new ceremony.
 *
 * `RELEASE_APPROVER` must be the GitHub login that will dispatch the workflow:
 * the workflow builds the request with `github.actor`, so an approval for a
 * different login does not verify.
 *
 * The ceremony timing helpers are the claim ceremony's, imported not copied.
 */

import { CEREMONY_WINDOW_MS, EXPIRY_GRACE_MS, POLL_INTERVAL_MS, approvalPrompt, ceremonyWindowMs } from "./claim-ceremony.mjs";
import { RELEASE_REQUEST_V1, validateReleaseRequest } from "./release-digest.mjs";

export function buildReleaseRequest({ repo, pr, headSha, approver }) {
  const prNum = typeof pr === "string" && /^[0-9]+$/.test(pr) ? Number(pr) : pr;
  const request = { v: RELEASE_REQUEST_V1, repo, pr: prNum, head_sha: headSha, approver };
  const errs = validateReleaseRequest(request);
  if (errs.length > 0) throw new TypeError(`release request is invalid: ${errs.join("; ")}`);
  return request;
}

/** The token the door takes: base64url of `{"authorizationId":"..."}`. */
export function encodeReleaseToken({ authorizationId }) {
  return Buffer.from(JSON.stringify({ authorizationId }), "utf8").toString("base64url");
}

/**
 * Open the ceremony, wait for the human, return the token. Fails closed:
 * refused open, ended-without-approval (410) and timeout are distinct errors.
 */
export async function runReleaseCeremony(
  { repo, pr, headSha, approver, keeperUrl },
  { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), onOpen = () => {} } = {},
) {
  const base = keeperUrl.replace(/\/$/, "");
  const request = buildReleaseRequest({ repo, pr, headSha, approver });
  const startRes = await fetchImpl(`${base}/authorize/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestType: RELEASE_REQUEST_V1, request }),
  });
  const start = await startRes.json();
  if (!startRes.ok || !start?.ceremonyId) {
    throw new Error(`the keeper refused to open a ceremony: ${start?.error ?? `HTTP ${startRes.status}`}`);
  }
  const approveUrl = start.approveUrl ?? `${base}/a/${start.ceremonyId}`;
  const windowMs = ceremonyWindowMs(start, now());
  onOpen(approveUrl, start.display, windowMs);
  const deadline = now() + (windowMs == null ? CEREMONY_WINDOW_MS : windowMs + EXPIRY_GRACE_MS);
  for (;;) {
    const res = await fetchImpl(`${base}/result?id=${encodeURIComponent(start.ceremonyId)}`);
    if (res.status === 410) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`the ceremony ended without an authorization: ${body.error ?? "gone"}. Nobody approved this release.`);
    }
    if (res.ok) {
      const body = await res.json();
      if (body.authorizationId) return { token: encodeReleaseToken({ authorizationId: body.authorizationId }), request };
    }
    if (now() >= deadline) throw new Error("no passkey approval within the ceremony window: the release was not authorized.");
    await sleep(POLL_INTERVAL_MS);
  }
}

async function main() {
  const { RELEASE_REPO = "", RELEASE_PR = "", RELEASE_HEAD_SHA = "", RELEASE_APPROVER = "", KEEPER_URL = "" } = process.env;
  if (!KEEPER_URL) {
    console.error("KEEPER_URL is unset: there is no relying party to open a ceremony at.");
    process.exit(1);
  }
  try {
    const { token } = await runReleaseCeremony(
      { repo: RELEASE_REPO, pr: RELEASE_PR, headSha: RELEASE_HEAD_SHA, approver: RELEASE_APPROVER, keeperUrl: KEEPER_URL },
      {
        onOpen: (url, display, windowMs) => {
          console.error(`${approvalPrompt(windowMs)} ${url}`);
          console.error(`The keeper will show you: ${JSON.stringify(display)}`);
        },
      },
    );
    console.log(token);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main();
}
