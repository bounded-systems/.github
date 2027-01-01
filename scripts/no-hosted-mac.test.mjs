// Each way a workflow can ask for a hosted Mac has one example that fails and one that passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, explain, githubReader, readExceptions, readFiles } from "./no-hosted-mac.mjs";

const WF = ".github/workflows/ci.yml";
const noNetwork = async () => {
  throw new Error("GitHub answered 404");
};
/** Findings for one workflow, as "kind line what". */
async function run(text, { more = {}, remote = noNetwork, exceptions, repo = "o/r" } = {}) {
  const files = Object.entries({ [WF]: text, ...more }).map(([path, body]) => ({ path, text: body }));
  return check({ repo, files, remote, exceptions });
}
const lines = (findings) => findings.map((f) => `${f.kind} ${f.line} ${f.what}`);
const job = (runsOn, extra = "") => `on: push\njobs:\n  build:\n    runs-on: ${runsOn}\n${extra}`;
const on = (trigger, name, body, runsOn) => `on:\n  ${trigger}:\n    inputs:\n      ${name}: ${body}\njobs:\n  build:\n    runs-on: ${runsOn}\n`;

const MAC = "mac";
const UNKNOWN = "unknown";
const CASES = [
  ["a plain label", [job("macos-15"), MAC, 4], job("ubuntu-latest")],
  ["an Intel or large label", [job("macos-15-intel"), MAC, 4], job("ubuntu-24.04-arm")],
  ["any case", [job("MacOS-Latest"), MAC, 4], job("Ubuntu-Latest")],
  ["a label list", [job("[macos-14]"), MAC, 4], job("[self-hosted, macOS, ARM64]")],
  ["a Mac label without self-hosted", [job("[macOS, ARM64]"), MAC, 4], job("[self-hosted, macos-arm64]")],
  ["a vendor's Mac", [job("blacksmith-6vcpu-macos-latest"), MAC, 4], job("blacksmith-4vcpu-ubuntu-2404")],
  ["a vendor's Mac that also says self-hosted", [job("[self-hosted, depot-macos-15]"), MAC, 4], job("[self-hosted, depot-ubuntu-24.04]")],
  ["a container-style vendor label", [job("ghcr.io/cirruslabs/macos-runner:sequoia"), MAC, 4], job("windows-latest")],
  ["a matrix list", [job("${{ matrix.os }}", "    strategy:\n      matrix:\n        os: [ubuntu-latest, macos-latest]\n"), MAC, 7], job("${{ matrix.os }}", "    strategy:\n      matrix:\n        os: [ubuntu-latest, windows-latest]\n")],
  [
    "a matrix include",
    [job("${{ matrix.runner }}", "    strategy:\n      matrix:\n        include:\n          - runner: ubuntu-latest\n          - runner: macos-14\n"), MAC, 9],
    // The Mac word is in a value that never reaches runs-on.
    job("${{ matrix.runner }}", "    strategy:\n      matrix:\n        include:\n          - runner: ubuntu-latest\n            target: macos-14\n"),
  ],
  [
    "a nested matrix value",
    [job("${{ matrix.p.os }}", "    strategy:\n      matrix:\n        p:\n          - {os: macos-15, arch: arm64}\n"), MAC, 8],
    job("${{ matrix.p.os }}", "    strategy:\n      matrix:\n        p:\n          - {os: ubuntu-latest, arch: macos}\n"),
  ],
  [
    "a matrix written as JSON",
    [job("${{ matrix.os }}", "    strategy:\n      matrix: ${{ fromJSON('{\"os\":[\"macos-15\"]}') }}\n"), MAC, 6],
    job("${{ matrix.os }}", "    strategy:\n      matrix: ${{ fromJSON('{\"os\":[\"ubuntu-latest\"]}') }}\n"),
  ],
  [
    "a matrix made by another job",
    [job("${{ matrix.os }}", "    strategy:\n      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}\n"), UNKNOWN, 6],
    job("${{ matrix.os }}", "    strategy:\n      matrix:\n        os: [ubuntu-latest]\n        shard: ${{ fromJSON(needs.plan.outputs.shards) }}\n"),
  ],
  ["labels in a runner group", [job("\n      group: big\n      labels: macos-15-xlarge"), MAC, 6], job("\n      group: big\n      labels: [ubuntu-24.04-16core]")],
  ["a runner group named for Macs", [job("\n      group: mac-builders"), MAC, 5], job("\n      group: mac-builders\n      labels: [self-hosted, macOS]")],
  ["a runner group that names no machine", [job("\n      group: big"), UNKNOWN, 5], job("\n      group: big\n      labels: self-hosted")],
  ["a default of a reusable workflow's input", [on("workflow_call", "os", "{type: string, default: macos-15}", "${{ inputs.os }}"), MAC, 4], on("workflow_call", "os", "{type: string, default: ubuntu-latest}", "${{ inputs.os }}")],
  ["an input default written as JSON", [on("workflow_call", "os", "{type: string, default: '[\"macos-15\"]'}", "${{ fromJSON(inputs.os) }}"), MAC, 4], on("workflow_call", "os", "{type: string, default: '[\"self-hosted\",\"macOS\"]'}", "${{ fromJSON(inputs.os) }}")],
  ["a choice input", [on("workflow_dispatch", "os", "{type: choice, options: [ubuntu-latest, macos-15]}", "${{ inputs.os }}"), MAC, 4], on("workflow_dispatch", "os", "{type: choice, options: [ubuntu-latest, windows-latest]}", "${{ github.event.inputs.os }}")],
  ["a free text input", [on("workflow_dispatch", "os", "{type: string, default: ubuntu-latest}", "${{ inputs.os }}"), UNKNOWN, 7], on("workflow_call", "os", "{type: string, required: true}", "${{ inputs.os }}")],
  ["either side of a condition", [job("${{ github.event_name == 'push' && 'ubuntu-latest' || 'macos-15' }}"), MAC, 4], job("${{ github.event_name == 'push' && fromJSON('[\"self-hosted\",\"macOS\"]') || 'ubuntu-latest' }}")],
  ["a repository setting", [job("${{ vars.RUNNER || 'ubuntu-latest' }}"), UNKNOWN, 4], job("${{ vars.LANE == 'x' && 'ubuntu-24.04' || 'ubuntu-latest' }}")],
  ["a label built from parts", [job("${{ format('macos-{0}', vars.V) }}"), MAC, 4], job("ubuntu-${{ vars.V }}")],
  ["another job's output", [job("${{ needs.plan.outputs.os }}"), UNKNOWN, 4], job("[self-hosted, \"${{ needs.plan.outputs.arch }}\"]")],
  ["a label nobody knows", [job("fast-one"), UNKNOWN, 4], job("[self-hosted, fast-one]")],
  ["a job switched off by a setting", [job("macos-15", "    if: vars.HOSTED_RUNNERS == 'on'\n"), MAC, 4], job("ubuntu-latest", "    if: false\n")],
  ["a job switched off for good", [job("macos-15", "    if: false\n"), MAC, 4], job("ubuntu-latest # not macos-15\n    name: macos-15")],
  ["a YAML anchor", [job("&r macos-15", "  again:\n    runs-on: *r\n"), MAC, 4], job("&r ubuntu-latest", "  again:\n    runs-on: *r\n")],
  ["an expression that cannot be read", [job("${{ 'a' 'b' }}"), UNKNOWN, 4], job("${{ 'ubuntu-latest' }}")],
  ["a file that is not YAML", ["on: push\njobs: [", UNKNOWN, 2], "on: push\njobs: {build: {runs-on: ubuntu-latest}}"],
];
for (const [name, [bad, kind, line], good] of CASES) {
  test(`${name}: fails`, async () => {
    const found = await run(bad);
    assert.ok(found.length, "found nothing");
    assert.equal(found[0].kind, kind, JSON.stringify(found));
    assert.equal(found[0].line, line, JSON.stringify(found));
    assert.equal(found[0].file, WF);
  });
  test(`${name}: passes`, async () => assert.deepEqual(lines(await run(good)), []));
}

