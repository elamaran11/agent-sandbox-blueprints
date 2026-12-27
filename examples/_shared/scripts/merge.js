// merge.js — merge a human-approved Dark Factory PR, but ONLY if it is green.
// Runs in the df-merge-teardown workflow (fired by an approved PR review). The
// approval is the human gate; this adds a safety check that every dark-factory/*
// commit status on the PR head succeeded, so a stray approval on a red PR can't
// merge. The agent never self-merges — this path only runs on a human approval
// event routed by the Sensor.
//
// Env: GH_TOKEN, REPO (owner/name), PR (number).
//   DEVOPS_CHECK   (optional) the real AWS DevOps Agent check-run name/context to
//                  require green in check-mode (e.g. aws-devops-agent/code-change-risk-analysis).
//                  Satisfied by EITHER a commit status OR a check-run of that name.
//                  When set and REQUIRE_DEVOPS is true, a missing check refuses the
//                  merge. Leave it empty in label mode, where the coder's
//                  dark-factory/devops status is read instead.
//   REQUIRE_DEVOPS "true"|"false" — whether DevOps clearance is required to merge
//                  (false in security-only mode). Default true.
//   SECURITY_CHECK (optional) the real AWS Security Agent GitHub App check-run
//                  name/context (e.g. aws-security-agent/code-review). When set +
//                  REQUIRE_SECURITY, a Security Agent BLOCK/failure blocks the merge.
//                  Satisfied by EITHER a commit status OR a check-run of that name.
//   REQUIRE_SECURITY "true"|"false" — true when the Security Agent gate runs. A missing
//                  dark-factory/security (or SECURITY_CHECK, if set) then refuses the
//                  merge. Default false. A dark-factory/security status that is present
//                  must be green either way.
const https = require("https");
const { GH_TOKEN, REPO, PR } = process.env;
const DEVOPS_CHECK = process.env.DEVOPS_CHECK || "";
const REQUIRE_DEVOPS = (process.env.REQUIRE_DEVOPS || "true").toLowerCase() !== "false";
const SECURITY_CHECK = process.env.SECURITY_CHECK || "";
const REQUIRE_SECURITY = (process.env.REQUIRE_SECURITY || "false").toLowerCase() === "true";
const H = { "User-Agent": "dark-factory-merge", Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json" };

function api(method, path, body) {
  const data = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: "api.github.com", method, path, headers: { ...H, ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) } },
      (r) => { let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => {
        if (r.statusCode >= 200 && r.statusCode < 300) resolve(b ? JSON.parse(b) : {});
        else reject(Object.assign(new Error(`${method} ${path} -> ${r.statusCode}: ${b.slice(0, 200)}`), { statusCode: r.statusCode }));
      }); });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

// Which checks must be green before we merge. The df-run steps post COMMIT STATUSES
// (dark-factory/*); the REAL AWS DevOps Agent posts a CHECK-RUN (Checks API) named
// DEVOPS_CHECK. We read BOTH surfaces and require each listed check to be success.
// holdout/security are advisory in v1 (post success unless blocking on), but we
// still require them to be *success*, not failure/error.
const REQUIRED = ["dark-factory/implementation", "dark-factory/holdout", "dark-factory/security"];
if (REQUIRE_DEVOPS) REQUIRED.push(DEVOPS_CHECK || "dark-factory/devops");
// The real AWS Security Agent GitHub App posts its own check — require it green
// too (when enabled) so a Security BLOCK can't be merged past. This is in ADDITION
// to our advisory dark-factory/security (headless path); both run.
if (REQUIRE_SECURITY && SECURITY_CHECK) REQUIRED.push(SECURITY_CHECK);

// Map GitHub check-run conclusion → status-style state.
const concToState = (c) => ({ success: "success", neutral: "success", skipped: "success",
  failure: "failure", timed_out: "failure", cancelled: "failure", action_required: "failure" }[c] || "pending");

