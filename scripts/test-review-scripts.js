#!/usr/bin/env node
// Offline tests for the review and merge scripts in examples/_shared/scripts.
// Each script runs as its own process, as it does in the cluster, with
// https.request replaced by a fake GitHub API. No network, no cluster.
//
// Usage: node scripts/test-review-scripts.js   (needs helm for the chart cases)
const fs = require("fs"), path = require("path");

// ── Child side: preloaded with `node -r` to fake api.github.com ──────────────
if (process.env.FAKE_GITHUB) {
  const { EventEmitter } = require("events");
  const routes = JSON.parse(process.env.FAKE_GITHUB);
  // security-wait.js sleeps 15 s between polls; shrink that so the timeout cases are quick.
  const realTimeout = setTimeout;
  global.setTimeout = (fn, ms) => realTimeout(fn, ms / 50);
  require("https").request = (opts, cb) => {
    const req = new EventEmitter();
    let sent = "";
    req.write = (d) => (sent += d);
    req.end = () => setImmediate(() => {
      if (opts.method !== "GET") console.log(`WRITE ${JSON.stringify({ method: opts.method, path: opts.path, body: sent && JSON.parse(sent) })}`);
      const hit = Object.keys(routes).find((r) => opts.path.split("?")[0] === r);
      const res = new EventEmitter();
      res.statusCode = opts.method !== "GET" || hit ? 200 : 404;
      cb(res);
      res.emit("data", JSON.stringify(opts.method === "GET" && hit ? routes[hit] : {}));
      res.emit("end");
    });
    return req;
  };
  return;
}

// ── Test side ────────────────────────────────────────────────────────────────
const assert = require("assert"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, ".."), SCRIPTS = path.join(ROOT, "examples/_shared/scripts");
const NEW = "aws-devops-agent/code-change-risk-analysis", OLD = "aws-devops-agent/release-readiness-review";
const HEAD = "a".repeat(40), PREV = "b".repeat(40), R = "/repos/o/r";
const SEC = "aws-security-agent[bot]", DEV = "aws-devops-agent-us[bot]";

function github({ statuses = {}, prevStatuses = {}, checkRuns = [], reviews = [], comments = [], issueComments = [] }) {
  const st = (o) => ({ statuses: Object.entries(o).map(([context, state]) => ({ context, state, description: `${context} ${state}` })) });
  const pr = { number: 7, state: "open", title: "t", body: "", head: { sha: HEAD, ref: "df/issue-1" } };
  const commit = (sha, date) => ({ sha, commit: { committer: { date } } });
  return {
    [`${R}/pulls`]: [pr], [`${R}/pulls/7`]: pr,
    [`${R}/pulls/7/commits`]: [commit(PREV, "2026-12-01T00:00:00Z"), commit(HEAD, "2026-12-02T00:00:00Z")],
    [`${R}/commits/${HEAD}/status`]: st(statuses), [`${R}/commits/${PREV}/status`]: st(prevStatuses),
    [`${R}/commits/${HEAD}/check-runs`]: { check_runs: checkRuns }, [`${R}/commits/${PREV}/check-runs`]: { check_runs: [] },
    [`${R}/pulls/7/reviews`]: reviews, [`${R}/pulls/7/comments`]: comments, [`${R}/issues/7/comments`]: issueComments,
  };
}
const review = (login, body) => ({ user: { login }, body, commit_id: HEAD, submitted_at: "2026-12-02T01:00:00Z" });
const inline = (login, original = HEAD) => ({ user: { login }, body: "x", commit_id: HEAD, original_commit_id: original, created_at: "2026-12-02T01:00:00Z" });

function run(script, gh, env = {}) {
  const p = spawnSync(process.execPath, ["-r", __filename, path.join(SCRIPTS, script)], {
    encoding: "utf8", timeout: 20000,
    env: { PATH: process.env.PATH, GH_TOKEN: "x", REPO: "o/r", PR: "7", BRANCH: "df/issue-1", POLL_TIMEOUT: "1", FAKE_GITHUB: JSON.stringify(github(gh)), ...env },
  });
  const out = p.stdout + p.stderr;
  const writes = p.stdout.split("\n").filter((l) => l.startsWith("WRITE ")).map((l) => JSON.parse(l.slice(6)));
  return { out, writes, code: p.status, merged: writes.some((w) => w.path.endsWith("/merge")) };
}

let failed = 0, count = 0;
function test(name, fn) {
  count++;
  try { fn(); console.log(`✓ ${name}`); } catch (e) { failed++; console.log(`✗ ${name}\n    ${e.message.replace(/\n/g, "\n    ")}`); }
}

