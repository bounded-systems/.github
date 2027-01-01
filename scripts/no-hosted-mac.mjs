// Fails when a workflow file asks for a hosted Mac (GitHub's macos-*, or a vendor's).
//
//   bun scripts/no-hosted-mac.mjs --root <checkout> --repo <owner/name>
//
// Run on every pull request by the `no-hosted-mac` job in required-baseline.yml.
//
// It reads the files as YAML and works out every value `runs-on` can take: plain labels,
// label lists, runner groups, matrix values, input defaults and choices, and inputs passed
// to a reusable workflow (which it opens, here or in another public repository).
//
//   - A job's `if:` is ignored on purpose. A job that is switched off still fails, because
//     the setting can be switched back.
//   - A self-hosted Mac passes when `self-hosted` is one of the labels. GitHub's own
//     machines never carry that label.
//   - A label it cannot work out fails too, as "cannot tell".
//   - The only exceptions are in no-hosted-mac.exceptions.json, beside this file.
//
// Exit: 0 clean, 1 findings, 2 the check itself could not run.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LineCounter, isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";

const WORKFLOWS = ".github/workflows";
const MAX_COMBINATIONS = 512;
const MAX_NODES = 200_000;
const MAX_CALL_DEPTH = 10;

const USE_INSTEAD =
  "Use a Linux runner (ubuntu-latest). If the job needs a Mac, use our own runner: runs-on: [self-hosted, macOS, ARM64]. " +
  "A public repository must never run pull request code on it.";
const MAKE_IT_READABLE =
  "Write the label out, pick it from a fixed matrix or a choice input, or add self-hosted to the labels if the runner is ours.";

// ── Labels ───────────────────────────────────────────────────────────────────
const MAC = /mac(?!hine)|osx|darwin|xcode|monterey|ventura|sonoma|sequoia|tahoe/i;
const NOT_MAC = /ubuntu|linux|windows/i;
// A vendor's machines can register as self-hosted, so `self-hosted` does not clear these.
const VENDOR = /^(blacksmith|warp|warpbuild|nscloud|namespace|depot|buildjet|cirrus|flyci|getmac|ghcr\.io)(?=[-_./:]|$)/i;
const HOSTED_MAC_LABEL = /^macos-(latest|\d+)([.-].*)?$/i;
const isVendorMac = (label) => VENDOR.test(label) && MAC.test(label);

/** A value that cannot be worked out. `text` is the part of it that is known. */
class Unknown {
  constructor(reason, text = "") {
    this.reason = reason;
    this.text = text;
  }
}
/** An input with no default: this file gives no value, so each caller is checked instead. */
const SET_BY_CALLER = Symbol("set by caller");

/** @returns {null | {kind: "mac" | "unknown", what: string}} */
export function classify(labels, group) {
  const known = labels.filter((l) => typeof l === "string");
  const unknown = labels.filter((l) => l instanceof Unknown);
  const ours = known.some((l) => l.toLowerCase() === "self-hosted");
  const texts = [...known, ...unknown.map((u) => u.text)];
  const vendorMac = texts.find(isVendorMac);
  if (vendorMac) return { kind: "mac", what: vendorMac };
  if (ours) return null;
  const mac = [...texts, typeof group === "string" ? group : ""].find((t) => MAC.test(t));
  if (mac) return { kind: "mac", what: mac };
  if (texts.some((t) => NOT_MAC.test(t))) return null;
  if (labels.includes(SET_BY_CALLER) || group === SET_BY_CALLER) return null;
  if (unknown.length) return { kind: "unknown", what: unknown[0].reason };
  if (group instanceof Unknown) return { kind: "unknown", what: group.reason };
  if (group) return { kind: "unknown", what: `runner group "${group}" does not say what its machines are` };
  return { kind: "unknown", what: `"${known.join(", ")}" is not a label this check knows` };
}

