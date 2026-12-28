# Troubleshooting

Symptom → cause → fix, for the failures that actually happen. Ordered by layer.

## Platform

| Symptom | Cause | Fix |
|---|---|---|
| `terraform apply` fails enabling a capability | The ARGOCD/ACK/KRO capability is not available for your account or region | Set the matching `enable_managed_*=false` in `terraform.tfvars` and install the equivalent via Helm |
| ArgoCD Applications stuck `Missing`/`Unknown` | Root Application points at the wrong repo or revision | Check `gitops_repo_url` / `gitops_target_revision`; the repo must be reachable by ArgoCD |
| Your `values.yaml` changes have no effect | ArgoCD reads manifests from **git** — a gitignored values file is invisible to it | Terraform injects that file as inline values; re-run `task tf:apply` after editing it |
| Applying `bootstrap/` wipes your overrides | The static fallback manifest has no inline values | Don't apply it when Terraform manages the root app — `task gitops:bootstrap` already guards this |

## Kata

| Symptom | Cause | Fix |
|---|---|---|
| Kata pod stays `Pending`, no node appears | The RuntimeClass `nodeSelector` label doesn't exist on any node yet — Karpenter can't provision for it | The label must be set at **node birth** by the NodePool, not by kata-deploy after install (otherwise it deadlocks) |
| Node appears but pods never bind | The `katacontainers.io/runtime-not-ready` startup taint was never removed | The readiness DaemonSet removes it once kata-deploy's `/readyz` returns 200; check that DaemonSet's logs |
| `helm template kata/kata-deploy` renders nothing | Un-vendored OCI chart dependency | `helm dependency build kata/kata-deploy` — ArgoCD resolves this itself in-cluster |
| Pod fails to start under `kata-fc` | Firecracker has no `virtio-fs`, so it **cannot mount volumes** | Use `kata-clh` or `kata-qemu` for anything needing a workspace |
| GPU not visible in the sandbox | Only QEMU does VFIO passthrough | Use `kata-qemu`, on a GPU family that also exposes nested virtualization |
| Nested-virt capacity errors | Family/region shortage | Use the bare-metal fallback NodePool |

## Lambda MicroVM

| Symptom | Cause | Fix |
|---|---|---|
| VM shows `RUNNING` when it should be suspended | Something touched the VM endpoint (e.g. a log-tail loop) and auto-resumed it | `idlePolicy.autoResumeEnabled: false` **and** stop polling the endpoint after suspend |
| CR says `RUNNING` but AWS says otherwise | `Microvm.status.state` is **stale** — it does not track suspend/resume/terminate | Always trust `aws lambda-microvms get-microvm --query state` |
| Resume fails: *"has been terminated and its state cannot be changed"* | The suspended VM was auto-terminated before the fix round | Raise `suspendedDurationSeconds` (max `28800` = 8 h) |
| Resume fails with an internal service error, VM dies | Pre-GA flakiness in resume-from-suspend | Detect real state and **recreate** rather than assume resume works |
| Image edits have no effect | Overwriting the **same** S3 key does not rebuild | Publish under a new key and bump `codeArtifactUri` |
| Agent crashes instantly with `EACCES` on its workspace | Read-only rootfs, no volume mount | `WORKSPACE=/tmp/workspace` |
| Cannot mint an auth token | `ALL_INGRESS` blocks token minting | Use `HTTP_INGRESS` |
| Agent can't reach the LLM gateway | The VM is outside the cluster network | Bedrock-direct via the execution role |
| KRO graph stuck `Inactive` (cache sync timeout) | Managed KRO only watches the **`kro.run`** API group | The RGD's `schema.group` must be `kro.run` |
| suspend/resume flapping until the VM dies | Two owners pointing at one VM with conflicting intent | One VM per unit of work; key the CR name to the issue |

## Nitro Sandbox