// ── merge.js: the DevOps check ───────────────────────────────────────────────
const IMPL = { "dark-factory/implementation": "success" };
const CHECK = { REQUIRE_DEVOPS: "true", DEVOPS_CHECK: NEW }, LABEL = { REQUIRE_DEVOPS: "true", DEVOPS_CHECK: "" };
function merges(gh, env) { const r = run("merge.js", gh, env); assert(r.merged && r.code === 0, r.out); return r; }
function refuses(gh, env, re) { const r = run("merge.js", gh, env); assert(!r.merged && r.code === 1, r.out); assert.match(r.out, re); }

test("check mode: a pass merges", () => merges({ statuses: { ...IMPL, [NEW]: "success" } }, CHECK));
test("check mode: a pass posted as a check run merges", () => merges({ statuses: IMPL, checkRuns: [{ name: NEW, status: "completed", conclusion: "success" }] }, CHECK));
test("check mode: a block refuses", () => refuses({ statuses: { ...IMPL, [NEW]: "failure" } }, CHECK, /not green: .*code-change-risk-analysis=failure/));
test("check mode: pending refuses", () => refuses({ statuses: { ...IMPL, [NEW]: "pending" } }, CHECK, /=pending/));
test("check mode: a missing check refuses and names it", () => refuses({ statuses: IMPL }, CHECK, /"aws-devops-agent\/code-change-risk-analysis" is not on .*checkRunName/));
test("check mode: only the old name present refuses", () => refuses({ statuses: { ...IMPL, [OLD]: "success" } }, CHECK, /is not on/));
test("label mode: no App check still merges", () => merges({ statuses: { ...IMPL, "dark-factory/devops": "success" } }, LABEL));
test("label mode: no DevOps status at all still merges", () => merges({ statuses: IMPL }, LABEL));
test("label mode: a block from the coder's plugin refuses", () => refuses({ statuses: { ...IMPL, "dark-factory/devops": "failure" } }, LABEL, /devops=failure/));
test("all gates off merges, and the commit message claims only what ran", () => {
  const r = merges({ statuses: IMPL }, { REQUIRE_DEVOPS: "false", REQUIRE_SECURITY: "false" });
  assert.doesNotMatch(r.writes.find((w) => w.path.endsWith("/merge")).body.commit_message, /holdout|security|devops/i);
});

const SECURITY = { REQUIRE_DEVOPS: "false", REQUIRE_SECURITY: "true", SECURITY_CHECK: "" };
test("Security on: a missing status refuses and names it", () => refuses({ statuses: IMPL }, SECURITY, /"dark-factory\/security" is not on/));
test("Security on: a pass merges, a pending or failed status refuses", () => {
  merges({ statuses: { ...IMPL, "dark-factory/security": "success" } }, SECURITY);
  for (const s of ["pending", "failure"]) refuses({ statuses: { ...IMPL, "dark-factory/security": s } }, SECURITY, new RegExp(`security=${s}`));
});
test("Security on with its own check name: that check is required too", () =>
  refuses({ statuses: { ...IMPL, "dark-factory/security": "success" } }, { ...SECURITY, SECURITY_CHECK: "sec/check" }, /"sec\/check" is not on/));

