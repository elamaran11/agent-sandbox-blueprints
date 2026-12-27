# Agent Sandbox Blueprints — Implementation Plan

> **Status:** All four substrates are on `main`: Kata, Lambda MicroVM, Nitro Sandbox and
> AgentCore Runtime. They were not all verified together. The August 2026 deployment
> covered **Kata and Lambda MicroVM only**; Nitro Sandbox and AgentCore were added and
> measured later, each with a narrower scope. §12 says what has run for each and what is
> still open.

## 1. Goal

A **single-cluster, opinionated, minimal blueprint** that demonstrates the **Dark Factory** autonomous-coding pattern on **four sandbox substrates**:

- **Kata micro-VM** (hardware-isolated pods on nested-virt nodes)
- **AWS Lambda MicroVM** (serverless Firecracker VMs, pre-GA)
- **Nitro Sandbox** (EKS Pod Isolation: one microVM per pod on EKS Auto Mode nodes, private preview)
- **Amazon Bedrock AgentCore Runtime** (managed microVM compute, one disposable session per coding round)

…reproducing the same end-to-end result as the Open Agentic Platform (OAP) with a fraction of its surface area, so someone can `git clone` → run one command → watch a GitHub issue become a reviewed, merged PR.

**Why:** OAP is a full platform (multi-cluster fleet, hub/spoke, ~12 addons, KubeVela/OAM, Crossplane, Backstage, Cognito, LiteLLM). That breadth is the point *there*, but it buries the pattern people actually want to see. This repo is the opposite: **one cluster, the fewest moving parts that still produce the same outcome.**

### Non-goals (deliberately out of scope)
- Multi-cluster / hub-spoke / fleet management
- The OAP addon catalog beyond what Dark Factory needs (no LiteLLM, Cognito, Backstage, agent-gateway, OAM/KubeVela, Crossplane)
- Production hardening (this is a blueprint, not a product)
- Touching the existing OAP Dark Factory PR — **that work stays exactly as-is**; this repo *extracts and simplifies* from it

---

## 2. Design principles

1. **One cluster, one ArgoCD, one command.** `task up` gets you a working cluster; `task kata` / `task lambda` / `task nitro` / `task agentcore` add a substrate.
2. **Terraform for what must exist before Kubernetes; GitOps for everything inside it.** Clean seam, no ambiguity about "where does this live."
3. **Managed capabilities wherever they exist** (Managed ACK, Managed KRO); self-managed **only where forced** (see §5).
4. **Each folder stands alone.** Deploy any substrate without the others. No hidden coupling. (Nitro Sandbox also needs `enable_auto_mode = true` in Terraform.)
5. **Everything gated, nothing surprising.** Each substrate is an opt-in task; a fresh clone does nothing expensive until you ask.
6. **No secrets in git**, and `.gitignore` the traps (see §6, the 766 MB lesson).
7. **Document the gotchas, not just the happy path.** The troubleshooting doc is the highest-value artifact for adopters.

---

## 3. Repo structure

The layout on `main`, trimmed to the parts that matter:

```
agent-sandbox-blueprints/
├── README.md                        # hero: what/why, architecture diagram, quickstart
├── Taskfile.yml                     # task up | kata | lambda | nitro | agentcore | demo-<substrate> | lint | down
├── .gitignore                       # .terraform/, *.tfstate, node_modules (the 766MB trap)
├── .github/workflows/ci.yml         # static checks only: no AWS, nothing deployed
├── scripts/check-values-sync.sh     # the examples' shared values must not drift
├── LICENSE / CONTRIBUTING.md / SECURITY.md
│
├── docs/
│   ├── ARCHITECTURE.md              # the three layers: infra → substrate → pipeline
│   ├── SUBSTRATES.md                # all four substrates: compare, measured runs, when to pick which
│   ├── DIAGRAMS.md                  # mermaid (routing, substrates, lifecycle sequences)
│   ├── PREREQUISITES.md             # accounts, quotas, region, GitHub setup, cost note
│   ├── MANUAL-STEPS.md              # what is not automated, and why
│   ├── TROUBLESHOOTING.md           # every gotcha we hit, with the fix
│   └── ROADMAP.md                   # limitations and known gaps
│
├── infrastructure/
│   ├── terraform/                   # cluster + things that precede K8s
│   │   ├── vpc.tf  eks.tf  iam.tf  ecr.tf  karpenter.tf  lbc.tf  secrets.tf  argocd.tf
│   │   ├── capabilities.tf          # Managed ArgoCD + Managed ACK + Managed KRO
│   │   ├── auto-mode.tf             # EKS Auto Mode access for Nitro Sandbox (off by default)
│   │   ├── agentcore.tf             # security group for AgentCore VPC mode (off by default)
│   │   └── example.tfvars           # COMMITTED template; real terraform.tfvars is gitignored
│   └── gitops/                      # everything in-cluster, via ArgoCD
│       ├── bootstrap/               # root Application
│       ├── values.example.yaml      # COMMITTED template; copy → values.yaml (gitignored)
│       └── platform/                # app-of-apps chart, one values-gated Application per addon:
│                                    #   agent-sandbox, karpenter, external-secrets, AWS LBC,
│                                    #   argo-workflows, argo-events, bifrost (on by default);
│                                    #   otel-collector, langfuse (off by default)
│
├── kata/                            # ── substrate A ──
│   ├── bootstrap/                   # ArgoCD Applications applied by `task kata`
│   ├── nodepools/                   # 4 Karpenter pools (nested-virt and bare metal)
│   ├── kata-deploy/  kata-deploy-fc/  # runtime installer + readiness, qemu/clh and fc
│   ├── runtimeclasses/              # kata-clh | kata-qemu | kata-fc
│   └── sandbox-templates/           # SandboxTemplate + SandboxWarmPool for the coder
│
├── lambda-microvm/                  # ── substrate B ──
│   ├── bootstrap/                   # self-managed lambdamicrovms ACK controller + substrate
│   ├── image/                       # hook-server + Dockerfile + artifact publish script
│   └── templates/                   # iam/, kro-rgd/ (MicrovmSandbox), shim-bridge/
│
├── nitro-sandbox/                   # ── substrate C (private preview) ──
│   ├── bootstrap/                   # ArgoCD Applications applied by `task nitro`
│   ├── nodepools/                   # Auto Mode NodePool
│   ├── runtimeclasses/              # isolated-sandbox | confidential-sandbox
│   ├── sandbox-templates/           # SandboxTemplate + SandboxWarmPool for the coder
│   └── samples/                     # six standalone samples
│
├── agentcore/                       # ── substrate D ──
│   ├── bootstrap/                   # ArgoCD Application applied by `task agentcore`
│   ├── image/                       # arm64 host (host.js) + Dockerfile + publish script
│   ├── network.sh                   # PUBLIC or VPC network settings
│   └── templates/                   # iam/, kro-rgd/ (AgentCoreSandbox)
│
└── examples/
    ├── _shared/                     # subchart: sensor, gate scripts, holdout, coder image, SECRETS.md
    └── dark-factory-{kata,lambda,nitro,agentcore}/
        ├── values.example.yaml      # ← YOUR knobs: target repo, PAT ref, model, gates
        ├── defaults.yaml            # full values tree, kept in sync with _shared
        ├── templates/               # this substrate's df-run* WorkflowTemplate
        ├── charts/                  # vendored _shared archive
        └── README.md                # walkthrough
```

---

## 4. Provenance — what gets extracted from where