| Symptom | Cause | Fix |
|---|---|---|
| `task tf:apply` stops: "this plan would DESTROY the EKS cluster" | `enable_auto_mode = true` on a cluster that existed before, without `cluster_created_without_auto_mode = true` | Set `cluster_created_without_auto_mode = true`, re-run, and check the plan shows the cluster updated in place |
| `task nitro` stops: no EKS Auto Mode node role | Terraform ran without Auto Mode | `enable_auto_mode = true` in `terraform.tfvars`, then `task tf:apply` |
| Sandbox pod `Pending`, Auto Mode launches nothing | The `nitro-sandbox` NodeClass is not Ready, or the account is not enabled for the preview | `kubectl get nodeclass,nodepool nitro-sandbox`; a capable node carries `eks.amazonaws.com/nitro-sandbox=true` and a non-zero `eks.amazonaws.com/nitro-sandbox` allocatable |
| Pod rejected: `RuntimeClass "isolated_sandbox" not found` | The preview guide spells the names with underscores | Use hyphens: `isolated-sandbox`, `confidential-sandbox` |
| Pod `Pending` with `Insufficient eks.amazonaws.com/nitro-sandbox` | All 20 sandbox slots on the node are in use | Auto Mode adds a node unless the pod is pinned to one; delete idle sandboxes |
| Pod in `ContainerCreating` for minutes, events repeat `FailedCreatePodSandBox` with `No space left on device` | An older preview node image that booted fewer microVMs than it advertised | Replace the node so it comes up on a current image; until then delete idle sandboxes |
| `confidential-sandbox` pod never starts: `a policy is required in confidential mode` | That RuntimeClass is default-deny without a Cedar policy envelope | Use `isolated-sandbox`, or attach a `sandbox.amazonaws.com/policy` envelope |
| Coder cannot reach Bifrost; cluster names do not resolve | agent-sandbox's default template NetworkPolicy allows public internet only and swaps DNS to `8.8.8.8` | Set `networkPolicy` on the SandboxTemplate; the Nitro coder template lists cluster DNS, Bifrost and the internet |
| PVC on a sandbox node never attaches | `ebs-gp3` uses the EBS CSI add-on, whose node plugin skips Auto Mode nodes | Use a class on `ebs.csi.eks.amazonaws.com` (`nitro-sandbox/samples/05-suspend-resume/storageclass.yaml`) |
| `deny-all-egress` annotation does nothing | The annotation was renamed and the old key is ignored | `sandbox.amazonaws.com/network-isolated: "true"` |
| DNS lookups time out under load | The guest is capped at 100 DNS packets per second | Fewer parallel lookups; the cap has no override |
| Guest and node report the same kernel | Today's Auto Mode AMI runs the same kernel in both | Check `/sys/class/dmi/id/product_name` (`m7i.enclave` or `m8i.enclave`) and `nproc` instead |

## AgentCore Runtime

| Symptom | Cause | Fix |
|---|---|---|
| KRO graph rejects resource id `runtime` | KRO reserves that id | Use `agentRuntime` as the child resource id |
| ACK `AgentRuntime` does not reconcile | Managed ACK bundles the `bedrockagentcorecontrol` controller | Confirm its CRD is installed; do not install a second controller or add a controller IAM role |
| `AgentRuntime` reports AccessDenied on `CreateAgentRuntime` or `CreateAgentRuntimeEndpoint` | Managed ACK capability role lacks the named action | Check the `AgentCoreRuntimes` statement in `infrastructure/terraform/capabilities.tf`; use the named denied action to diagnose |
| `CreateAgentRuntime` fails on `TagResource` for a workload identity | The service creates an identity in the default directory outside the runtime ARN | Check `AgentCoreWorkloadIdentity` in `infrastructure/terraform/capabilities.tf` |
| AWS returns `ConflictException` after deleting a CR mid-reconcile | The runtime remains in AWS without its KRO/ACK owner | Delete the **orphaned AWS runtime** by CLI and wait for AWS deletion to finish before retrying; never delete the `AgentRuntime` or `AgentCoreSandbox` CR mid-reconcile |
| Workflow waits 15 minutes after a successful PR, then can report `Failed` | A review gate is on (`devopsAgent.enabled` or `securityAgent.enabled`, with `review.enabled`) but its GitHub App did not report. The scripts exit 0 on timeout. The cause of the observed `Failed` phase is not established | Set that agent's `enabled: false` in the local values at both scopes until its App is installed. If the coding workflow reports `Failed`, inspect the failed node and check the PR head statuses separately |
| `bedrock-agentcore list-sessions` does not show runtime sessions | This command is for the AgentCore Memory API, not a Runtime inventory | Read workflow logs and stop result; query runtime state with `bedrock-agentcore-control get-agent-runtime` |
| `invoke-agent-runtime` returns 409 | A coder is already running in that session; the host permits one coder per session | Check the old workflow/session, stop it if its result is ambiguous, then invoke with a **new** workflow UID/session ID |
| V2 runtime never reaches `READY` | Container did not answer `GET /ping` within 120 seconds, or snapshot preparation failed | Inspect `/aws/bedrock-agentcore/runtimes/` in CloudWatch; confirm the arm64 host binds `0.0.0.0:8080` and answers `Healthy` at startup |
| `update-agent-runtime` returns `ConflictException` | A prior create/update/delete is still in progress | Poll `aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id <id> --query status`; retry only in a terminal state (`READY` or a `*FAILED` status), and investigate failure before retrying |
| VPC mode fails to reach READY | The failing reason is not established from status alone | Read the AWS runtime failure reason and check subnet AZ support, egress, and security group before retrying |
| `task agentcore` reports READY/V2 but the requested VPC mode is absent | ArgoCD applies the Application asynchronously; an old sync can keep the prior mode until ACK reconciles | Wait for AWS READY with the requested network mode, subnet IDs, and security group; the verified PUBLIC→VPC switch took about 9.5 minutes. Inspect ArgoCD's operation rather than deleting an `AgentRuntime` or `AgentCoreSandbox` CR |
| Terraform stays `Still destroying...` on the AgentCore security group after switching back to PUBLIC | Three `agentic_ai` ENIs remained attached in the live run, even after deleting the unused VPC runtime version | Verify the DEFAULT endpoint uses the new PUBLIC version. Check ENIs by security group with `aws ec2 describe-network-interfaces --filters Name=group-id,Values=<sg-id>`. Do not manually detach AWS-managed ENIs; [AWS says they may persist up to eight hours](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html). Keep the security group in Terraform state and retry the targeted apply after the ENIs disappear |