// ── The three finding parsers agree ──────────────────────────────────────────
const TEXTS = [
  ["identified 2 security findings: 1 medium, 1 low", 2],
  ["identified **2** security findings", 2],
  ["2 high findings", 2],
  ["0 high severity findings and 2 medium severity findings", 2],
  ["2 critical and 0 high findings", 2],
  ["2 medium-severity findings", 2],
  ["1 finding", 1],
  ["Found 2 vulnerabilities. The rest looks good.", 2],
  ["1 issue found; no findings suppressed", 1],
  ["Found 2 security issues", 2],
  ["0 findings", 0],
  ["No issues identified.", 0],
  ["0 issues, 0 vulnerabilities", 0],
  ["Checked the OWASP Top 10 vulnerabilities. No issues identified.", 0],
  ["Checked 8 vulnerability classes and 3 high traffic paths. No issues identified.", 0],
  ["0 high severity findings and 0 medium severity findings", 0],
  ["Reviewed 12 files with no findings", 0],
  ["Review of PR 12\n\nFindings: none. No issues identified.", 0],
];
const DEVOPS_OFF = { REQUIRE_DEVOPS: "false" };
for (const [text, n] of TEXTS) {
  test(`${n} finding(s) in all three scripts: ${JSON.stringify(text)}`, () => {
    const gh = { statuses: IMPL, reviews: [review(SEC, text)] };
    if (n) refuses(gh, DEVOPS_OFF, new RegExp(`Security agent: ${n} finding`)); else merges(gh, DEVOPS_OFF);
    const w = run("security-wait.js", gh);
    assert.deepStrictEqual([w.writes[0].body.state, w.writes[0].body.description],
      n ? ["failure", `security: ${n} finding(s)`] : ["success", "security: no findings"]);
    const s = run("status.js", gh).writes[0].body.body;
    assert.match(s, n ? new RegExp(`Security review.*${n} finding\\(s\\)`) : /✅ \*\*Security review.*no findings/);
  });
}
for (const text of ["Two issues were found. The rest looks good.", "Findings: 3. LGTM otherwise.", "High: 2, Medium: 1. Looks good.",
  "Several vulnerabilities; no findings suppressed", "Found a vulnerability. Otherwise looks good."]) {
  test(`count unclear is never clean: ${JSON.stringify(text)}`, () => {
    const gh = { statuses: IMPL, reviews: [review(SEC, text)] };
    refuses(gh, DEVOPS_OFF, /count unclear/);
    assert.strictEqual(run("security-wait.js", gh).writes[0].body.state, "pending");
    assert.match(run("status.js", gh).writes[0].body.body, /⏳ \*\*Security review.*count unclear/);
  });
}
test("inline comments outrank clean wording in all three scripts", () => {
  const gh = { statuses: IMPL, reviews: [review(SEC, "Looks good overall, see comments")], comments: [inline(SEC)] };
  refuses(gh, DEVOPS_OFF, /Security agent: 1 finding/);
  assert.strictEqual(run("security-wait.js", gh).writes[0].body.state, "failure");
  assert.match(run("status.js", gh).writes[0].body.body, /❌ \*\*Security review/);
});
test("comments carried forward from an earlier commit do not count", () => {
  const gh = { statuses: IMPL, reviews: [review(SEC, "No issues identified")], comments: [inline(SEC, PREV)] };
  merges(gh, DEVOPS_OFF);
  assert.strictEqual(run("security-wait.js", gh).writes[0].body.state, "success");
  assert.match(run("status.js", gh).writes[0].body.body, /✅ \*\*Security review/);
});
test("the clean verdict posted as an issue comment still clears", () => {
  const c = { user: { login: SEC }, body: "No issues identified.", created_at: "2026-12-02T01:00:00Z" };
  assert.strictEqual(run("security-wait.js", { issueComments: [c] }).writes[0].body.state, "success");
});
test("countFindings is identical in the three scripts", () => {
  const [a, b, c] = ["merge.js", "security-wait.js", "status.js"].map((f) => {
    const m = fs.readFileSync(path.join(SCRIPTS, f), "utf8").match(/function countFindings[\s\S]*?\n}\n/);
    assert(m, `${f} has no countFindings`); return m[0];
  });
  assert.strictEqual(a, b); assert.strictEqual(b, c);
});

// ── status.js: the summary claims only what ran ──────────────────────────────
function verdict(gh, env = {}) {
  const w = run("status.js", gh, { POST_VERDICT_REVIEW: "true", ...env }).writes;
  const posted = w.find((x) => x.path.endsWith("/reviews"));
  assert(posted, "no verdict review posted");
  return { line: posted.body.body.split("\n").find((l) => l.startsWith("**Overall")), body: w.find((x) => x.method === "PATCH").body.body };
}
test("neither agent ran: both are listed as having no result", () => {
  const { line } = verdict({ statuses: IMPL });
  assert.match(line, /Passed: Build\. No result: Security Agent, DevOps Agent\./);
});
test("DevOps on but silent: pending, and Security is not called cleared", () => {
  const { line, body } = verdict({ statuses: IMPL }, { DEVOPS_CHECK: NEW });
  assert.match(line, /⏳.*Passed: Build\. No result: Security Agent, DevOps Agent\./);
  assert.match(body, /Overall: \*\*pending\*\*/);
});
test("a DevOps pass on an earlier commit is not shown for the head", () => {
  const { line, body } = verdict({ statuses: IMPL, prevStatuses: { [NEW]: "success" } }, { DEVOPS_CHECK: NEW });
  assert.match(line, /No result: .*DevOps Agent/);
  assert.match(body, /DevOps review \(AWS DevOps Agent\):\*\* _not run_/);
});
test("both agents passed: both are named", () => {
  const { line } = verdict({ statuses: { ...IMPL, "dark-factory/security": "success", [NEW]: "success" } }, { DEVOPS_CHECK: NEW });
  assert.match(line, /✅.*Passed: Build, Security Agent, DevOps Agent\./);
  assert.doesNotMatch(line, /No result/);
});
test("a DevOps block is a failure", () => {
  assert.match(verdict({ statuses: { ...IMPL, [NEW]: "failure" } }, { DEVOPS_CHECK: NEW }).line, /❌.*DevOps/);
});
test("DevOps inline comments on a passing check are called out", () => {
  assert.match(verdict({ statuses: { ...IMPL, [NEW]: "success" }, comments: [inline(DEV)] }, { DEVOPS_CHECK: NEW }).line, /left 1 inline comment/);
});