// ── YAML with line numbers ───────────────────────────────────────────────────
/** Parse to {type: "map" | "seq" | "scalar", line, ...}. Throws on anything GitHub could not read either. */
export function parseYaml(text) {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  if (doc.errors.length) {
    const e = doc.errors[0];
    throw Object.assign(new Error(e.message.split("\n")[0]), { line: lines.linePos(e.pos[0]).line || 1 });
  }
  let count = 0;
  const build = (node, depth) => {
    if (++count > MAX_NODES || depth > 100) throw Object.assign(new Error("the file is too large or nested too deep"), { line: 1 });
    const line = node?.range ? lines.linePos(node.range[0]).line : 1;
    if (isAlias(node)) return { ...build(node.resolve(doc), depth + 1), line };
    if (isMap(node)) {
      const entries = new Map();
      for (const { key, value } of node.items) {
        const k = isAlias(key) ? key.resolve(doc) : key;
        entries.set(String(isScalar(k) ? k.value : k), build(value, depth + 1));
      }
      return { type: "map", line, entries };
    }
    if (isSeq(node)) return { type: "seq", line, items: node.items.map((n) => build(n, depth + 1)) };
    return { type: "scalar", line, value: isScalar(node) ? node.value : null };
  };
  return build(doc.contents, 0);
}
/** Child of a map. Names in GitHub expressions ignore case, so this does too. */
const child = (tree, key) => {
  if (tree?.type !== "map") return undefined;
  if (tree.entries.has(key)) return tree.entries.get(key);
  for (const [k, v] of tree.entries) if (k.toLowerCase() === key.toLowerCase()) return v;
  return undefined;
};
const scalar = (tree) => (tree?.type === "scalar" ? tree.value : undefined);

// ── GitHub expressions ───────────────────────────────────────────────────────
// Every expression becomes the list of values it can have: [{ v, at }]. Conditions are not
// decided, so both sides of `a && 'x' || 'y'` count.
const TOKEN = /\s*(?:('(?:[^']|'')*')|(-?(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?))|([a-z_][a-z0-9_-]*)|(&&|\|\||==|!=|<=|>=|[!<>()[\].,*]))/iy;

function parseExpression(source) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (source.slice(TOKEN.lastIndex).trim()) {
    const start = TOKEN.lastIndex;
    const m = TOKEN.exec(source);
    if (!m) throw new Error(`cannot read the expression at "${source.slice(start).trim()}"`);
    if (m[1]) tokens.push({ t: "value", v: m[1].slice(1, -1).replaceAll("''", "'") });
    else if (m[2]) tokens.push({ t: "value", v: Number(m[2]) });
    else if (m[3]) tokens.push({ t: "name", v: m[3] });
    else tokens.push({ t: m[4] });
  }
  let i = 0;
  const peek = (t) => tokens[i]?.t === t;
  const take = (t) => {
    if (!peek(t)) throw new Error(`cannot read the expression "${source.trim()}"`);
    return tokens[i++];
  };
  const binary = (ops, next) => () => {
    let left = next();
    while (ops.some(peek)) left = { op: tokens[i++].t, left, right: next() };
    return left;
  };
  const primary = () => {
    if (peek("!")) return i++, { op: "!", left: primary() };
    let node;
    if (peek("(")) {
      i++;
      node = or();
      take(")");
    } else if (peek("value")) node = { op: "value", v: tokens[i++].v };
    else {
      const name = take("name").v;
      const literal = { true: true, false: false, null: null }[name.toLowerCase()];
      if (literal !== undefined) node = { op: "value", v: literal };
      else if (peek("(")) {
        i++;
        const args = [];
        while (!peek(")")) {
          args.push(or());
          if (!peek(")")) take(",");
        }
        i++;
        node = { op: "call", name: name.toLowerCase(), args };
      } else node = { op: "context", name: name.toLowerCase() };
    }
    for (;;) {
      if (peek(".")) {
        i++;
        if (peek("*")) i++, (node = { op: "index", left: node, star: true });
        else node = { op: "index", left: node, right: { op: "value", v: take("name").v } };
      } else if (peek("[")) {
        i++;
        if (peek("*")) i++, (node = { op: "index", left: node, star: true });
        else node = { op: "index", left: node, right: or() };
        take("]");
      } else return node;
    }
  };
  const compare = binary(["<", "<=", ">", ">="], primary);
  const equal = binary(["==", "!="], compare);
  const and = binary(["&&"], equal);
  const or = binary(["||"], and);
  const tree = or();
  if (i !== tokens.length) throw new Error(`cannot read the expression "${source.trim()}"`);
  return tree;
}