const caller = (uses, os) => `on: push\njobs:\n  call:\n    uses: ${uses}\n    with:\n      os: ${os}\n`;
const callee = on("workflow_call", "os", "{type: string, default: ubuntu-latest}", "${{ inputs.os }}");
const LOCAL = ".github/workflows/_build.yml";

test("an input passed to a reusable workflow here", async () => {
  const more = { [LOCAL]: callee };
  const bad = await run(caller("./.github/workflows/_build.yml", "macos-15"), { more });
  assert.deepEqual(bad.map((f) => [f.kind, f.file, f.line, f.job]), [["mac", WF, 6, "call"]]);
  assert.deepEqual(await run(caller("./.github/workflows/_build.yml", "ubuntu-24.04"), { more }), []);
});

test("an input passed to a reusable workflow in another repository", async () => {
  const asked = [];
  const remote = async (...a) => (asked.push(a), callee);
  const bad = await run(caller("a/b/.github/workflows/x.yml@v1", "macos-15"), { remote });
  assert.deepEqual(bad.map((f) => [f.kind, f.file, f.line]), [["mac", WF, 6]]);
  assert.deepEqual(asked, [["a/b", "v1", ".github/workflows/x.yml"]]);
  assert.deepEqual(await run(caller("a/b/.github/workflows/x.yml@v1", "ubuntu-latest"), { remote }), []);
});