// ── Charts: values.example.yaml reaches the merge step at both scopes ────────
const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "df-test-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
function render(ex, edit) {
  const dir = path.join(ROOT, "examples", ex), values = path.join(tmp, `${ex}.yaml`);
  fs.writeFileSync(values, edit(fs.readFileSync(path.join(dir, "values.example.yaml"), "utf8")));
  const p = spawnSync("helm", ["template", "t", dir, "-f", path.join(dir, "defaults.yaml"), "-f", values], { encoding: "utf8", maxBuffer: 1 << 26 });
  assert.strictEqual(p.status, 0, p.stderr || String(p.error));
  const envOf = (tmpl) => {
    const doc = p.stdout.split(/^---$/m).find((d) => tmpl.test(d) && /kind: WorkflowTemplate/.test(d));
    assert(doc, `no template ${tmpl}`);
    return Object.fromEntries([...doc.matchAll(/- name: (DEVOPS_CHECK|REQUIRE_DEVOPS|REQUIRE_SECURITY|SECURITY_CHECK|GATE_MODE)\n\s+value: "(.*)"/g)].map((m) => [m[1], m[2]]));
  };
  return { out: p.stdout, merge: envOf(/^  name: df-merge-teardown$/m), run: envOf(/^  name: df-run(-\w+)?$/m) };
}
// Flip a switch wherever values.example.yaml shows it, which must be at both scopes.
const flip = (key, from, to) => (t) => {
  let blocks = 0;
  const out = t.replace(new RegExp(`(^ *${key}:\\n\\s+enabled: )${from}`, "gm"), (_, a) => (blocks++, a + to));
  assert.strictEqual(blocks, 2, `values.example.yaml must show ${key}.enabled at both scopes`);
  return out;
};
const devopsOn = flip("devopsAgent", false, true), securityOn = flip("securityAgent", false, true), reviewOff = flip("review", true, false);
const OFF = { REQUIRE_DEVOPS: "false", REQUIRE_SECURITY: "false" };
for (const ex of ["dark-factory-kata", "dark-factory-lambda", "dark-factory-nitro", "dark-factory-agentcore"]) {
  test(`${ex}: off by default, so a PR with no agent results merges`, () => {
    const { merge } = render(ex, (t) => t);
    assert.deepStrictEqual(merge, OFF);
    merges({ statuses: IMPL }, merge);
  });
  test(`${ex}: DevOps on, a missing or blocking check refuses`, () => {
    const { merge, run: r } = render(ex, devopsOn);
    assert.deepStrictEqual(merge, { ...OFF, DEVOPS_CHECK: NEW, REQUIRE_DEVOPS: "true" });
    assert.strictEqual(r.DEVOPS_CHECK, NEW);
    refuses({ statuses: IMPL }, merge, /is not on/);
    refuses({ statuses: { ...IMPL, [NEW]: "failure" } }, merge, /=failure/);
    merges({ statuses: { ...IMPL, [NEW]: "success" } }, merge);
  });
  test(`${ex}: Security on, a missing status refuses`, () => {
    const { merge, out } = render(ex, securityOn);
    assert.deepStrictEqual(merge, { ...OFF, REQUIRE_SECURITY: "true", SECURITY_CHECK: "" });
    assert.doesNotMatch(out, /role-arn: ""/);
    refuses({ statuses: IMPL }, merge, /"dark-factory\/security" is not on/);
    merges({ statuses: { ...IMPL, "dark-factory/security": "success" } }, merge);
  });
  test(`${ex}: review.enabled false drops both requirements`, () => {
    const { merge } = render(ex, (t) => reviewOff(securityOn(devopsOn(t))));
    assert.deepStrictEqual(merge, OFF);
    merges({ statuses: IMPL }, merge);
  });
  test(`${ex}: label mode reads the coder's status`, () => {
    const { merge, run: r } = render(ex, (t) => devopsOn(t).replace(/gate: check/g, "gate: label"));
    assert.deepStrictEqual(merge, { ...OFF, DEVOPS_CHECK: "", REQUIRE_DEVOPS: "true" });
    assert.strictEqual(r.GATE_MODE, "label");
    merges({ statuses: IMPL }, merge);
  });
}

console.log(`${count - failed}/${count} passed`);
process.exit(failed ? 1 : 0);