const isFalsy = (v) => v === false || v === 0 || v === "" || v === null || v === undefined;
const asText = (v) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
const describe = (node) => {
  if (node.op === "context") return node.name;
  if (node.op === "index") return `${describe(node.left)}.${node.star ? "*" : node.right.op === "value" ? node.right.v : "[...]"}`;
  return node.op === "call" ? `${node.name}(...)` : "an expression";
};
/** ["matrix", "os"] for matrix.os; null when the path is not fixed. */
const fixedPath = (node) => {
  if (node.op === "context") return [node.name];
  if (node.op !== "index" || node.star || node.right.op !== "value") return null;
  const left = fixedPath(node.left);
  return left && [...left, String(node.right.v)];
};
/** Members of plain values, as after fromJSON(...). `key` undefined means any member. */
const members = (values, key, name) =>
  values.flatMap(({ v, at }) => {
    if (v instanceof Unknown || v === SET_BY_CALLER) return [{ v, at }];
    if (v === null || typeof v !== "object") return [{ v: new Unknown(`${name} is not in the file`), at }];
    if (key === undefined) return Object.values(v).map((x) => ({ v: x, at }));
    const k = Object.keys(v).find((x) => x.toLowerCase() === String(key).toLowerCase());
    return [{ v: k === undefined ? null : v[k], at }];
  });
/** Every way to pick one value from each list. */
const combinations = (lists, at) => {
  if (lists.reduce((n, l) => n * l.length, 1) > MAX_COMBINATIONS) return [[{ v: new Unknown("there are too many combinations to work out"), at }]];
  return lists.reduce((rows, list) => rows.flatMap((row) => list.map((x) => [...row, x])), [[]]);
};
const joinText = (parts) => {
  const unknown = parts.find((p) => p.v instanceof Unknown || p.v === SET_BY_CALLER);
  const text = parts.map((p) => (p.v instanceof Unknown ? p.v.text : p.v === SET_BY_CALLER ? "" : asText(p.v))).join("");
  if (!unknown) return text;
  if (unknown.v === SET_BY_CALLER && !MAC.test(text)) return SET_BY_CALLER;
  return new Unknown(unknown.v.reason ?? "part of the label is set by the caller", text);
};

function evaluate(node, ctx, at) {
  const go = (n) => evaluate(n, ctx, at);
  const unknown = (reason, text) => [{ v: new Unknown(reason, text), at }];
  switch (node.op) {
    case "value":
      return [{ v: node.v, at }];
    case "&&":
      return [...go(node.left).filter(({ v }) => isFalsy(v)), ...go(node.right)];
    case "||":
      return [...go(node.left).filter(({ v }) => !isFalsy(v)), ...go(node.right)];
    case "!": case "==": case "!=": case "<": case "<=": case ">": case ">=":
      return [{ v: true, at }, { v: false, at }];
    case "context":
      return unknown(`${node.name} is not known from the file`);
    case "index": {
      const path = fixedPath(node);
      if (path?.[0] === "matrix") return ctx.matrix(path.slice(1), at);
      if (path?.[0] === "inputs" && path.length === 2) return ctx.input(path[1], at);
      if (path?.slice(0, 3).join(".").toLowerCase() === "github.event.inputs" && path.length === 4) return ctx.input(path[3], at, true);
      if (path) return unknown(`${path.join(".")} is not known from the file`);
      let base = node;
      while (base.op === "index") base = base.left;
      if (base.op === "context") return unknown(`${describe(node)} is not known from the file`);
      const keys = node.star ? [undefined] : go(node.right).map(({ v }) => (v instanceof Unknown || v === SET_BY_CALLER ? undefined : v));
      return keys.flatMap((k) => members(go(node.left), k, describe(node)));
    }
    case "call":
      switch (node.name) {
        case "fromjson":
          return go(node.args[0]).map(({ v, at: where }) => {
            if (v instanceof Unknown || v === SET_BY_CALLER) return { v, at: where };
            try {
              return { v: JSON.parse(asText(v)), at: where };
            } catch {
              return { v: new Unknown(`"${asText(v)}" is not valid JSON`, asText(v)), at: where };
            }
          });
        case "tojson":
          return go(node.args[0]).map(({ v, at: where }) => ({ v: v instanceof Unknown || v === SET_BY_CALLER ? v : JSON.stringify(v), at: where }));
        case "format":
          return combinations(node.args.map(go), at).map(([pattern, ...args]) => {
            if (typeof pattern.v !== "string") return { v: new Unknown("format(...) has no fixed pattern"), at };
            const parts = pattern.v.split(/(\{\{|\}\}|\{\d+\})/).map((p) => {
              if (p === "{{" || p === "}}") return { v: p[0] };
              const n = /^\{(\d+)\}$/.exec(p);
              return n ? args[n[1]] ?? { v: "" } : { v: p };
            });
            return { v: joinText(parts), at: args[0]?.at ?? at };
          });
        case "case":
          return node.args.flatMap((a, n) => (n % 2 === 1 || n === node.args.length - 1 ? go(a) : []));
        case "contains": case "startswith": case "endswith": case "success": case "always": case "failure": case "cancelled":
          return [{ v: true, at }, { v: false, at }];
        default:
          return unknown(`${node.name}(...) is not known from the file`);
      }
  }
  throw new Error(`unhandled expression: ${node.op}`);
}