## Pipeline

| Symptom | Cause | Fix |
|---|---|---|
| `task demo-*` fails on `dark-factory-webhook` with `spec.loadBalancerClass ... may not change once set` | The Service was created before the AWS Load Balancer Controller was installed, so it has no class, and the class cannot be added in place | `kubectl delete svc dark-factory-webhook -n argo-events`, re-run `task demo-*`, then point the GitHub webhook at the new NLB address |
| Webhook arrives, no Workflow created | Sensor has stale JetStream consumers after an EventBus restart | Delete the stale consumers and restart the sensor |
| PR comment is ignored after `df-iterate` starts | With `iterate.identityGuard=true`, a PAT shared with the repo owner makes human comments look like the factory's own comments | Use a separate factory identity or disable the guard when the token identity is shared; check the Sensor filter first if no `df-iterate` starts |
| PR comment arrives but no `df-iterate` workflow appears | Argo Events Sensor rejects the `matches` expression with `Cannot transition token types from VARIABLE [body_comment_body] to VARIABLE [matches]` | See [ROADMAP gap #8](ROADMAP.md); submit `df-iterate` directly with the posted comment while the Sensor filter remains broken |
| No DevOps Agent status appears on the PR | A token registration has no webhooks, the repo is public or disconnected, or **Auto trigger change review** is off | Check the repo with `aws devops-agent list-associations` and `get-association` ([§5b](MANUAL-STEPS.md#5b-register-github-then-connect-the-repo)). In CLI 2.43.4, no `capabilities` means automatic review is off. Use **App registration** with **Read and write**, connect the private repo and enable the trigger |
| `dark-factory/security` stays `pending`: “AWS Security Agent review still in progress (timed out waiting)” | The wait ended without a bot verdict. A scheduled Continuum repo scan does not comment on PRs. The waiter writes the status once and exits, so a later bot verdict does not update it | Check `aws securityagent list-agent-spaces` and `aws securityagent list-integrations`. Verify the GitHub App has **Read and write**, code review is enabled in the space, the repo is connected and **Code review comments** is on ([§5d](MANUAL-STEPS.md#5d-enable-the-security-agent)). Only the next pipeline round on that PR refreshes the status. Until then, read the bot's review on the PR |
| A manual `@AWS-Continuum-Pentesting review` comment gets no answer | **Code review comments** is off, the repo is public, or the comment contains other text or is in a review thread. Comment-triggered reviews do not use trigger filters | Check the private repo's settings in [§5d](MANUAL-STEPS.md#5d-enable-the-security-agent) and post only `@AWS-Continuum-Pentesting review` in the main PR conversation. Look for `aws-security-agent[bot]` |
| Merge refused despite green checks | Stale findings from an earlier commit being counted | Judge by commit statuses on the **current head**; inline comments carry forward |
| Agent re-ran but committed nothing | The review note never reached the sandbox | The note must ride in the sandbox's injected env / run payload |
| Reviews restart on every push | Each new commit re-triggers the external agents (8–15 min each) | Expected; batch fixes into one commit where you can |
| Runs pile up and stall | Concurrency is bounded by node capacity: coder claims inject env, so they skip the warm pool ([ROADMAP #9](ROADMAP.md#9-a-claim-that-injects-env-never-uses-the-warm-pool)) and wait for room on a node | Raise the NodePool `cpuLimit` (`kata/nodepools/values.yaml`, `nitro-sandbox/nodepools/values.yaml`), or accept the queue |

## Cost / leak checks

```bash
# MicroVMs still alive (should be empty when idle) — a leaked VM is a running bill
aws lambda-microvms list-microvms --region us-west-2 \
  --query "items[?state!='TERMINATED'].[microvmId,state]" --output table

kubectl get sandboxclaims,sandboxes -A      # orphaned sandboxes hold Kata nodes up
kubectl get nodes -l kata-enabled=true      # should scale to zero when idle
kubectl get nodes -l eks.amazonaws.com/nitro-sandbox=true   # Nitro: empty ~10 min after the last sandbox (unless targetIdle > 0)
```

### `task down` stopped partway

`task down` deletes sandboxes and MicroVMs, then the substrates, the platform addons and
the EKS capabilities, and only then runs `terraform destroy`. It stops at the first
timeout or access error, because removing a controller too early leaves its AWS resources
behind. Fix what the error names and re-run it: steps that already finished are skipped.

| It stopped on | Look at |
|---|---|
| An Application that timed out | `kubectl describe application <name> -n argocd`, then the finalizers on the resources it still lists |
| `lambda-microvm-substrate` | The `<cluster>-microvm-artifacts` bucket. `task down` empties it, but not old versions if you turned versioning on |
| ACK or KRO resources that remain | Delete them with `kubectl` while the capability is still there. If the capability is already gone, delete the AWS resources by hand |
| ExternalSecrets, EventSources, Sensors or the EventBus | Their controller must be running to clear the finalizer: `kubectl get pods -n external-secrets` and `-n argo-events`. If it is already gone, clear the finalizer yourself: `kubectl patch <kind> <name> -n <namespace> --type=merge -p '{"metadata":{"finalizers":null}}'` |
| Credentials for another account | Switch to the account the cluster was created in |
| It cannot tell which account the state belongs to | Nothing left in the Terraform state names an account. Check `terraform state list`, then run `terraform destroy` yourself |
| `terraform destroy` cannot delete the AgentCore security group or its subnets | In VPC mode AWS can keep the runtime's network interfaces for [up to eight hours](../agentcore/README.md). Do not detach them. Wait until they disappear, then re-run `task down` |
| `ResourceInUseException: Cluster has capabilities attached` | You ran `terraform destroy` or `task tf:destroy` directly. Run `task down` |

`task tf:destroy` only checks the AWS account, not what is still running in the cluster.
Use it only when the in-cluster resources are already cleaned up.

### What `task down` leaves behind

- **EBS volumes with addon data.** The last message lists them with the
  `aws ec2 delete-volume` command for each one. They cost money until you run it.
- **CloudWatch log groups** of the Lambda MicroVMs and the AgentCore runtime. They keep
  your run logs, and stored logs cost money. The AgentCore names contain the cluster name
  with underscores instead of hyphens. To find and delete them:

  ```bash
  aws logs describe-log-groups --region us-west-2 --query 'logGroups[].logGroupName' \
    --log-group-name-prefix /aws/lambda/microvms/<cluster>-image
  aws logs describe-log-groups --region us-west-2 --query 'logGroups[].logGroupName' \
    --log-group-name-prefix /aws/bedrock-agentcore/runtimes/<cluster_with_underscores>_dark_factory
  aws logs delete-log-group --region us-west-2 --log-group-name <name>
  ```

## ExternalSecret stuck: "could not get secret data from provider"

Check the controller log. If the AccessDenied names the **node** role
(`.../system-eks-node-group-.../i-0e...`) rather than `<cluster>-external-secrets`,
the IAM policy is fine — the pod is simply older than its Pod Identity association.
Pod Identity credentials are injected at pod admission, so a pod that was already
running never gets them and silently falls back to the node role.

```bash
kubectl rollout restart deploy/external-secrets -n external-secrets
# then confirm the creds are present:
kubectl get pod -n external-secrets -l app.kubernetes.io/name=external-secrets \
  -o jsonpath='{.items[0].spec.containers[0].env[*].name}' | tr ' ' '\n' | grep AWS_CONTAINER
```

Expect `AWS_CONTAINER_CREDENTIALS_FULL_URI` and
`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`. If they are absent, the pod predates the
association. This applies to ANY Pod Identity consumer, not just ESO.