// How many problems an agent bot reported: its declared count, else its inline
// comments, else "unclear" if it reports some without a readable count, else 0 if it
// says it is clean, else null (no verdict in this text). A non-zero count of findings,
// issues or vulnerabilities always outranks clean wording such as "looks good".
// Per-severity counts are summed, so "0 high ... and 2 medium ..." is 2, not 0.
// Keep this function identical in merge.js, security-wait.js and status.js: each
// script is mounted on its own, so they cannot share a module.
function countFindings(text, inline) {
  const t = (text || "").toLowerCase().replace(/[*_`[\]]/g, "");
  // The lookaheads skip coverage wording: "top 10 vulnerabilities", "8 issue types".
  const noun = "(?:findings?|issues?|vulnerabilit(?:y|ies))\\b(?! (?:categor|class|type))";
  const words = "[ \\t]+(?:(?!(?:no|zero|without|files?|lines?)\\b)[a-z-]+,?[ \\t]+){0,4}";
  const severity = "(?:critical|high|medium|low|informational)";
  const nums = (re) => [...t.matchAll(new RegExp(re, "gm"))].map((m) => parseInt(m[1], 10));
  const totals = nums(`(?<!top )\\b(\\d+)\\+?${words}${noun}`);
  const bySeverity = new RegExp(noun).test(t)
    ? nums(`\\b(\\d+)[ \\t]+${severity}(?=-severity|[ \\t]*(?:$|[,;.:)|]|and\\b|or\\b|severity|${noun}))`) : [];
  const declared = Math.max(0, ...totals, bySeverity.reduce((a, b) => a + b, 0));
  if (declared > 0) return declared;
  if (inline > 0) return inline;
  const some = "(?:one|two|three|four|five|six|seven|eight|nine|ten|several|multiple|many|some|few|(?:found|identified|detected) an?)";
  if (new RegExp(`\\b${some}${words}${noun}|\\b(?:${noun}|${severity})[ \\t]*[:=(][ \\t]*0*[1-9]`).test(t)) return "unclear";
  const clean = /no (issues identified|findings(?! (were )?suppressed)|security issues)|no issues were|looks good|lgtm/.test(t);
  return clean || totals.length || bySeverity.length ? 0 : null;
}

async function main() {
  const pr = await api("GET", `/repos/${REPO}/pulls/${PR}`);
  if (pr.state !== "open") { console.log(`[df-merge] PR #${PR} is ${pr.state}, not open — nothing to merge`); return; }
  const sha = pr.head.sha;
  // Read commit statuses AND check-runs (the DevOps Agent uses the Checks API).
  const st = await api("GET", `/repos/${REPO}/commits/${sha}/status?per_page=100`);
  const by = {};
  for (const s of st.statuses || []) if (!by[s.context]) by[s.context] = s.state;
  try {
    const cr = await api("GET", `/repos/${REPO}/commits/${sha}/check-runs?per_page=100`);
    for (const c of cr.check_runs || []) {
      const state = c.status === "completed" ? concToState(c.conclusion) : "pending";
      // Prefer a completed check-run's verdict; don't overwrite an existing success.
      if (!by[c.name] || by[c.name] === "pending") by[c.name] = state;
    }
  } catch (e) { console.log(`[df-merge] check-runs read skipped: ${e.message}`); }
  const notGreen = REQUIRED.filter((c) => by[c] && by[c] !== "success");
  const missing = REQUIRED.filter((c) => !by[c]);
  if (notGreen.length) { console.error(`[df-merge] refusing to merge — not green: ${notGreen.map((c) => `${c}=${by[c]}`).join(", ")}`); process.exit(1); }
  // A gate that is off posts nothing, so a missing status is normally only logged. When
  // an agent's gate runs, its absence means no review happened, not that none was wanted.
  const awaited = [];
  if (REQUIRE_DEVOPS && DEVOPS_CHECK) awaited.push(["DevOps", DEVOPS_CHECK, "devopsAgent.checkRunName"]);
  if (REQUIRE_SECURITY) awaited.push(["Security", "dark-factory/security", ""]);
  if (REQUIRE_SECURITY && SECURITY_CHECK) awaited.push(["Security", SECURITY_CHECK, "securityAgent.app.checkRunName"]);
  const absent = awaited.filter(([, check]) => missing.includes(check));
  for (const [agent, check, key] of absent) {
    console.error(`[df-merge] refusing to merge — the AWS ${agent} Agent check "${check}" is not on ${sha.slice(0, 7)}. ` +
      `If the review is still running, approve again once it reports.` +
      (key ? ` If the PR shows the check under another name, set ${key} to that name (top level and under dark-factory-shared).` : ""));
  }
  if (absent.length) process.exit(1);
  if (missing.length) console.log(`[df-merge] note: checks not present (treated as skipped): ${missing.join(", ")}`);

  // SOURCE-OF-TRUTH GATE: the REAL AWS agent bots review the PR directly and can
  // catch findings the headless dark-factory/* scan misses (observed: a wildcard-ARN
  // IAM policy flagged by aws-security-agent[bot] while the headless status said
  // "no findings"). So — regardless of the commit statuses above — refuse to merge
  // if the Security or DevOps agent BOT posted findings (a review body reporting
  // "N finding(s)" or change-requesting inline review comments).
  try {
    const allReviews = (await api("GET", `/repos/${REPO}/pulls/${PR}/reviews?per_page=100`)) || [];
    const allComments = (await api("GET", `/repos/${REPO}/pulls/${PR}/comments?per_page=100`)) || [];
    // CRITICAL: only count findings on the CURRENT head sha. A fix round pushes a NEW
    // commit and the agents re-review it (posting fresh commit STATUSES, already checked
    // green above); their earlier REVIEW bodies/inline comments remain attached to the
    // OLD (superseded) sha. Without this filter merge.js counts those stale first-round
    // findings and refuses to merge every PR that was ever fixed — observed on PR #136:
    // security/devops reviews on sha 3b11b497 (round 1) blocked a merge whose head
    // 8089fa0a (fix round) was fully green. Match reviews by commit_id and inline
    // comments by original_commit_id/commit_id to the head sha.
    // A review counts only if it was submitted against the current head. An inline
    // comment counts only if it was ORIGINALLY filed against the current head
    // (original_commit_id) — GitHub auto-advances an inline comment's commit_id to the
    // latest head when the line still exists, so round-1 comments reappear with
    // commit_id==head; original_commit_id preserves the sha they were truly filed on.
    // Matching on original_commit_id excludes those carried-forward round-1 findings.
    const reviews = allReviews.filter((r) => r.commit_id === sha);
    const comments = allComments.filter((c) => (c.original_commit_id || c.commit_id) === sha);
    const isSecBot = (l) => /aws-security-agent/i.test(l || "") && /\[bot\]/i.test(l || "");
    const isDevBot = (l) => /aws-devops-agent/i.test(l || "") && /\[bot\]/i.test(l || "");
    const botFindings = (pred) => {
      const rv = reviews.filter((r) => pred((r.user || {}).login)).slice(-1)[0];
      const inline = comments.filter((c) => pred((c.user || {}).login)).length;
      return countFindings(rv && rv.body, inline) || 0;
    };
    const secN = botFindings(isSecBot), devN = botFindings(isDevBot);
    const parts = [["Security", secN], ["DevOps", devN]].filter(([, n]) => n)
      .map(([agent, n]) => `${agent} agent: ${n === "unclear" ? "reports problems, count unclear" : `${n} finding(s)`}`);
    if (parts.length) {
      console.error(`[df-merge] refusing to merge — AWS agent bot flagged findings (${parts.join("; ")}). Address them and re-approve.`);
      process.exit(1);
    }
  } catch (e) { console.log(`[df-merge] agent-bot findings check skipped (non-fatal): ${e.message.slice(0, 120)}`); }

  console.log(`[df-merge] PR #${PR} green + human-approved — merging (squash)`);
  await api("PUT", `/repos/${REPO}/pulls/${PR}/merge`, {
    merge_method: "squash",
    commit_title: `${pr.title} (#${PR})`,
    commit_message: `Merged by Dark Factory after human approval. Autonomously implemented. Checks green: ${REQUIRED.filter((c) => by[c]).join(", ") || "none reported"}.`,
  });
  console.log(`[df-merge] PR #${PR} merged.`);
  // Best-effort: delete the coder branch now that it's merged.
  try { await api("DELETE", `/repos/${REPO}/git/refs/heads/${pr.head.ref}`); console.log(`[df-merge] deleted branch ${pr.head.ref}`); }
  catch (e) { console.log(`[df-merge] branch delete skipped: ${e.message}`); }
}

main().catch((e) => { console.error(`[df-merge] failed: ${e.message}`); process.exit(1); });