/** A YAML string with any ${{ }} in it, as a list of possible values. */
function evaluateText(text, ctx, at) {
  const parts = [];
  let rest = text;
  for (let open; (open = rest.indexOf("${{")) >= 0; ) {
    const close = /^(?:[^'}]|'(?:[^']|'')*'|\}(?!\}))*/.exec(rest.slice(open + 3))[0].length + open + 3;
    if (!rest.startsWith("}}", close)) return [{ v: new Unknown("the expression is not closed", text), at }];
    if (open) parts.push([{ v: rest.slice(0, open), at }]);
    try {
      parts.push(evaluate(parseExpression(rest.slice(open + 3, close)), ctx, at));
    } catch (e) {
      parts.push([{ v: new Unknown(e.message, rest.slice(open, close)), at }]);
    }
    rest = rest.slice(close + 2);
  }
  if (rest || !parts.length) parts.push([{ v: rest, at }]);
  if (parts.length === 1) return parts[0];
  return combinations(parts, at).map((row) => ({ v: joinText(row), at: row.find((p) => p.at.line !== at.line)?.at ?? at }));
}

/** Any YAML value as a list of possible plain values. */
function evaluateTree(tree, ctx, file) {
  const at = { file, line: tree.line };
  if (tree.type === "scalar") return typeof tree.value === "string" ? evaluateText(tree.value, ctx, at) : [{ v: tree.value, at }];
  const keys = tree.type === "map" ? [...tree.entries.keys()] : null;
  const children = keys ? [...tree.entries.values()] : tree.items;
  return combinations(children.map((c) => evaluateTree(c, ctx, file)), at).map((row) => {
    if (!keys && row.length === 1 && row[0].v instanceof Unknown) return { v: [row[0].v], at: row[0].at };
    const mac = row.find(({ v }) => MAC.test(v instanceof Unknown ? v.text : typeof v === "string" ? v : ""));
    return { v: keys ? Object.fromEntries(keys.map((k, n) => [k, row[n]?.v])) : row.map((x) => x.v), at: mac?.at ?? at };
  });
}

// ── What a job can see ───────────────────────────────────────────────────────
/** Inputs as the file itself declares them. */
function declaredInputs(workflow, file) {
  const on = child(workflow, "on");
  return (name, at, dispatchOnly = false) => {
    const out = [];
    const called = dispatchOnly ? undefined : child(child(child(on, "workflow_call"), "inputs"), name);
    if (called) {
      const fallback = child(called, "default");
      out.push(...(fallback ? evaluateTree(fallback, NO_CONTEXT, file) : [{ v: SET_BY_CALLER, at }]));
    }
    const typed = child(child(child(on, "workflow_dispatch"), "inputs"), name);
    if (typed) {
      const fallback = child(typed, "default");
      if (fallback) out.push(...evaluateTree(fallback, NO_CONTEXT, file));
      const type = scalar(child(typed, "type")) ?? "string";
      const options = child(typed, "options");
      if (type === "choice" && options?.type === "seq") out.push(...options.items.flatMap((o) => evaluateTree(o, NO_CONTEXT, file)));
      else if (type === "boolean") out.push({ v: true, at }, { v: false, at });
      else out.push({ v: new Unknown(`anyone who starts it by hand can type any label into the input "${name}"`), at });
    }
    return out.length ? out : [{ v: new Unknown(`inputs.${name} is not declared in the file`), at }];
  };
}
/** Inputs as one caller passes them. */
function passedInputs(workflow, file, withTree, callerCtx, callerFile) {
  const inputs = child(child(child(workflow, "on"), "workflow_call"), "inputs");
  return (name, at, dispatchOnly = false) => {
    if (dispatchOnly) return [{ v: new Unknown(`github.event.inputs.${name} is not known from the file`), at }];
    const given = child(withTree, name);
    if (given) return evaluateTree(given, callerCtx, callerFile);
    const fallback = child(child(inputs, name), "default");
    if (fallback) return evaluateTree(fallback, NO_CONTEXT, file);
    return [{ v: new Unknown(`the input "${name}" is not passed and has no default`), at }];
  };
}
const NO_CONTEXT = {
  matrix: (path, at) => [{ v: new Unknown(`matrix.${path.join(".")} is not available here`), at }],
  input: (name, at) => [{ v: new Unknown(`inputs.${name} is not available here`), at }],
};

/** matrix.<path> for one job: every axis value and every `include` entry. `exclude` is not applied. */
function jobMatrix(job, ctx, file) {
  const matrix = child(child(job, "strategy"), "matrix");
  const walk = (tree, path, name) => {
    let here = tree;
    let n = 0;
    while (n < path.length && here?.type === "map") here = child(here, path[n++]);
    if (!here) return [];
    return path.slice(n).reduce((values, key) => members(values, key, name), evaluateTree(here, ctx, file));
  };
  const spread = (values, name) =>
    values.flatMap(({ v, at }) =>
      Array.isArray(v) ? v.map((x) => ({ v: x, at })) : [{ v: v instanceof Unknown || v === SET_BY_CALLER ? v : new Unknown(`${name} is not a list`), at }]);
  return (path, at) => {
    const name = `matrix.${path.join(".")}`;
    if (!matrix || !path.length) return [{ v: new Unknown(`${name} is not in the file`), at }];
    if (matrix.type !== "map") {
      // matrix: ${{ fromJSON(...) }}
      return evaluateTree(matrix, ctx, file).flatMap((whole) => {
        if (whole.v instanceof Unknown || whole.v === SET_BY_CALLER) return [whole];
        const axis = members([whole], path[0], name).filter(({ v }) => v !== null);
        const include = members([whole], "include", name).filter(({ v }) => v !== null);
        return [
          ...path.slice(1).reduce((values, key) => members(values, key, name), spread(axis, name)),
          ...path.reduce((values, key) => members(values, key, name), spread(include, "matrix.include")),
        ];
      });
    }
    const out = [];
    const axis = child(matrix, path[0]);
    if (axis?.type === "seq") out.push(...axis.items.flatMap((item) => walk(item, path.slice(1), name)));
    else if (axis) out.push(...path.slice(1).reduce((values, key) => members(values, key, name), spread(evaluateTree(axis, ctx, file), name)));
    const include = child(matrix, "include");
    if (include?.type === "seq") {
      for (const item of include.items) {
        if (item.type === "map") out.push(...walk(item, path, name));
        else out.push(...path.reduce((values, key) => members(values, key, name), evaluateTree(item, ctx, file)));
      }
    } else if (include) out.push(...path.reduce((values, key) => members(values, key, name), spread(evaluateTree(include, ctx, file), "matrix.include")));
    return out.length ? out : [{ v: new Unknown(`${name} is not in the file`), at }];
  };
}

// ── Workflows ────────────────────────────────────────────────────────────────
/**
 * @param source { name, read(path): Promise<string>, remote(repo, ref): source }
 * @param call   set when a job elsewhere calls this workflow: { at, name, input }
 */
async function checkWorkflow(source, file, text, { call, depth = 0 } = {}) {
  const findings = [];
  const add = (kind, job, at, what) => findings.push({ kind, job, file: at.file, line: at.line, what });
  // A line in another repository means nothing to the reader, so point at the call instead.
  const place = (at) => (call && at.file.startsWith("//") ? call.at : at);
  const here = call?.label ?? file;
  let workflow;
  try {
    workflow = parseYaml(text);
  } catch (e) {
    add("unknown", null, place({ file: here, line: e.line ?? 1 }), `the file is not valid YAML: ${e.message}`);
    return findings;
  }
  const jobs = child(workflow, "jobs");
  if (jobs?.type !== "map") {
    add("unknown", null, place({ file: here, line: jobs?.line ?? 1 }), "the file has no readable jobs");
    return findings;
  }
  const base = { ...NO_CONTEXT, input: call ? call.input(workflow) : declaredInputs(workflow, here) };
  for (const [name, job] of jobs.entries) {
    const ctx = { ...base };
    ctx.matrix = jobMatrix(job, base, here);
    const label = call ? call.job : name;
    const via = call ? `${call.name}, job "${name}": ` : "";
    const uses = child(job, "uses");
    if (uses) {
      const at = place({ file: here, line: uses.line });
      const target = String(scalar(uses) ?? "");
      const remote = /^([\w.-]+\/[\w.-]+)\/(.+?)@([^@\s]+)$/.exec(target);
      const local = /^\.\/(.+)$/.exec(target);
      if (depth >= MAX_CALL_DEPTH || (!remote && !local)) {
        add("unknown", label, at, `${via}cannot follow the reusable workflow "${target}"`);
        continue;
      }
      const next = remote ? source.remote(remote[1], remote[3]) : source;
      const path = posix.normalize(remote ? remote[2] : local[1]);
      let body;
      try {
        body = await next.read(path);
      } catch (e) {
        add("unknown", label, at, `${via}cannot read the reusable workflow "${target}": ${e.message}`);
        continue;
      }
      const calleeLabel = next.prefix + path;
      findings.push(...(await checkWorkflow(next, path, body, {
        depth: depth + 1,
        call: { at, job: label, name: `it calls ${target}`, label: calleeLabel, input: (w) => passedInputs(w, calleeLabel, child(job, "with"), ctx, here) },
      })));
      continue;
    }
    const runsOn = child(job, "runs-on");
    if (!runsOn) {
      add("unknown", label, place({ file: here, line: job.line }), `${via}the job has no runs-on`);
      continue;
    }
    const values = evaluateTree(runsOn, ctx, here).filter(({ v }) => !isFalsy(v));
    if (!values.length) add("unknown", label, place({ file: here, line: runsOn.line }), `${via}runs-on is empty`);
    for (const { v, at } of values) {
      const group = v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Unknown) ? v : null;
      const labels = [group ? group.labels ?? [] : v].flat(3).filter((l) => !isFalsy(l)).map((l) => (l instanceof Unknown || l === SET_BY_CALLER ? l : asText(l).trim()));
      const verdict = classify(labels, group?.group);
      if (verdict) add(verdict.kind, label, place(at), via + verdict.what);
    }
  }
  return findings;
}