This is the original extraction plan for **Kata and Lambda MicroVM**; its destination
paths are the planned ones, and §3 shows where things landed. `nitro-sandbox/` (#2) and
`agentcore/` (#1) were contributed here directly and were not part of it.

Nothing is written from scratch that already works. Sources:

| Destination | Source | Action |
|---|---|---|
| `infrastructure/terraform/` | `eks-platform-openclaw/terraform` (18 files, ~1.5k lines) | **KEEP** `vpc, eks, iam, ecr, argocd, variables, outputs, versions`. **DROP** `cognito*, litellm, bedrock_guardrail, guardrail-overlay, lambda_presignup, external_dns, efs` (~700 lines of unrelated surface). **NEW** `capabilities.tf`. Karpenter → see §9.3 |
| `infrastructure/gitops/addons/` | OAP `gitops/addons/charts/{bifrost,langfuse,otel-collector}` + agent-sandbox upstream CRDs | Extract as-is, strip fleet/hub-spoke labels; single-cluster appset |
| `kata/` | **`eks-platform-openclaw`** — `gitops/helm/{kata,kata-deploy,kata-deploy-fc,karpenter-nodepools}` (**not** OAP) | Extract as-is. **All 3 VMMs already exist here**: RuntimeClasses `kata-clh`, `kata-qemu`, `kata-fc` (handler `kata-fc-fc`) + a devmapper StorageClass, two kata-deploy releases (qemu/clh and fc), kata-readiness DaemonSets, and **4 Karpenter pools** (`kataNested`, `kataMetal`, `kataFc`, `kataFcMetal`) using `EC2NodeClass.cpuOptions.nestedVirtualization`. Requires **Karpenter ≥ 1.13** + **K8s ≥ 1.36** |
| `kata/` sandbox templates | OAP `gitops/addons/charts/agent-sandbox` (SandboxTemplate, WarmPool, NetworkPolicy) | Extract the sandbox-consumer bits only; node provisioning comes from openclaw's Karpenter pools, **not** OAP's Crossplane MNG |
| `lambda-microvm/` | OAP `gitops/addons/charts/agent-sandbox-lambda` (RGD, pod-identity, bridge, lifecycle) + `examples/dark-factory/coder-microvm` | Extract nearly as-is — this is the most mature/isolated piece |
| `examples/dark-factory-*/` | OAP `gitops/addons/charts/dark-factory` (17 templates, scripts, holdout) | **Split** by substrate: `df-run` → kata example, `df-run-lambda` → lambda example. Keep `df-iterate`, `df-merge-teardown`, sensor, scripts, holdout |
| `docs/SUBSTRATES.md`, `docs/DIAGRAMS.md` | OAP `docs/dark-factory/SUBSTRATE-{BENCHMARK,DIAGRAMS}.md` | Port + refresh for single-cluster |
| coder images | OAP `examples/dark-factory/coder{,-microvm}` | Move to `examples/*/image/` or a shared `images/` |

**Simplification levers** (how we get from OAP-scale to blueprint-scale):
- 1 cluster instead of hub + 2 spokes → deletes the entire fleet/`ApplicationSet`-per-environment layer
- 7 addons on by default (2 more behind flags) instead of ~12
- no Crossplane (Kata nodes come from Karpenter pools instead of a Crossplane-managed node group)
- no KubeVela/OAM, no Backstage, no Cognito/UI
- flatten `gitops/addons/{bootstrap,environments,clusters,charts,default}` → `gitops/{bootstrap,platform}`

---

## 4b. Configuration & secrets model (no values in git)

**Rule: every environment-specific value is passed in at deploy time; nothing real is committed.**

Three layers, each with a committed `*.example.*` template and a gitignored real file:

| Layer | Committed template | You create | Carries |
|---|---|---|---|
| Terraform | `infrastructure/terraform/example.tfvars` | `terraform.tfvars` *(gitignored)* | region, cluster name, account, VPC CIDR, instance types |
| Platform GitOps | `infrastructure/gitops/values.example.yaml` | `values.yaml` *(gitignored)* | which addons on/off, Bifrost flag, substrate flags |
| **Each Dark Factory example** | `examples/dark-factory-{kata,lambda,nitro,agentcore}/values.example.yaml` | `values.yaml` *(gitignored)* | **target GitHub repo/org, PAT secret ref, trigger label, base branch, coder model/engine, review-gate toggles, iteration cap**; Lambda adds artifact S3 URI + region |

**Secrets never touch git — two supported paths:**
1. **Quickstart:** a documented `kubectl create secret generic ...` (GitHub PAT + webhook HMAC), in `examples/_shared/SECRETS.md`.
2. **Recommended:** **External Secrets Operator** pulling from AWS Secrets Manager, so the manifests reference a `SecretStore` and the PAT lives in Secrets Manager. Flag-selectable.

Enforcement: `.gitignore` blocks `terraform.tfvars`, `values.yaml`, `*.tfstate`, `.terraform/`; a `task lint:secrets` check (gitleaks-style grep) runs before commit and in CI.

## 5. Managed vs self-managed (Requirement 4)

| Component | Choice | Rationale |
|---|---|---|
| **ArgoCD** | **EKS Managed ArgoCD capability** ✅ *(your call)* | Matches "managed where possible"; nothing to operate. Prereq documented (capability must be enabled in the account/region) |
| **ACK — iam, s3, eks, bedrockagentcorecontrol** | **Managed ACK capability** | GA controllers, AWS-operated, nothing to run. The AgentCore controller does not expose `platformVersion` yet, so `task agentcore-v2` sets V2 after ACK creates the runtime |
| **KRO** | **Managed KRO capability** | AWS-operated. ⚠️ **Constraint:** Managed KRO's controller only watches the **`kro.run`** API group — the `schema.group` of the `MicrovmSandbox` and `AgentCoreSandbox` RGDs **must** be `kro.run`, or they never leave `Inactive` ("cache sync timeout") |
| **ACK — lambdamicrovms** | **Self-managed** (forced) | `lambdamicrovms` is **pre-GA**; Managed ACK only bundles GA-upstream controllers. This is the *only* controller we run ourselves. When it goes GA: delete the chart, Managed ACK adopts it, **no RGD change needed** |
| **Argo Workflows / Events** | Helm | No managed option |
| **Karpenter** | Terraform + Helm ✅ *(your call: include)* | General workload scaling, and the Kata node pools |
| **Kata nodes** | Karpenter pools (`kata/nodepools`) | `EC2NodeClass` sets `cpuOptions.nestedVirtualization` on AL2023, so no separate managed node group is needed |
| **Nitro Sandbox nodes** | EKS Auto Mode NodePool (`nitro-sandbox/nodepools`) | EKS Pod Isolation runs on Auto Mode nodes. Off unless `enable_auto_mode = true` |
| **AgentCore compute** | AgentCore Runtime | No nodes to run |

---

## 6. Constraints to bake in (the "don't repeat our mistakes" list)

Hard-won on OAP; every one of these belongs in `docs/TROUBLESHOOTING.md`. This list covers
Kata and Lambda MicroVM. The Nitro Sandbox gotchas are in
[SUBSTRATES.md](docs/SUBSTRATES.md#gotchas-the-nitro-substrate-needed-that-kata-does-not),
and the AgentCore ones in [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) and
[agentcore/README.md](agentcore/README.md).

**Kata**
- Requires **nested virtualization** → Karpenter `EC2NodeClass` with `cpuOptions.nestedVirtualization`, AL2023 AMI (**not** Bottlerocket), `c8i`/`m8i`-family instance (exposes VT-x)
- **CLH** (`kata-clh`): default, fast boot, **no GPU passthrough**
- **QEMU** (`kata-qemu`): heavier boot, **GPU via VFIO passthrough** — the only GPU-capable VMM
- **Firecracker** (`kata-fc`): **already fully working in `eks-platform-openclaw`** — RuntimeClass `kata-fc` (handler `kata-fc-fc`), its own `kata-deploy-fc` release + readiness DaemonSet, dedicated `kataFc`/`kataFcMetal` Karpenter pools, and a **devmapper** StorageClass (FC needs devmapper, not overlayfs). Known limits to document: **no virtio-fs volume sharing** and **no device passthrough (no GPU)** — workloads opt in with `runtimeClassName: kata-fc` + the `kata-fc` taint toleration
- Kata has **no VM-level suspend/resume today** (upstream WIP). `Sandbox.operatingMode: Suspended` = **delete pod, retain PVC** → cold restart with files intact (same model as Coder/Gitpod), *not* warm hibernation

**Lambda MicroVM**
- **ARM64 only**; region availability (see §9.1)
- Code artifact is an **S3 zip** — overwriting the *same key* does **not** trigger a rebuild → use **versioned keys** and bump `codeArtifactUri`
- **`HTTP_INGRESS`** connector (`ALL_INGRESS` blocks auth-token minting)
- Read-only rootfs → coder must use **`WORKSPACE=/tmp/workspace`** (this one silently killed runs)
- Outside cluster network → **Bedrock-direct** via exec role (can't reach an in-cluster gateway)
- `/run` hook has a **30 s timeout** → background-spawn the coder, poll GitHub for the PR
- **Suspend sticks only if** `idlePolicy.autoResumeEnabled=false` **and** nothing touches the VM endpoint afterwards (any request auto-resumes it)
- `suspendedDurationSeconds` **max 8 h (28800)** — shorter values auto-terminate the VM before a human returns
- **Resume-from-suspend is intermittently flaky** (pre-GA): plan a **recreate-fallback**
- ACK `Microvm.status.state` is **stale** — never trust it; read `aws lambda-microvms get-microvm --query state`
- **One VM per session/issue** — two owners pointing at one VM caused suspend↔resume flapping until the VM died

**Repo hygiene**
- `.gitignore` **`.terraform/`** — OAP has a **766 MB** committed provider directory under `charts/dark-factory/iam/`. Do not inherit that.
- No PATs/tokens in git; document the secret-creation step explicitly

---

## 7. Phased build (retrofit order)

Each phase ends with a concrete, observable check. "Done when" is the target, not a
claim; §12 records what has actually run. Phases 0–7 are the original plan, and 8–9 were
added with the later substrates.

| Phase | Deliverable | Done when |
|---|---|---|
| **0. Scaffold** | Repo skeleton, `.gitignore`, LICENSE, Taskfile stub, README outline | `git push` — structure reviewable |
| **1. Infrastructure (TF)** | VPC + EKS + IAM + ECR + Managed ACK/KRO + ArgoCD | `kubectl get nodes` returns Ready; capabilities ACTIVE |
| **2. Infrastructure (GitOps)** | Root app + essential addons | All ArgoCD apps `Synced/Healthy` |
| **3. Kata substrate** | Nested-virt Karpenter pools, kata-deploy, 3 RuntimeClasses, SandboxTemplate + warm pool | A pod with `runtimeClassName: kata-clh` runs; `kata-qemu` runs; `kata-fc` per §9.5 |
| **4. Lambda substrate** | Self-managed ACK controller, KRO RGD, image build+publish, shim bridge, IAM | A `Microvm` reaches **RUNNING**; hook-server answers `/ready` |
| **5. Example: Kata** | `df-run` pipeline + sensor + sample issue | Labeled issue → PR → review gates → merge |
| **6. Example: Lambda** | `df-run-lambda` + sensor | Issue → PR → **VM SUSPENDED** → fix round → merge → **VM TERMINATED** |
| **7. Docs + OSS prep** | All docs, diagrams, secret audit, cost estimate, CONTRIBUTING/SECURITY | A stranger can follow the README and reproduce phase 5 & 6 |
| **8. Nitro Sandbox** | Auto Mode NodePool, RuntimeClasses, SandboxTemplate + warm pool, samples; `df-run-nitro` | A coder pod runs under `isolated-sandbox`; labeled issue → PR → review gates → merge |
| **9. AgentCore Runtime** | KRO `AgentCoreSandbox` on Managed ACK, arm64 host image, V2 step; `df-run-agentcore` | Runtime `READY` on V2; labeled issue → PR → fix round → merge, one session per round |

**Estimated shape:** phases 1–2 are mostly deletion (easy); 3 is the riskiest (Firecracker + nested virt); 4 is a near-copy of working code; 5–6 are extraction + splitting; 7 is writing.

---

## 8. Definition of done

- `git clone` → follow README → **every** demo works in a fresh AWS account (given quotas, a GitHub token and, for Nitro Sandbox, preview access)
- All four substrates each deployable **independently**
- Zero secrets in git; zero `.terraform/` bloat
- `docs/SUBSTRATES.md` gives an honest comparison of the four substrates (including where each is *not* suitable)
- `docs/TROUBLESHOOTING.md` covers every §6 gotcha
- Publicly presentable: clear README with architecture diagram, no internal/account-specific values hardcoded

---

## 9. Decisions — RESOLVED

| # | Decision | Outcome |
|---|---|---|
| R1 | **Region** | **Pin `us-west-2`** everywhere (Lambda MicroVM availability); documented as a prerequisite |
| R2 | **ArgoCD** | **EKS Managed ArgoCD capability** — consistent with "managed where possible"; capability-enabled prereq documented |
| R3 | **Karpenter** | **Include** in v1 (general workload scaling). It also provides the nested-virt Kata pools, so the separate node group first planned was not needed |
| R4 | **LLM path** | **Keep Bifrost** as an optional flag (default on), used by Kata and Nitro Sandbox; Lambda and AgentCore call Bedrock directly |
| R5 | **Firecracker** | **RESOLVED — already built.** `eks-platform-openclaw` has the complete 3-VMM setup (RuntimeClasses + `kata-deploy-fc` + devmapper StorageClass + `kataFc`/`kataFcMetal` Karpenter pools). Extract as-is; no new VMM work. Still publish a **capability matrix** (which VMM supports volumes / GPU / boot time) so adopters pick correctly |
| R6 | **Config & secrets** | Per-layer `*.example.*` templates → gitignored real files; **each Dark Factory example gets its own `values.yaml`** (repo, PAT ref, label, branch, model, gates). See §4b |
| R7 | **External review agents** | **Keep them in the demo**, with **manual wiring steps in the README** for those who have access, plus a default gate set that works standalone so outsiders can still reproduce |
| R8 | **README style** | Modeled on [`aws-samples/appmod-blueprints`](https://github.com/aws-samples/appmod-blueprints): Overview → Architecture (diagram) → Interactive demo → Getting Started (copy-paste) → Contributing / Security / License / Contact |

### Still to confirm (low impact, easy to change later)
- **Public repo name / owner** — publishing as `elamaran11/agent-sandbox-blueprints` or moving to `aws-samples/*`? Only affects LICENSE/CONTRIBUTING boilerplate and badge URLs.
- **GitHub auth** — PAT for the quickstart (passed via values per R6); GitHub App documented as the enterprise/multi-repo path. Flag if you want the App as the primary.

---

## 10. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Coder may not run under `kata-fc` (no virtio-fs volume sharing) | VMM matrix has a gap | R5: declare the RuntimeClass, **test it**, publish an honest capability matrix (all 3 installed either way) |
| Lambda MicroVM is pre-GA (API churn, resume flakiness) | Phase 6 flaky for adopters | Pin versions; ship the recreate-fallback; label clearly as preview |
| Nitro Sandbox is a private preview (names and limits can change) | Phase 8 blocked without preview access | Label clearly as preview; recheck the samples at launch |
| External review agents unavailable to public users | Examples not reproducible by outsiders | R7: standalone default gates + manual wiring steps. Gates waiting on agents that are not installed is tracked in [#4](https://github.com/elamaran11/agent-sandbox-blueprints/issues/4) |
| Managed ArgoCD/ACK/KRO capability not enabled in an adopter's account | `task up` fails at phase 1 | Document as an explicit prerequisite with the enable command; fail fast with a clear message |
| Nested-virt instance availability/quota in target region | Phase 3 blocked | Document required quotas in PREREQUISITES; pick a widely available family |
| Cost surprise for adopters | Bad first impression | `docs/PREREQUISITES.md` cost estimate + `task down` that actually destroys everything. `task down` failing on attached EKS capabilities is tracked in [#5](https://github.com/elamaran11/agent-sandbox-blueprints/issues/5) |

---

## 11. Immediate next step

The code for every phase in §7 is on `main`. What follows is the
list of gaps at the end of §12. Where an entry links an issue, the issue holds its
current state.

---

## 12. Build status

### Where each substrate stands

Taken from [docs/SUBSTRATES.md](docs/SUBSTRATES.md) and [docs/ROADMAP.md](docs/ROADMAP.md),
which hold the timings and limits.

| Substrate | What has run live | What is not shown |
|---|---|---|
| **Kata** | August 2026 deployment (below). Issue → PR measured at about 2 min. Reviewed, mergeable PRs with both AWS review agents gating | The Kata coder with NetworkPolicy enforced (ROADMAP #10) |
| **Lambda MicroVM** | August 2026 deployment (below), including warm suspend/resume. Issue → PR measured at about 2.5 min. Reviewed, mergeable PRs with both AWS review agents gating | Reliable resume: it is pre-GA and sometimes fails, so the workflow recreates the VM |
| **Nitro Sandbox** | Substrate timings on 2026-10-05 (EKS 1.36 Auto Mode, agent-sandbox v0.5.4): node launch, coder start, suspend/resume, warm and cold claims | An issue → PR benchmark, and Kata + Nitro side by side on one cluster |
| **AgentCore Runtime** | PUBLIC and VPC modes, V2 snapshots, issue → PR runs, a fix round and label-triggered runs. One VPC run opened its PR in 2 min | A like-for-like benchmark: that run used a different issue |

### Done and verified locally (August 2026, Kata and Lambda only)

Counts are from that date and have changed since; `task lint` prints the current ones.

| Phase | Deliverable | Verification |
|---|---|---|
| 0 | README (appmod-blueprints style), Taskfile, LICENSE, CONTRIBUTING, SECURITY, .gitignore | `task --list` parses 22 tasks; all doc links resolve |
| 1 | `infrastructure/terraform` — VPC, EKS 1.36, Karpenter, Managed ArgoCD/ACK/KRO, IAM, ECR | `terraform fmt -check` clean, **`terraform validate` Success** |
| 2 | `infrastructure/gitops` — app-of-apps as a Helm chart, values-gated addons | renders 4 Applications default, 6 with optionals on |
| 3 | `kata/` — 3 VMMs (clh/qemu/fc), kata-deploy + fc, readiness, 4 Karpenter pools | runtimeclasses 4 objects, nodepools 8 objects |
| 4 | `lambda-microvm/` — self-managed ACK controller, KRO RGD, shim bridge, lifecycle, IAM, image + publish.sh | 0 objects disabled (safe default), 20 enabled |
| 5–6 | `examples/dark-factory-{kata,lambda}` + `_shared` subchart, per-example values | both render **27 objects** |
| — | Docs: ARCHITECTURE, SUBSTRATES, DIAGRAMS, PREREQUISITES, TROUBLESHOOTING, ROADMAP | committed |
| — | `task lint:secrets` | passes on the tree; **proven to fire** on a synthetic token |

Repo carries **no `.terraform/`** (836 MB stayed ignored) and no secrets.

### Verified live on AWS (recorded 2026-08-18, Kata and Lambda only)

Deployed and exercised, not just rendered. Nitro Sandbox and AgentCore did not exist in
this repo yet, so nothing in this section covers them:

1. `task up` — cluster created; ARGOCD/ACK/KRO capabilities ACTIVE; **all 14 ArgoCD
   Applications Synced/Healthy** (platform-addons, agent-sandbox, argo-workflows,
   argo-events, bifrost, external-secrets, karpenter, kata-deploy, kata-deploy-fc,
   kata-nodepools, kata-runtimeclasses, kata-sandbox-templates, ack-lambdamicrovms,
   lambda-microvm-substrate).
2. `task kata` — Karpenter provisioned a `c8i.2xlarge` nested-virt node; a coder
   booted under `kata-clh` as a genuine micro-VM (**guest kernel 6.18.35 ≠ host
   6.18.39-79.141.amzn2023**), toolchain present, GitHub reachable
   (`dark-factory-sandbox` → HTTP 200 from inside the VM using the ESO-managed PAT).
3. `task lambda` — KRO graph reconciled, MicrovmImage built (`CREATED`, arm64) from
   the S3 artifact, `MicrovmSandbox` ACTIVE. A SandboxClaim drove the full instance
   lifecycle: **Microvm RUNNING** (`/run` → HTTP 200, coder executing) →
   **SUSPENDED** → **RUNNING** (same microvmID — warm resume, not recreate) →
   claim delete → **TERMINATED**. The suspend/resume-the-same-VM behaviour is the
   MicroVM highlight and it works through `Sandbox.spec.operatingMode`.
4. Agent images **built and pushed**: `dark-factory-coder` (amd64) and
   `dark-factory-coder-microvm` (arm64), `v0.1.0`+`latest`, arch/digest verified.

A full issue → PR run had not been done at that date. It has since; see the table above.

### Closed since the first draft

- **Managed ArgoCD can sync on a fresh deploy.** The capability's own policies do not let
  its role read or write workloads, so every Application sat at `sync=Unknown`. Terraform
  now also associates `AmazonEKSClusterAdminPolicy` with that role
  (`aws_eks_access_policy_association.argocd_cluster_admin` in
  `infrastructure/terraform/capabilities.tf`, commit `567e420`). The consequence:
  write access to the GitOps repo is equivalent to cluster-admin on this cluster, so
  protect the branch ArgoCD tracks.
- **A fresh `terraform apply` no longer fails on the ELB subnet tags**
  ([#3](https://github.com/elamaran11/agent-sandbox-blueprints/issues/3)). Commit
  `69eda6b` removed the `aws_ec2_tag` resources whose `for_each` used subnet IDs unknown
  at plan time. The VPC module sets the same tags (`infrastructure/terraform/vpc.tf:20-33`).
  Checked by reading the code; no live fresh apply was run for it.

- **Deployment-specific values are no longer committed.** The examples carried one
  account's ID (24 places), its IAM role/bucket names, an Identity Center ARN, a
  bifrost ClusterIP and `clusterName: hub`. All are placeholders now; `task demo`
  injects the real values from terraform outputs, the caller identity, and a live
  lookup of the bifrost Service IP. `task lint:leaks` fails the build if any come
  back (verified firing on a synthetic leak, and passing on the clean tree).
- **`kata/nodepools` cluster/role wired to Terraform.** New `karpenter_node_role`,
  `gitops_repo_url`, `gitops_target_revision` outputs; `task kata` / `task lambda`
  substitute them through a shared `apply-bootstrap`.
- **`task kata` / `task lambda` actually work now** — they were running
  `kubectl apply` on manifests containing `${DESTINATION_CLUSTER}`, so the
  placeholder was applied literally and the Applications had no valid destination.
- **`repoURL` no longer pinned to one fork** in the bootstrap manifests.
- **CI added** (`.github/workflows/ci.yml`): terraform fmt/validate, chart renders,
  secret + leak scans, and a values-in-sync job.
- **Review agent flags default off** (`securityAgent.enabled`, `devopsAgent.enabled`).
  Whether the gate steps follow those flags is tracked in #4, below.
- **Sensor label routing:** `dark-factory` → `df-run` (Kata), `darkfactory-lambda` →
  `df-run-lambda`, `darkfactory-nitro` → `df-run-nitro`, `darkfactory-agentcore` →
  `df-run-agentcore`. Each example ships only its own WorkflowTemplate, so deploying one
  leaves the other labels inert.

- **Agent images built and pushed** (August 2026) to ECR in the target account/region, arch
  and digest verified against the local builds:

  | repo | tags | arch | size |
  |---|---|---|---|
  | `agent-sandbox/dark-factory-coder` | `v0.1.0`, `latest` | amd64 | 370 MB |
  | `agent-sandbox/dark-factory-coder-microvm` | `v0.1.0`, `latest` | arm64 | 357 MB |

- **The Kata substrate had no SandboxTemplate and no SandboxWarmPool** — only
  lambda-microvm did. `demo-kata` claimed `coder-warmpool`, nothing bound it, and the
  run stalled at step 1 with no pod. Added `kata/sandbox-templates` mirroring the
  Lambda contract (container `coder`, `envVarsInjectionPolicy: Allowed`), with the
  image injected from terraform. The committed value is a placeholder
  (`SET-BY-TASK-KATA`), and `task lint:render` fails if a real image replaces it.

- **`deployTest` now defaults off.** It referenced a `deploy-test` ECR repo terraform
  never creates, and this blueprint ships no build context for it. The flag may not be
  honoured in every run (ROADMAP #3).

### Known gaps to close next

[docs/ROADMAP.md](docs/ROADMAP.md#known-gaps-as-of-the-first-verified-end-to-end-runs) has
the full list. The ones that matter most here:

- **Review gates waiting their full deadline when the review agents are not installed:**
  tracked in [#4](https://github.com/elamaran11/agent-sandbox-blueprints/issues/4), which
  holds the current state; the change is in
  [PR #6](https://github.com/elamaran11/agent-sandbox-blueprints/pull/6). On a checkout
  without it, set `review.enabled: false` in `values.yaml`.
- **`task down` failing because the EKS capabilities are still attached to the cluster:**
  tracked in [#5](https://github.com/elamaran11/agent-sandbox-blueprints/issues/5), which
  holds the current state. On a checkout without the fix, delete the capabilities with the
  AWS CLI, wait until none are listed, then run `task down` again.
- **A PR comment does not start a fix round** (ROADMAP #8). The Sensor drops the event on a
  filter error. Submit `df-iterate` directly instead.
- **The values trees are duplicated:** `_shared/values.yaml` plus four `defaults.yaml`,
  because a subchart's values are not visible to parent templates. CI compares the keys
  they share, but the real fix is to move each example's WorkflowTemplate into the shared
  subchart behind a `substrate` value (ROADMAP #6).
- The values trees are still the upstream set carried over wholesale — they work,
  but carry keys this blueprint never reads (ROADMAP #7).
