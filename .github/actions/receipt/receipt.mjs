// Writes one receipt for one change made outside the repository.
// The format and the reasons for it are in README.md beside this file.
//
// A receipt is an in-toto Statement v1. Only the named inputs below are read:
// never the environment as a whole, never a log, never a response body.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PREDICATE_TYPE = "https://github.com/bounded-systems/.github/blob/main/.github/actions/receipt/README.md#v1";
export const WITHHELD = "[withheld]";

const ALLOWED = /^[\w.:/@+,=-]{1,300}$/; // no spaces, no `?`, `#` or `&`: a query string can carry a token
const REFUSED = [
  /(?<![A-Za-z0-9])(gh[opsur]_|github_pat_|glpat-|npm_|xox[a-z]-|sk-|AKIA|eyJ|cfut_|cfat_)/, // known token and JWT prefixes
  /:\/\/[^/]*@/, // credentials in a URL
  /[^\s@/]+@[a-z][a-z0-9-]*(\.[a-z0-9-]+)*\.[a-z]{2,}/i, // an email address
];

/** A long run of mixed upper case, lower case and digits is how an unprefixed token looks. */
const looksRandom = (s) =>
  (s.match(/[\w-]{32,}/g) ?? []).some((r) => /[a-z]/.test(r) && /[A-Z]/.test(r) && /\d/.test(r));

/** The value, or WITHHELD. A receipt must still be left, so a bad value never stops it. */
export function safe(value) {
  const ok = ALLOWED.test(value) && !REFUSED.some((r) => r.test(value)) && !looksRandom(value);
  return ok ? value : WITHHELD;
}

/** What became of the command, from the step's own outcome. */
export function status({ phase, outcome, elapsedSeconds, timeoutMinutes }) {
  if (phase === "begin") return "unknown";
  if (outcome === "success") return "succeeded";
  if (outcome === "skipped") return "not-attempted";
  if (outcome !== "failure") return "unknown"; // cancelled, or never reported
  // GitHub reports a step that hit its own timeout-minutes as a plain failure.
  // The change may still have been made, so that is unknown and not failed.
  const limit = Number(timeoutMinutes) * 60;
  return limit > 0 && !(elapsedSeconds < limit) ? "unknown" : "failed";
}

const verified = (outcome) => ({ success: "yes", failure: "no" })[outcome] ?? "not-run";

function subjectOf(ref, repository, commit) {
  const at = ref.lastIndexOf("@sha256:");
  const sha256 = at > 0 ? ref.slice(at + 8) : "";
  if (/^[0-9a-f]{64}$/.test(sha256)) return { name: safe(ref.slice(0, at)), digest: { sha256 } };
  return { name: `git+https://github.com/${repository}`, digest: { gitCommit: commit } };
}

function idsOf(lines) {
  const ids = {};
  for (const line of lines.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq);
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(key)) continue; // the key itself may be a pasted secret: do not echo it
    const value = line.slice(eq + 1);
    if (value) ids[key] = safe(value);
  }
  return ids;
}

export function receipt(input, now, begunAt) {
  const { phase, id } = input;
  if (phase !== "begin" && phase !== "end") throw new Error("phase must be begin or end");
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(id)) throw new Error("id must be lower case letters, digits and dashes");
  const elapsedSeconds = begunAt ? (now - begunAt) / 1000 : NaN;
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [subjectOf(input.subject, input.repository, input.commit)],
    predicateType: PREDICATE_TYPE,
    predicate: {
      phase,
      action: safe(input.action),
      target: safe(input.target),
      input: { repository: input.repository, commit: input.commit, tree: input.tree },
      authorization: input.authorization
        ? { sha256: createHash("sha256").update(input.authorization, "utf8").digest("hex") }
        : null,
      result: {
        status: status({ phase, outcome: input.outcome, elapsedSeconds, timeoutMinutes: input.timeoutMinutes }),
        verified: phase === "begin" ? "not-run" : verified(input.verified),
        ids: idsOf(input.ids),
      },
      execution: { workflow: input.workflow, job: input.job, runId: input.runId, attempt: Number(input.attempt) },
      at: now.toISOString(),
    },
  };
}

/** The files of that commit, as git names them. Null when the job has no checkout of it. */
function treeOf(commit) {
  try {
    const tree = execFileSync("git", ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[0-9a-f]{40,64}$/.test(tree) ? tree : null;
  } catch {
    return null;
  }
}

function main(env) {
  const input = {
    phase: env.RECEIPT_PHASE, id: env.RECEIPT_ID, action: env.RECEIPT_ACTION, target: env.RECEIPT_TARGET,
    subject: env.RECEIPT_SUBJECT ?? "", authorization: env.RECEIPT_AUTHORIZATION ?? "",
    outcome: env.RECEIPT_OUTCOME ?? "", verified: env.RECEIPT_VERIFIED ?? "",
    timeoutMinutes: env.RECEIPT_TIMEOUT_MINUTES ?? "", ids: env.RECEIPT_IDS ?? "",
    repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, tree: treeOf(env.GITHUB_SHA), workflow: env.GITHUB_WORKFLOW_REF,
    job: env.GITHUB_JOB, runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
  };
  const dir = join(env.RUNNER_TEMP, "receipts");
  mkdirSync(dir, { recursive: true });
  const file = (phase) => join(dir, `receipt-${input.id}-${input.attempt}-${phase}.json`);
  let begunAt;
  if (input.phase === "end") {
    try { begunAt = new Date(JSON.parse(readFileSync(file("begin"), "utf8")).predicate.at); } catch { /* no begin receipt */ }
  }
  const made = receipt(input, new Date(), begunAt);
  const text = JSON.stringify(made, null, 2) + "\n";
  if (text.includes(WITHHELD)) console.log("::warning::a receipt value looked like a secret or private detail and was withheld");
  writeFileSync(file(input.phase), text);
  const { action, target, result } = made.predicate;
  appendFileSync(env.GITHUB_OUTPUT,
    `path=${file(input.phase)}\nname=receipt-${input.id}-${input.attempt}-${input.phase}\nstatus=${result.status}\n`);
  if (input.phase === "end") {
    appendFileSync(env.GITHUB_STEP_SUMMARY,
      `Receipt: \`${action}\` on \`${target}\`: **${result.status}**, read back: ${result.verified}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.env);