/** A composite action cannot choose a runner. It can hand a label out, so its defaults and outputs are read. */
function checkAction(file, text) {
  let action;
  try {
    action = parseYaml(text);
  } catch (e) {
    return [{ kind: "unknown", job: null, file, line: e.line ?? 1, what: `the file is not valid YAML: ${e.message}` }];
  }
  const findings = [];
  for (const [section, key] of [["inputs", "default"], ["outputs", "value"]]) {
    for (const entry of child(action, section)?.entries?.values() ?? []) {
      const tree = child(entry, key);
      const value = scalar(tree);
      if (typeof value !== "string") continue;
      for (const token of value.split(/[\s,"'[\]()]+/)) {
        if (HOSTED_MAC_LABEL.test(token) || isVendorMac(token)) findings.push({ kind: "mac", job: null, file, line: tree.line, what: token });
      }
    }
  }
  return findings;
}

// ── Exceptions ───────────────────────────────────────────────────────────────
/** [{ repo, file, job, reason }]. Anything else in the list is an error, so a typo cannot widen it. */
export function readExceptions(text) {
  const list = JSON.parse(text);
  const fields = ["file", "job", "reason", "repo"];
  if (!Array.isArray(list)) throw new Error("the exceptions file must be a list");
  for (const e of list) {
    if (JSON.stringify(Object.keys(e ?? {}).sort()) !== JSON.stringify(fields) || fields.some((f) => typeof e[f] !== "string" || !e[f].trim())) {
      throw new Error(`an exception needs exactly ${fields.join(", ")}, each filled in: ${JSON.stringify(e)}`);
    }
  }
  return list;
}

/**
 * @param files [{ path, text }] with forward slashes, from the repository root
 * @param remote (repo, ref, path) => Promise<string>, for reusable workflows elsewhere
 */
export async function check({ repo, files, exceptions = [], remote }) {
  const byPath = new Map(files.map((f) => [f.path, f.text]));
  const away = (name, ref) => ({
    prefix: `//${name}@${ref}/`,
    read: (path) => remote(name, ref, path),
    remote: away,
  });
  const home = {
    prefix: "",
    read: async (path) => {
      if (!byPath.has(path)) throw new Error("no such file");
      return byPath.get(path);
    },
    remote: away,
  };
  const found = await Promise.all(files.map(async ({ path, text }) => {
    if (posix.dirname(path) === WORKFLOWS && /\.ya?ml$/.test(path)) return checkWorkflow(home, path, text);
    if (/(^|\/)action\.ya?ml$/.test(path)) return checkAction(path, text);
    return [];
  }));
  const seen = new Set();
  return found.flat().filter((f) => {
    const key = `${f.file}:${f.line}:${f.kind}:${f.what}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return !exceptions.some((e) => e.repo.toLowerCase() === repo.toLowerCase() && e.file === f.file && e.job === f.job);
  }).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function explain({ kind, job, what }) {
  const who = job ? `Job "${job}"` : "This file";
  return kind === "mac" ? `${who} asks for a hosted Mac: ${what}. ${USE_INSTEAD}` : `Cannot tell if ${who[0].toLowerCase()}${who.slice(1)} asks for a hosted Mac: ${what}. ${MAKE_IT_READABLE}`;
}

// ── Command line ─────────────────────────────────────────────────────────────
/** Workflow files, and every action.yml in the tree. A link is not followed: its target may be outside the checkout. */
export function readFiles(root) {
  if (!statSync(root).isDirectory()) throw new Error(`${root} is not a directory`);
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = relative(root, path).split(sep).join("/");
      if (entry.isDirectory()) {
        if (entry.name !== ".git") walk(path);
      } else if (/(^|\/)action\.ya?ml$/.test(name) || (posix.dirname(name) === WORKFLOWS && /\.ya?ml$/.test(name))) {
        // A link's text is not a workflow, so it is reported as "cannot tell".
        files.push({ path: name, text: lstatSync(path).isSymbolicLink() ? "a symbolic link" : readFileSync(path, "utf8") });
      }
    }
  };
  walk(root);
  return files;
}

/** Reads one file of a public repository, once per run. */
export function githubReader({ token, fetch = globalThis.fetch, wait = 1000 }) {
  const cache = new Map();
  const load = async (repo, ref, path) => {
    const url = `https://api.github.com/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`;
    const headers = { accept: "application/vnd.github.raw+json", "user-agent": "no-hosted-mac", ...(token && { authorization: `Bearer ${token}` }) };
    let problem;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, wait * 2 ** attempt));
      try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
        if (res.ok) return await res.text();
        problem = `GitHub answered ${res.status}`;
        if (res.status === 404) break;
      } catch (e) {
        problem = e.message;
      }
    }
    throw new Error(problem);
  };
  return (repo, ref, path) => {
    const key = `${repo}@${ref}/${path}`;
    if (!cache.has(key)) cache.set(key, load(repo, ref, path));
    return cache.get(key);
  };
}

const escapeData = (s) => String(s).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (s) => escapeData(s).replaceAll(":", "%3A").replaceAll(",", "%2C");

async function main(argv) {
  const option = (name) => argv[argv.indexOf(name) + 1];
  if (argv.length !== 4 || !argv.includes("--root") || !argv.includes("--repo")) throw new Error("usage: no-hosted-mac.mjs --root <checkout> --repo <owner/name>");
  const files = readFiles(option("--root"));
  const findings = await check({
    repo: option("--repo"),
    files,
    exceptions: readExceptions(readFileSync(new URL("./no-hosted-mac.exceptions.json", import.meta.url), "utf8")),
    remote: githubReader({ token: process.env.GH_TOKEN }),
  });
  for (const f of findings) console.log(`::error file=${escapeProperty(f.file)},line=${f.line},title=No hosted Macs::${escapeData(`${f.file}:${f.line}: ${explain(f)}`)}`);
  console.log(findings.length ? `${findings.length} problem(s) in ${files.length} file(s).` : `No hosted Mac in ${files.length} workflow and action file(s).`);
  return findings.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2)).catch((e) => {
    console.log(`::error title=No hosted Macs::${escapeData(`the check could not run: ${e.message}`)}`);
    return 2;
  });
}