test("a reusable workflow elsewhere that asks for a Mac itself is reported at the call", async () => {
  const text = caller("a/b/.github/workflows/x.yml@v1", "x");
  const bad = await run(text, { remote: async () => job("macos-14") });
  assert.deepEqual(bad.map((f) => [f.kind, f.file, f.line]), [["mac", WF, 4]]);
  assert.match(bad[0].what, /a\/b.*job "build".*macos-14/);
});

test("a reusable workflow that cannot be read is not a pass", async () => {
  assert.equal((await run(caller("a/b/.github/workflows/x.yml@v1", "ubuntu-latest")))[0].kind, UNKNOWN);
  assert.equal((await run(caller("./.github/workflows/gone.yml", "ubuntu-latest")))[0].kind, UNKNOWN);
});

test("a reusable workflow that calls itself stops", async () => {
  const found = await run("on: workflow_call\njobs:\n  a:\n    uses: ./.github/workflows/ci.yml\n");
  assert.equal(found[0].kind, UNKNOWN);
});

test("a composite action that hands out a hosted Mac label", async () => {
  const action = (os) => `name: pick\ninputs:\n  os:\n    default: ${os}\nruns:\n  using: composite\n  steps: []\n`;
  const bad = await run(job("ubuntu-latest"), { more: { "tools/pick/action.yml": action("macos-15") } });
  assert.deepEqual(bad.map((f) => [f.kind, f.file, f.line]), [["mac", "tools/pick/action.yml", 4]]);
  assert.deepEqual(await run(job("ubuntu-latest"), { more: { "tools/pick/action.yml": action("ubuntu-latest") } }), []);
});

test("an exception covers one job in one file of one repository", async () => {
  const exceptions = readExceptions(JSON.stringify([{ repo: "o/r", file: WF, job: "build", reason: "why" }]));
  assert.deepEqual(await run(job("macos-15"), { exceptions }), []);
  assert.equal((await run(job("macos-15"), { exceptions, repo: "o/other" })).length, 1);
  assert.equal((await run(job("macos-15").replace("build", "other"), { exceptions })).length, 1);
});

test("the exceptions list is empty, and a loose entry is refused", () => {
  assert.deepEqual(readExceptions(readFileSync(new URL("./no-hosted-mac.exceptions.json", import.meta.url), "utf8")), []);
  for (const bad of ["{}", '[{"repo":"o/r"}]', '[{"repo":"o/r","file":"f","job":"j","reason":" "}]']) assert.throws(() => readExceptions(bad));
});

test("the message names the file's problem and what to use instead", async () => {
  const [mac] = await run(job("macos-15"));
  assert.match(explain(mac), /Job "build" asks for a hosted Mac: macos-15\. Use a Linux runner/);
  const [unknown] = await run(job("${{ vars.R }}"));
  assert.match(explain(unknown), /^Cannot tell if job "build".*vars\.R/);
});

test("files: workflows and actions are read, other YAML is not, and a link is not followed", async () => {
  const root = mkdtempSync(join(tmpdir(), "no-hosted-mac-"));
  for (const dir of [".github/workflows/old", ".git", "a/b"]) mkdirSync(join(root, dir), { recursive: true });
  const write = (path) => writeFileSync(join(root, path), job("macos-15"));
  [".github/workflows/x.yaml", ".github/workflows/old/y.yml", ".git/action.yml", "a/b/action.yml", "a/z.yml"].forEach(write);
  symlinkSync(join(root, "a/z.yml"), join(root, ".github/workflows/link.yml"));
  const files = readFiles(root);
  assert.deepEqual(files.map((f) => f.path).sort(), [".github/workflows/link.yml", ".github/workflows/x.yaml", "a/b/action.yml"]);
  const found = await check({ repo: "o/r", files, remote: noNetwork });
  assert.deepEqual(found.map((f) => [f.kind, f.file]), [["unknown", ".github/workflows/link.yml"], ["mac", ".github/workflows/x.yaml"]]);
});

test("reading from GitHub: one request per file, a retry on an error, none on 404", async () => {
  let calls = 0;
  const answers = [{ ok: false, status: 502 }, { ok: true, text: async () => "body" }];
  const read = githubReader({ wait: 0, fetch: async () => answers[calls++] });
  assert.deepEqual(await Promise.all([read("a/b", "v1", "x.yml"), read("a/b", "v1", "x.yml")]), ["body", "body"]);
  assert.equal(calls, 2);
  let missing = 0;
  const gone = githubReader({ wait: 0, fetch: async () => (missing++, { ok: false, status: 404 }) });
  await assert.rejects(gone("a/b", "v1", "x.yml"), /404/);
  assert.equal(missing, 1);
});
