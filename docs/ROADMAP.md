# Roadmap and known limitations

This is a **blueprint**: it demonstrates the pattern end to end with the fewest moving
parts. It is not a hardened product. Here is what that honestly means.

## Known limitations

### No real backpressure
Concurrency is bounded only by node capacity (Kata and Nitro Sandbox NodePool limits; the
coder claims skip the warm pool, see #9) or AWS MicroVM quotas (Lambda). There is a per-issue mutex preventing duplicate runs of the same issue, but
nothing across issues: label 50 issues and you get 50 workflows, with the excess waiting
for a free sandbox rather than being queued fairly.

**What production needs:** an Argo `semaphore` (ConfigMap-backed) to admit *N* and hold
the rest in a real FIFO, keyed per repo/team for fairness, plus workflow `priority`.

### Single-tenant
One namespace, one workflow ServiceAccount, one warm pool, no per-team quotas or
isolation. Fine for one team demonstrating the pattern; not multi-tenant.

### One repository, one token
A single fine-grained PAT. At scale this becomes the bottleneck and the risk: one shared
rate limit across every agent and gate, and no per-repo authorization.

**What production needs:** a **GitHub App** — per-installation tokens, per-repository
permissions, independent rate limits. The manifests only require a usable `token`, so
this is a credential swap, not a pipeline change.

### External review agents are not reproducible
The AWS reviewers need GitHub App registration and a repo connection in each service.
The chart cannot supply those. By default, the workflow waits for both Apps even if
neither is installed. See [MANUAL-STEPS §5](MANUAL-STEPS.md#5-set-up-the-review-agents-step-by-step).
The default gate set (hidden-scenario holdout + deploy test) works for everyone, but it
is a weaker signal than a real security review.

### Lambda MicroVM is pre-GA
Expect API changes. Resume-from-suspend is intermittently flaky and occasionally
terminates the VM; the substrate handles this by recreating, which costs a cold start.
Do not build a product on this substrate yet.

### Kata has no true suspend/resume
`Sandbox.operatingMode: Suspended` deletes the pod and retains the volume — a **cold
restart with files intact**, the same model Coder and Gitpod use for Kubernetes
workspaces. It is *not* VM hibernation; in-memory state is lost. Upstream Kata work on
real save/restore is in progress. Only Lambda MicroVM offers warm suspend/resume here.

### Nitro Sandbox is a private preview
EKS Pod Isolation needs an account enabled for the preview, and its names, annotations
and limits can change before launch: earlier preview images booted only one or four
microVMs per node while advertising 20 slots, where today's boots all 20.
`confidential-sandbox` needs a Cedar policy envelope from a preview-only tool, so the
blueprint only uses `isolated-sandbox`.

### Firecracker cannot run this agent
No `virtio-fs`, so no volume sharing, and the agent needs a workspace. `kata-fc` is
installed and usable for stateless workloads, but not for the Dark Factory pipeline.

## Natural next steps

| Idea | Why it matters |
|---|---|
| Argo `semaphore` + per-repo keys | Turns implicit pool-starvation into real, fair, observable queuing |
| GitHub App auth | The unlock for many repositories |
| In-workflow retry for MicroVM resume | A single flaky resume currently ends that round; retry would self-heal in place |
| Pluggable gate interface | Let people drop in their own reviewers instead of hardcoded ones |
| Long-lived workspaces (remote IDE) | The Kata substrate + a persistent volume is most of a Coder/Gitpod-style dev environment; `code-server` in the sandbox is a small step |
| GPU sandboxes | `kata-qemu` + VFIO on a nested-virt GPU family, for agents that need inference locally |
| Cost reporting per run | Attribute Bedrock tokens + compute minutes to a PR, so the economics are visible |
| AgentCore Runtime Instances (ACRI) and V2 in ACK | Ask `aws-controllers-k8s/bedrockagentcorecontrol-controller` maintainers to bump the SDK model so `CapacityProvider`, `capacityProviderConfiguration`, and `platformVersion` are declarative. ACRI remains blocked on that SDK model; `task agentcore-v2` sets V2 after ACK creates the ordinary runtime. |
| Gate WorkflowTemplate `templateRef` deduplication | Gate templates are copy-pasted across four WorkflowTemplates; `templateRef` dedup pending. Keep existing Kata, Lambda and Nitro templates stable until this is done separately. |

## Non-goals

Kept out on purpose, because they obscure the pattern:

- Multi-cluster / hub-spoke fleet management
- A large addon catalog (service mesh, portals, alternative gateways)
- Production hardening: HA NAT, private-only endpoints, org SCPs, audit pipelines

---

## Known gaps (as of the first verified end-to-end runs)

Everything below is **known and deliberate to defer**, not undiscovered. Kata and Lambda
have produced reviewed, mergeable PRs with both AWS review agents gating.
These are the edges you will hit next.

### 1. No public webhook — runs are submitted directly

**Impact:** the "label a GitHub issue and walk away" experience is not live. Every run
in this repo was started by submitting a `Workflow` directly (see
[MANUAL-STEPS §2](MANUAL-STEPS.md), Option B).

**Why:** the EventSource needs a public address. Two things do not work as they appear:
`spec.service.type: LoadBalancer` on an EventSource is ignored by the Argo Events
controller (it always creates a ClusterIP), and a plain `LoadBalancer` Service does not
get an NLB on EKS 1.36 — in-tree cloud LoadBalancer support is gone, so it sits at
`EnsuringLoadBalancer` forever.

**Fix:** install the **AWS Load Balancer Controller** as a platform addon. The
`dark-factory-webhook` Service is already in the chart and will resolve once it exists.

### 2. Security Agent setup is manual

The chart includes `bootstrap-agentspace.sh` but has no Job that runs it. The PR gate
reads the GitHub bot's review and comments. It does not need a Secret with space IDs.
Set up the GitHub integration, connect the repo to a Security Agent Space with code
review enabled, and turn on **Code review comments** ([MANUAL-STEPS §5d](MANUAL-STEPS.md#5d-enable-the-security-agent)).

### 3. `deploy-test` runs despite `enabled: false`

It is defaulted off in all five values trees (the blueprint ships no deploy-test image
and Terraform creates no ECR repo for one), yet it executed on a run and posted
`dark-factory/deploy-test`. Harmless when it passes; misleading when it fails. **Root
cause not established** — do not assume the flag works.

### 4. Unexplained `Failed` phase after review waits

A review DAG task exists only when `review.enabled` and that agent's own flag
(`devopsAgent.enabled` or `securityAgent.enabled`) are both true. When an enabled agent's
App does not report, its script waits out the timeout (15 minutes by default) and exits
0. `devops-gate` writes nothing to the PR. `dark-factory/security` stays `pending`, which
blocks the merge workflow on approval.

The workflow can report `Failed` after a good PR, as an AgentCore run did in early
October 2026. **Root cause not established.** Argo sets the `devops-gate` node deadline
to `devopsAgent.waitSeconds + 60` seconds and the `security-agent` node deadline to
`securityAgent.pollTimeoutSeconds + 300` seconds. Whether pod start time can push the
DevOps node past its deadline was not tested. On 2026-11-06 the gate pods of two
AgentCore runs exited 0 after about 15 minutes.

Leave each agent's flag off, at the top level and under `dark-factory-shared`, until its
App is installed. A workflow's phase is not a PR verdict: check the PR head's
implementation and gate statuses separately.

### 5. MicrovmImage names are scoped per cluster to avoid collisions

A `MicrovmImage` is account-scoped and the pre-GA `lambdamicrovms` ACK controller
**ignores adoption annotations** — it always calls `CreateMicrovmImage`, so an existing
name fails permanently with `ConflictException`. Worked around by keying the image,
bucket and roles to the cluster name. Revisit when the controller supports adoption, or
goes GA under Managed ACK.

### 6. The shared and example values trees duplicate common settings

`examples/_shared/values.yaml` plus a `defaults.yaml` per example, because a subchart's
values are invisible to parent templates. AgentCore has separate substrate-only keys;
CI compares the common fields across all four defaults, and `task lint:deps` checks
the vendored shared chart. But
the real fix is moving each example's WorkflowTemplate into the shared subchart behind a
`substrate` value so there is one tree. The same split is why `task demo` must `--set`
every value at **both** scopes.

### 7. Values carry unused upstream keys

The trees were extracted wholesale from OAP and still contain keys this blueprint never
reads. They are harmless but make the surface look larger than it is.

### 8. Comment → `df-iterate` auto-trigger fails in the Sensor

Labelling an issue triggers a run end to end, including AgentCore issue #13 → PR #14.
Commenting on that PR at 2026-10-06 21:56:19 UTC did **not** trigger `df-iterate`:
the Sensor received the `issue_comment` event (ID
`4d30d56c17c1496693d13daa0090418a`) and discarded it:

```
expr filter error (Cannot transition token types from
VARIABLE [body_comment_body] to VARIABLE [matches])
```

A filter that errors drops the event, so `submit-df-iterate` never fires.

**Do not fix this here in isolation.** The expression is byte-identical to OAP's
reference implementation, so a local change would fork a bug fix away from the
reference. Ruled out already: stale logs (a fresh pod reproduces it), stale JetStream
consumers (the Sensor was recreated), a drifted vendored subchart (source and `.tgz`
match), and the webhook not arriving. Removing the `matches` clause also did **not**
fix it.

**Likeliest cause:** the argo-events version. This blueprint pins `2.4.15`; expr-lang's
handling of `matches` changed across releases, so compare with the version OAP's hub
runs. Note that pre-fix deliveries replay from JetStream and log the same error, which
makes stale and live failures indistinguishable — separate them by event ID:

```bash
kubectl logs -n argo-events -l sensor-name=dark-factory --tail=200 \
  | grep -o 'Event \[ID .[a-f0-9]*.' | sort | uniq -c
```

**Workaround (proven):** submit `df-iterate` directly with the finding as
`comment-body`. That is how PR #149 went from DevOps-Agent-blocked to approved.

For AgentCore, workflow `df-iterate-6026182660` submitted
`df-run-agentcore-13-i1`, which Succeeded on a new head with implementation and
holdout statuses green. This proves the base64 fix-round
path, **not** the automatic webhook trigger or the plain `iterateNote` fallback.

### 9. A claim that injects env never uses the warm pool

Every Dark Factory claim injects env (the issue number, the repo, the revision note), and
agent-sandbox skips warm-pool adoption for any claim with env or volume claim templates:
it boots a fresh sandbox from the template and leaves the spares idle. That is in the
vendored v0.5.1 controller (`sandboxclaim_controller.go`: "If len(claim.Spec.Env) > 0 ...
the controller immediately bypasses the warm pool queue") and was measured on v0.5.4,
where the new Sandbox carries `agents.x-k8s.io/launch-type: cold`. It applies to Kata and
Nitro alike. The spare still pays off by keeping a node up with the image cached, but a
claim is a pod start, not an instant bind. Where these docs call a Kata claim "instant",
read it as a pod start on a node that is already up.

### 10. agent-sandbox's default NetworkPolicy blocks Bifrost where policy is enforced

agent-sandbox attaches a NetworkPolicy to every SandboxTemplate. Without an explicit
`networkPolicy` it allows the public internet only, which drops traffic to Bifrost's
ClusterIP, and it rewrites the pod's DNS to `8.8.8.8` and `1.1.1.1`. This cluster's
VPC CNI does not enforce NetworkPolicy by default, so nothing breaks today. Turn
enforcement on and the Kata coder loses its LLM gateway. The Nitro coder template sets an
explicit egress list (cluster DNS, Bifrost, public internet) and was verified with
enforcement on; the Kata template would need the same before enforcement is enabled.
