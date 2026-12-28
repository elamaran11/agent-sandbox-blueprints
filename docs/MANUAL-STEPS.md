# Manual steps

Everything in this blueprint is Terraform or GitOps except the items below. Each one
is here for a reason, stated — not because it was left unfinished.

If you are looking for "why isn't the GitHub token just in values?", that is
[step 1](#1-put-the-github-credential-in-secrets-manager-once).

---

## 1. Put the GitHub credential in Secrets Manager (once)

**Why this cannot be automated:** it is a credential. It cannot live in git, and a
values file is in git. Terraform does not take it either — a value passed to a
Terraform resource is written to state in plaintext.

So the credential enters the system exactly once, by hand. **Everything after that is
automated:**

```
you, ONCE ──▶ Secrets Manager: agent-sandbox/github
                 │   ClusterSecretStore, read via EKS Pod Identity (no static keys)
                 ▼
              ExternalSecret ×3  ──▶  k8s Secret in:
                                        argo                  key: token
                                        argo-events           keys: token, webhook-secret
                                        agent-sandbox-system  key: gh-token
                 │
                 ▼
              mounted 0400 into the sandbox at /etc/secrets/gh-token
```

Git and values carry only the **reference** — the secret id and the key names — never
the value. Rotation is a Secrets Manager update; ESO re-syncs within
`github.externalSecret.refreshInterval` (1h by default). A cluster rebuild re-creates
all three Secrets with no human involved.

```bash
# Fine-grained PAT scoped to the single target repo. See SECRETS.md for scopes.
read -rs GH_TOKEN                       # -s: not echoed, not in shell history
WEBHOOK_SECRET="$(openssl rand -hex 20)"

aws secretsmanager put-secret-value \
  --secret-id agent-sandbox/github \
  --region us-west-2 \
  --secret-string "$(python3 -c 'import json,os,sys;print(json.dumps({"token":sys.argv[1],"webhook-secret":sys.argv[2]}))' "$GH_TOKEN" "$WEBHOOK_SECRET")"

echo "Webhook secret (paste into GitHub in step 2): $WEBHOOK_SECRET"
unset GH_TOKEN
```

Terraform creates the empty secret container and the read permission
(`infrastructure/terraform/secrets.tf`); you supply only the value.

> The secret id must match `github.externalSecret.secretsManagerKey` in the example
> values and `var.github_secret_name` in Terraform. Both default to
> `agent-sandbox/github`.

**Verify without printing anything sensitive:**

```bash
kubectl get externalsecret -A          # all three should be SecretSynced
kubectl get secret dark-factory-github -n agent-sandbox-system -o jsonpath='{.data}' \
  | python3 -c 'import json,sys;print(list(json.load(sys.stdin).keys()))'   # ['gh-token']
```

---

## 2. Expose and register the GitHub webhook

**Why this cannot be automated:** the webhook must point at an address that does not
exist until the cluster does, and pointing GitHub at your cluster is a deliberate act
on a repo you own.

### 2a. Give the EventSource a public address

`task demo-*` creates a `dark-factory-webhook` Service of type `LoadBalancer`
(`examples/_shared/templates/44-eventsource-service.yaml`).

> Two things that are NOT true, both verified on a live cluster:
> * Setting `spec.service.type: LoadBalancer` on the **EventSource** does nothing —
>   the Argo Events controller reads only `spec.service.ports` and always creates a
>   ClusterIP. Hence the separate Service.
> * A plain `LoadBalancer` Service does **not** get an NLB for free. On EKS 1.36 the
>   in-tree cloud LoadBalancer support is gone, so without the **AWS Load Balancer
>   Controller** the Service sits at `EnsuringLoadBalancer` with no address forever.

So pick one:

**Option A — install the AWS Load Balancer Controller** (what OAP does). Then:

```bash
kubectl get svc dark-factory-webhook -n argo-events \
  -o jsonpath='{.status.loadBalancer.ingress[0].hostname}'
```

**Option B — no load balancer.** Set `trigger.argoEvents.serviceType=ClusterIP` (the
Service is then not rendered) and expose the EventSource yourself — an SSH/ngrok-style
tunnel to `dark-factory-github-eventsource-svc:12000`, or run the pipeline without
GitHub events by submitting the workflow directly:

```bash
kubectl create -n argo -f - <<'EOF'
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata: { generateName: df-run- }
spec:
  workflowTemplateRef: { name: df-run }
  arguments:
    parameters:
      - { name: issue-number, value: "1" }
      - { name: issue-id,     value: "1" }
      - { name: repo,         value: "your-org/your-repo" }
      - { name: issue-title,  value: "Add a health endpoint" }
      - { name: base-branch,  value: "main" }
EOF
```

That exercises the whole pipeline (claim → coder → PR) without a public endpoint, and
is the fastest way to see a run end to end.

### 2b. Register it on the repo

In the target repo → **Settings → Webhooks → Add webhook**:

| Field | Value |
|---|---|
| Payload URL | `http://<address>:12000/dark-factory` |
| Content type | `application/json` |
| Secret | the `webhook-secret` from step 1 |
| Events | Issues, Pull requests, Pull request reviews, Issue comments |

Argo Events can self-register this (`active: true` on the EventSource) if the PAT has
`admin:repo_hook`. A fine-grained token scoped to one repo usually does not, hence the
manual path.

> Plain HTTP sends the HMAC-signed payload unencrypted. Fine for a demo on a throwaway
> repo; terminate TLS for anything real.

## 3. Build and push the agent images

**Why this is not automated:** the blueprint does not ship CI that pushes to your
account, and it should not.

```bash
ACCT=$(aws sts get-caller-identity --query Account --output text); REGION=us-west-2
aws ecr get-login-password --region $REGION \
  | docker login --username AWS --password-stdin $ACCT.dkr.ecr.$REGION.amazonaws.com

CODER="$ACCT.dkr.ecr.$REGION.amazonaws.com/agent-sandbox/dark-factory-coder"
MVM="$ACCT.dkr.ecr.$REGION.amazonaws.com/agent-sandbox/dark-factory-coder-microvm"

# Kata pods are x86_64; Lambda MicroVM is ARM64-only. Two images, two repos.
docker build --platform linux/amd64 -t "${CODER}:v0.1.0" -t "${CODER}:latest" examples/_shared/agent
docker build --platform linux/arm64 -t "${MVM}:v0.1.0"   -t "${MVM}:latest"   examples/_shared/agent
docker push "${CODER}:v0.1.0"; docker push "${CODER}:latest"
docker push "${MVM}:v0.1.0";   docker push "${MVM}:latest"
```

In zsh use `${CODER}:latest`, not `$CODER:latest` — `:l` is a zsh parameter modifier
and silently mangles the tag into `...coderatest`.

`task kata` reads the repo URL from the `coder_ecr_urls` Terraform output, so nothing
needs editing — but build **before** `task kata`, or warm-pool members land in
`ImagePullBackOff`.

For AgentCore Runtime, build the `coder_microvm` arm64 base image above first.
`task agentcore` then publishes the host wrapper on top of it (`task
agentcore-image`, run for you when `AGENTCORE_IMAGE` is unset) and records the
digest-pinned URI in the gitignored `agentcore/.image-uri`. To deploy a specific
image instead, pass `AGENTCORE_IMAGE=<repo@sha256:...> task agentcore`. The
digest is required: changing only an image tag does not update the ACK runtime.

After ACK creates the runtime, `task agentcore` calls `task agentcore-v2` to
read back its current artifact, role, network, protocol, lifecycle, and env;
update `platformVersion` to V2 if needed; and wait for `READY`. ACK v1.15.1
cannot declare `platformVersion`, so this is a temporary imperative post-step,
not a separate operator command. A later ACK model bump will move V2 into the
CRD. Confirm V2 region availability in [PREREQUISITES.md](PREREQUISITES.md).

---

## 4. Publish the MicroVM code artifact (Lambda substrate only)

**Why this is not automated:** Lambda MicroVM builds the VM image from a ZIP in S3, and
it only rebuilds when `codeArtifact.uri` **changes**. Overwriting the same key is a
silent no-op — the classic "my fix didn't take effect" bug — so the revision bump is a
deliberate human decision.

```bash
./lambda-microvm/image/publish.sh r1      # then set codeArtifactUri to the printed s3:// key
```

---

## 4b. Preview access (Nitro Sandbox only)

**Why this is not automated:** EKS Pod Isolation is a private preview. AWS enables an
account for it; there is no API call or Terraform resource that asks.

After `task nitro`, the first sandbox pod tells you whether you have it:

```bash
kubectl create ns nitro-demo
kubectl apply -f nitro-sandbox/samples/01-hello-sandbox/pod.yaml
kubectl get nodes -l eks.amazonaws.com/nitro-sandbox=true \
  -o custom-columns='NODE:.metadata.name,SLOTS:.status.allocatable.eks\.amazonaws\.com/nitro-sandbox'
```

A node with a non-zero slot count means the account is enabled. If the pod stays
`Pending` and no node with that label ever appears, check the preview enablement before
anything else.

---

## 5. Set up the review agents (step by step)

Both reviewers run outside the sandbox through their GitHub Apps. Use a private repo
for this setup. Each gate step runs only when `review.enabled` (default `true`) and that
agent's own flag are both `true`: `devopsAgent.enabled` for `devops-gate`,
`securityAgent.enabled` for `security-agent`. Both flags default to `false`. After you
install an App, set its flag to `true`. To turn both gates off at once, set
`review.enabled: false`. Enabled gates wait in parallel after the coder opens the PR.

Set each of these three values the same at both scopes in your example's local
`values.yaml`: at the top level, which the gates read, and under `dark-factory-shared`,
which the merge step reads. If they differ, the merge step can ignore a missing review
result, or refuse the merge over a review that never runs.

| | Reviews | Gates via | Verdict appears as |
|---|---|---|---|
| **AWS Ops Agent** (formerly AWS DevOps Agent) | Code Change Risk Analysis | `devops-gate` reads the PR head on GitHub | commit status `aws-devops-agent/code-change-risk-analysis` and inline findings |
| **AWS Security Agent** (part of AWS Continuum) | code security review | `security-agent` reads the bot's review and comments on GitHub | bot findings or “No issues identified.” The pipeline posts `dark-factory/security` |

---

### 5a. Create the Ops Agent Space

AWS DevOps Agent became AWS Ops Agent on 2026-12-02. The CLI command is still
`aws devops-agent`. Set up its Agent Space here. For the Security Agent, see §5d.

1. **Create the space role** — the IAM role the DevOps Agent service principal assumes
   inside the space:
   [Create the DevOps Agent space role](https://docs.aws.amazon.com/devopsagent/latest/userguide/getting-started-with-aws-devops-agent-cli-onboarding-guide.html)
2. **Create the Agent Space** — name it, set the primary AWS account and operator
   access:
   [Creating an Agent Space](https://docs.aws.amazon.com/devopsagent/latest/userguide/getting-started-with-aws-devops-agent-creating-an-agent-space.html)
3. Verify the space as described on that page.

### 5b. Register GitHub, then connect the repo

1. Register GitHub at the account level. Choose **App registration** and **Read and
   write**. A personal access token registration has no webhooks for automatic reviews.
2. Connect the private repo to the Agent Space. Under **Code Review and Automated
   Testing**, turn on **Auto trigger change review**. The App then starts a review when a
   PR opens or a new commit is pushed. Automatic reviews work only on private repos.
   See [Connecting GitHub](https://docs.aws.amazon.com/devopsagent/latest/userguide/connecting-to-cicd-pipelines-connecting-github.html).

Check the repo association:

```bash
aws devops-agent list-associations --agent-space-id <id>
aws devops-agent get-association --agent-space-id <id> --association-id <id>
```

With AWS CLI 2.43.4, a missing `capabilities` field means automatic review is off.
CLI 2.38.0 does not show the field. To list the association's webhooks, run
`aws devops-agent list-webhooks --agent-space-id <id> --association-id <id>`.

### 5c. Enable the DevOps Agent

Set `enabled` and `gate` in both `devopsAgent` blocks of your example's local
`values.yaml`. The gate and `status` steps read the top-level block. The merge step is in
the shared subchart, so it reads only the block under `dark-factory-shared`. The same
applies to `securityAgent.enabled` and `review.enabled`. The merge step requires an
agent's result only when `review.enabled` and that agent's flag are both `true` there.

```yaml
dark-factory-shared:
  devopsAgent:
    enabled: true
    gate: check          # same value as below
devopsAgent:
  enabled: true
  gate: check            # wait for the App's verdict on the PR head (default)
  waitSeconds: 900       # timeout in seconds (default)
```

In `check` mode, `devops-gate` polls GitHub for a check run or commit status that
matches the `devopsAgent.checkContext` regex. On timeout the script exits 0 and writes
nothing to the PR.

The `status` and merge steps look for the exact name in `devopsAgent.checkRunName`. The
default is `aws-devops-agent/code-change-risk-analysis`, the name used since 2026-11-17.
If your `values.yaml` still sets the earlier name,
`aws-devops-agent/release-readiness-review`, remove that line. To use another name, set
it in both blocks.

In `check` mode the merge step refuses a PR when that check failed, is pending or is
missing from the PR head. When it is missing, the log names the check it looked for. After
the check passes, approve the PR again to retry the merge. In `label` mode the merge step
reads the coder's `dark-factory/devops` status instead, and does not refuse if it is missing.

The App posts inline findings and no summary comment. Its commit status fails only
when the recommended action is BLOCK. If the review itself fails, times out or is
canceled, the status passes and the App asks for a manual review in a comment.
See [Reviewing code changes](https://docs.aws.amazon.com/devopsagent/latest/userguide/code-change-risk-analysis-reviewing-code-changes.html).

### 5d. Enable the Security Agent

1. [Create a GitHub integration](https://docs.aws.amazon.com/securityagent/latest/userguide/connect-github.html)
   in the Security Agent console. This installs the `aws-security-agent` GitHub App.
   Choose **Read and write**.
2. [Enable code review](https://docs.aws.amazon.com/securityagent/latest/userguide/enable-code-review-scan.html)
   in a Security Agent Space and connect the repo to that space.
3. Turn on **Code review comments** for the repo. PR comments work only on private
   repos. Draft PRs are skipped by default. See [Configure code review triggers](https://docs.aws.amazon.com/securityagent/latest/userguide/configure-code-review-triggers.html).

To start a review by hand, post only `@AWS-Continuum-Pentesting review` in the PR's
main conversation. **Code review comments** must be on. Look for the reply from
`aws-security-agent[bot]`: “AWS Security Agent is reviewing your pull request and will
post feedback shortly.” It then posts one review with findings in threaded comments,
or the comment “No issues identified.” The App posts no check run. See
[Review code findings in GitHub](https://docs.aws.amazon.com/securityagent/latest/userguide/review-code-findings-github.html).

A Continuum code-scanning environment schedules scans of the whole repo and never
comments on PRs. Check for the Security Agent Space and GitHub integration separately:

```bash
aws securityagent list-agent-spaces
aws securityagent list-integrations
```

Set `securityAgent.enabled: true` at the top level and under `dark-factory-shared`.

The gate runs `security-wait.js`, which polls GitHub for the bot's verdict and calls
no AWS API. If the bot reports problems without a count the script can read, the gate
keeps waiting and never treats the review as clean. If `securityAgent.pollTimeoutSeconds` expires (default 900), it writes
`dark-factory/security` as `pending` with “security: AWS Security Agent review still
in progress (timed out waiting)” and exits 0.

You do not need IAM roles, a diff bucket or a Secret with space IDs for this gate.
It does not read `securityAgent.irsaRoleArn`. That value only annotates the workflow
ServiceAccount when `securityAgent.enabled` is true and the value is set. No template reads `securityAgent.serviceRoleArn`,
`securityAgent.diffBucket`, `securityAgent.idcInstanceArn` or `securityAgent.secretName`.
The chart ships `bootstrap-agentspace.sh` in a ConfigMap but never runs it.

### 5e. Verify a run really used both agents

```bash
gh pr checks <pr-number> --repo <org>/<repo>
```

A `Succeeded` gate node in Argo means the wait finished. To verify the reviews, check
the statuses on the PR head and the bot's review or comments. Reviews since 2026-11-17
show `aws-devops-agent/code-change-risk-analysis` in place of the DevOps status in
this earlier run:

```
aws-devops-agent/release-readiness-review  pass   Release readiness review: change approved
dark-factory/security                      pass   security: no findings
dark-factory/deploy-test                   pass   terraform validate passed
dark-factory/holdout                       pass   not applicable — no hidden scenarios match
dark-factory/implementation                pass   implemented, built + tests green
```

And a genuine block looks like this — the DevOps Agent caught a real regression where
the coder deleted an existing bucket policy:

```
aws-devops-agent/release-readiness-review  fail   Release readiness review: change blocked
```

with a `critical` inline finding on the PR. That is the system working: two reviewers
disagreeing is the point, and the Security Agent passed the same change.

On a first run with no verdict on the PR, if the Security wait posts its timeout
status and `status` runs, it updates the PR body: DevOps shows *not run* and
Security shows *pending*. With the other gates green, the overall result is *pending*
and the pipeline posts no consolidated review. The workflow can still report `Failed`
after the wait. If it does, inspect the failed node. On approval, the
separate merge workflow refuses a pending `dark-factory/security` on the PR head. With
the DevOps Agent on in `check` mode, it also refuses when the DevOps check is missing.
With the Security Agent on, it refuses when `dark-factory/security` is missing. It does not
require a result from an agent that is off, or from either when `review.enabled` is `false`.

### 5f. When a verdict blocks

Use the finding as the revision note for `df-iterate`. If a PR comment does not start
the workflow, submit it directly as described in [ROADMAP gap 8](ROADMAP.md#8-comment--df-iterate-auto-trigger-fails-in-the-sensor).
`iterate.maxIterations` (default 3) caps the loop so it cannot spin.

> Requires `iterate.identityGuard: false` (the default) when the factory shares a PAT
> with the repo owner — otherwise your own comment is read as the factory
> self-triggering and the round is silently skipped.

---

## 6. Decoupling from another stack (before you tear one down)

This blueprint is self-contained, but **account-level** resources can be shared with a
larger platform in the same account (e.g. an OAP hub/spoke). If that stack is destroyed,
anything it *owns* goes with it — and a shared credential disappearing looks like a
broken agent, not a teardown side effect.

### The one that breaks everything: the GitHub secret

Namespaced under the project (`agent-sandbox/github`) so no other stack owns it. If you
inherited a shared one, duplicate it into your own before tearing the other stack down:

```bash
# copy the value into a blueprint-owned secret (value never printed)
V=$(aws secretsmanager get-secret-value --secret-id <shared-secret-id> \
      --region us-west-2 --query SecretString --output text)
aws secretsmanager create-secret --name agent-sandbox/github --region us-west-2 \
  --description "GitHub PAT + webhook HMAC for agent-sandbox-blueprints" \
  --secret-string "$V"; unset V

# point Terraform + the examples at it (already the defaults)
#   terraform: var.github_secret_name       = "agent-sandbox/github"
#   examples:  github.externalSecret.secretsManagerKey = agent-sandbox/github
terraform apply -var-file=terraform.tfvars     # repoints ESO's read policy
task demo-kata && task demo-lambda             # re-render the ExternalSecrets

# verify: all three Ready, all reading the NEW id
kubectl get externalsecret -A \
  -o custom-columns='NS:.metadata.namespace,READY:.status.conditions[0].status,KEY:.spec.data[0].remoteRef.key'
```

`create_github_secret = false` keeps Terraform from *owning* a secret it did not create,
so `task down` here can never delete it. Set it `true` only if you want this stack to own
the lifecycle.

### The other three, and how exposed you are

| Shared thing | Blueprint use | If the other stack deletes it |
|---|---|---|
| Agent Spaces + repo connections | Both agent reviews | Reconnect the repo for the [Ops Agent](#5a-create-the-ops-agent-space) and the [Security Agent](#5d-enable-the-security-agent) |
| A `MicrovmImage` sharing a name | Lambda substrate | **Not exposed** — image/bucket/roles are keyed to the cluster name (see ROADMAP gap 5) |
| ECR repos | Agent images | **Not exposed** — namespaced under `project_name` |

### Before destroying the other stack

```bash
# 1. does IT own your secret? if this lists it, its destroy will delete it
cd <other-stack>/terraform && terraform state list | grep -i secretsmanager

# 2. confirm nothing here still points at the other stack
grep -rn 'dark-factory/github' examples/ infrastructure/ | grep -v ROADMAP

# 3. after teardown, re-verify this blueprint
kubectl get externalsecret -A          # 3x Ready=True
```

Then run one labelled issue end to end. If the coder fails GitHub auth, the secret went
with the teardown — restore it from the duplicate above.

## Not manual — common misconceptions

| Looks manual | Actually |
|---|---|
| Cluster name, node role, git repo in manifests | Substituted by `task kata`/`task lambda`/`task nitro`/`task agentcore` from Terraform outputs |
| Agent image URIs in values | Injected by `task demo` from `coder_ecr_urls` |
| Bifrost address (a ClusterIP, not DNS) | Looked up live by `task demo` |
| The three GitHub Secrets | Created by ESO from step 1 |
| Default StorageClass | `infrastructure/terraform/storage.tf` |
