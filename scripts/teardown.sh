#!/usr/bin/env bash
# Tear the whole blueprint down, in the order that orphans nothing. Run it through
# `task down`, which asks for confirmation first.
#
# WHY AN ORDER AT ALL: every AWS resource created from inside the cluster (IAM
# roles, the S3 artifact bucket, MicroVM images, the AgentCore runtime, EC2 nodes,
# the webhook NLB) is deleted by a controller. Remove the controller first and the
# resource stays in the account with nothing left to clean it up. So: workloads,
# then substrates, then platform addons, then the EKS capabilities, then terraform.
# EKS also refuses to delete a cluster that still has a capability attached.
#
# WHY IT STOPS: a timeout or an access error means "unknown", not "gone". Going on
# would remove the controller the stuck resource still needs. "Not installed" and
# "already gone" are fine, which is what makes a re-run after a failure work.
#
# --terraform-only (`task tf:destroy`) skips the cluster but still checks the account.
set -euo pipefail

TF_DIR="${TF_DIR:-infrastructure/terraform}"
POLL="${TEARDOWN_POLL_SECONDS:-10}"
ATTEMPTS="${TEARDOWN_POLL_ATTEMPTS:-90}" # x POLL = 15 minutes

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
KC="$WORK/kubeconfig"
: >"$WORK/volumes"

step() { printf '\n== %s\n' "$1"; }

stop() {
  {
    echo ""
    echo "ERROR: $1"
    echo "  Teardown stopped here: no later step ran, and terraform destroy did not start."
    echo "  Fix the cause, then run 'task down' again; finished steps are skipped."
    echo "  See 'task down stopped partway' in docs/TROUBLESHOOTING.md."
  } >&2
  exit 1
}

# try_aws <not-found pattern> <aws args...>: 0 = ok (output in $WORK/out), 1 = the
# resource does not exist. Anything else stops the teardown.
try_aws() {
  local missing="$1"; shift
  if aws "$@" >"$WORK/out" 2>"$WORK/err"; then return 0; fi
  if grep -qF "$missing" "$WORK/err"; then return 1; fi
  cat "$WORK/err" >&2
  stop "aws $1 $2 failed"
}

# Every kubectl call goes through these two, so none can reach the current context.
k_get() {
  kubectl --kubeconfig "$KC" --request-timeout=60s get "$@" >"$WORK/out" 2>"$WORK/err" && return 0
  cat "$WORK/err" >&2
  stop "kubectl get $1 failed"
}
k_delete() {
  kubectl --kubeconfig "$KC" delete "$@" --ignore-not-found || stop "could not delete $1 (see above)"
}

# Ask for the CRD instead of matching kubectl's "no such resource type" wording.
has_crd() {
  k_get crd -o name
  grep -qxF "customresourcedefinition.apiextensions.k8s.io/$1" "$WORK/out"
}

delete_all() { # <crd> <timeout>
  if has_crd "$1"; then k_delete "$1" --all -A --timeout="$2"; else echo "$1: not installed"; fi
}

delete_app() { # <application> <timeout>
  if [ -z "$HAS_ARGOCD" ]; then echo "$1: ArgoCD is not installed"; return 0; fi
  # Returns only when the resources-finalizer is done, i.e. the cascade finished.
  k_delete applications.argoproj.io "$1" -n argocd --timeout="$2"
}

# remaining <crd...>: put "Kind namespace/name" of every instance in $WORK/left.
remaining() {
  : >"$WORK/left"
  local crd types=""
  for crd in "$@"; do
    if has_crd "$crd"; then types="${types:+$types,}$crd"; fi
  done
  [ -n "$types" ] || return 0
  k_get "$types" -A -o 'jsonpath={range .items[*]}{.kind}{" "}{.metadata.namespace}{"/"}{.metadata.name}{"\n"}{end}'
  cp "$WORK/out" "$WORK/left"
}

require_none() { # <message> <crd...>
  local msg="$1"; shift
  remaining "$@"
  [ -s "$WORK/left" ] || return 0
  sed 's/^/  /' "$WORK/left" >&2
  stop "$msg"
}

# Name, region, account and the number of resources left, from ONE read of the
# terraform state. Outputs win for the name. The cluster resource is the fallback
# because an interrupted `terraform destroy` drops the outputs before the cluster.
read_state() {
  terraform -chdir="$TF_DIR" show -json >"$WORK/state" || stop "could not read the terraform state in $TF_DIR"
  python3 - "$WORK/state" >"$WORK/cluster" <<'PY' || stop "could not parse the terraform state in $TF_DIR"
import json, re, sys

values = json.load(open(sys.argv[1])).get("values") or {}
outputs = values.get("outputs") or {}

def managed(module):
    yield from (r for r in module.get("resources", []) if r.get("mode") == "managed")
    for child in module.get("child_modules", []):
        yield from managed(child)

def accounts(text):
    return set(re.findall(r"arn:[^:\s]+:[^:\s]*:[^:\s]*:(\d{12}):", text))

left = list(managed(values.get("root_module") or {}))
found = next((r["values"] for r in left if r["type"] == "aws_eks_cluster"), {})
arn = (found.get("arn") or "").split(":")
# A resource's own ARN names the account it lives in. Only when none has one, look at
# every ARN in the state: a policy document can also name someone else's account.
owner = accounts(" ".join(str(r["values"].get("arn")) for r in left))
owner = owner or accounts(json.dumps([[r["values"] for r in left], outputs]))
print((outputs.get("cluster_name") or {}).get("value") or found.get("name") or "")
print((outputs.get("region") or {}).get("value") or (arn[3] if len(arn) > 4 else ""))
print(owner.pop() if len(owner) == 1 else "")
print(len(left))
PY
  { read -r CLUSTER; read -r REGION; read -r STATE_ACCOUNT; read -r LEFT; } <"$WORK/cluster"
}

# Writes "type name status" lines to $WORK/caps, in the order to delete them.
list_caps() {
  : >"$WORK/caps"
  try_aws ResourceNotFoundException eks list-capabilities \
    --cluster-name "$CLUSTER" --region "$REGION" --output json || return 0
  python3 - "$WORK/out" >"$WORK/caps" <<'PY' || stop "could not parse the capability list"
import json, sys
# ArgoCD first so nothing re-syncs, then KRO, then the ACK controllers under it.
order = ["ARGOCD", "KRO", "ACK"]
caps = json.load(open(sys.argv[1]))["capabilities"]
caps.sort(key=lambda c: order.index(c["type"]) if c["type"] in order else len(order))
for c in caps:
    print(c["type"], c["capabilityName"], c["status"])
PY
}

delete_capabilities() {
  local type name status i
  list_caps
  while [ -s "$WORK/caps" ]; do
    read -r type name status <"$WORK/caps"
    if [ "$status" != DELETING ]; then
      echo "deleting capability $name ($type)"
      try_aws ResourceNotFoundException eks delete-capability \
        --cluster-name "$CLUSTER" --region "$REGION" --capability-name "$name" --output json || true
    fi
    for ((i = 1; ; i++)); do
      list_caps
      status="$(awk -v n="$name" '$2 == n { print $3 }' "$WORK/caps")"
      [ -n "$status" ] || break
      [ "$status" != DELETE_FAILED ] || stop "capability $name is DELETE_FAILED"
      [ "$i" -lt "$ATTEMPTS" ] || stop "capability $name is still $status after $((ATTEMPTS * POLL)) seconds"
      echo "  $name status=$status ..."
      sleep "$POLL"
    done
    echo "capability $name is gone"
  done
  echo "no capabilities attached to $CLUSTER"
}

# S3 will not delete a bucket with objects in it, and lambda-microvm/image/publish.sh
# uploads one, so the substrate cascade would wait on it until its timeout.
# shortcut: current objects only; add version deletion if the graph enables versioning.
empty_artifact_bucket() {
  local bucket="$CLUSTER-microvm-artifacts"
  has_crd buckets.s3.services.k8s.aws || return 0
  # Only a bucket THIS cluster manages: there must be a Bucket object for it.
  k_get buckets.s3.services.k8s.aws -A -o 'jsonpath={range .items[*]}{.spec.name}{"\n"}{end}'
  grep -qxF "$bucket" "$WORK/out" || return 0
  if try_aws "(404)" s3api head-bucket --bucket "$bucket" --region "$REGION" --expected-bucket-owner "$ACCOUNT"; then
    echo "emptying s3://$bucket"
    aws s3 rm "s3://$bucket" --recursive --region "$REGION" || stop "could not empty s3://$bucket"
  fi
}

# Addon data (Bifrost, Langfuse, ...) is the one thing left behind on purpose.
list_volumes() {
  [ -s "$WORK/volumes" ] || return 0
  echo ""
  echo "NOTE: these volumes hold addon data and are NOT deleted. They cost money until you remove them."
  echo "Once the cluster is gone, and if you do not need the data, run:"
  sed "s/^/  aws ec2 delete-volume --region $REGION --volume-id /" "$WORK/volumes"
}

in_cluster() {
  local i app crd crds
  aws eks update-kubeconfig --name "$CLUSTER" --region "$REGION" --kubeconfig "$KC" >/dev/null ||
    stop "could not write a kubeconfig for $CLUSTER"
  HAS_ARGOCD=""
  if has_crd applications.argoproj.io; then HAS_ARGOCD=1; fi

  step "Stop new runs, then delete sandboxes and MicroVMs"
  # The webhook Service is applied by `task demo-*`, so no Application owns it. Its
  # finalizer removes the NLB, which needs the load balancer controller running.
  k_delete service -A --field-selector metadata.name=dark-factory-webhook --timeout=600s
  # Also from `task demo-*`. Argo Events holds the EventBus until its EventSources and
  # Sensors are gone, and platform-addons removes the controller that clears them.
  delete_all eventsources.argoproj.io 300s
  delete_all sensors.argoproj.io 300s
  delete_all eventbus.argoproj.io 300s
  delete_all workflows.argoproj.io 300s
  delete_all sandboxclaims.extensions.agents.x-k8s.io 300s
  delete_all microvms.lambdamicrovms.services.k8s.aws 300s

  step "Delete the AgentCore and Lambda substrates"
  # Delete the ArgoCD owner, not its objects: self-heal would recreate those.
  delete_app agentcore-substrate 900s
  if has_crd podidentityassociations.eks.services.k8s.aws; then
    # Also applied by `task demo-*` (examples/_shared/templates/10-rbac.yaml).
    k_delete podidentityassociations.eks.services.k8s.aws -A \
      --field-selector "metadata.name=$CLUSTER-dark-factory-workflow" --timeout=300s
  fi
  empty_artifact_bucket
  delete_app lambda-microvm-substrate 900s
  require_none "MicroVM resources remain, and only the ack-lambdamicrovms controller can delete them" \
    microvms.lambdamicrovms.services.k8s.aws microvmimages.lambdamicrovms.services.k8s.aws
  delete_app ack-lambdamicrovms 600s

  step "Delete the Kata and Nitro substrates"
  # Warm pools before node pools, so nothing asks for a new node; node pools while
  # Karpenter / Auto Mode still runs, so the EC2 instances are terminated.
  for app in kata-sandbox-templates nitro-sandbox-templates kata-nodepools nitro-sandbox-nodepools; do
    delete_app "$app" 900s
  done
  for ((i = 1; ; i++)); do
    remaining nodeclaims.karpenter.sh
    [ -s "$WORK/left" ] || break
    [ "$i" -lt "$ATTEMPTS" ] || require_none "nodes are still running after $((ATTEMPTS * POLL)) seconds" nodeclaims.karpenter.sh
    echo "  waiting for $(wc -l <"$WORK/left" | tr -d ' ') node(s) to terminate ..."
    sleep "$POLL"
  done
  for app in kata-deploy-fc kata-deploy kata-runtimeclasses nitro-sandbox-runtimeclasses; do
    delete_app "$app" 600s
  done

  step "Delete the platform addons"
  # Every demo creates ExternalSecrets, one of them in agent-sandbox-system. Only their
  # controller can clear the finalizer, and platform-addons removes that controller
  # before the namespace, which would then hang in Terminating.
  delete_all externalsecrets.external-secrets.io 300s
  delete_app platform-addons 1200s
  require_none "ArgoCD Applications remain, and removing ArgoCD would strand what they own" applications.argoproj.io

  step "Check that no ACK or KRO resource is left"
  k_get crd -o name
  # <plural>.<service>.services.k8s.aws and <plural>.kro.run. The graph definitions
  # themselves own nothing in AWS.
  crds="$(sed 's|.*/||' "$WORK/out" | grep -E '^[^.]+\.([^.]+\.services\.k8s\.aws|kro\.run)$' |
    grep -vE '^(resourcegraphdefinitions|graphrevisions)\.' || true)"
  if [ -n "$crds" ]; then
    # One request for all of them: Managed ACK registers about 250 CRDs.
    k_get "$(paste -sd, - <<<"$crds")" -A \
      -o 'jsonpath={range .items[*]}{.kind}{" "}{.metadata.namespace}{"/"}{.metadata.name}{"\n"}{end}'
    if [ -s "$WORK/out" ]; then
      sed 's/^/  /' "$WORK/out" >&2
      stop "the resources above still need the ACK or KRO capability to be deleted"
    fi
  fi
  k_get pv -o 'jsonpath={range .items[*]}{.spec.csi.volumeHandle}{"\n"}{end}'
  grep . "$WORK/out" >"$WORK/volumes" || true
  # Now as well as at the end: if terraform fails, a re-run can no longer list them.
  list_volumes
}

for tool in terraform aws kubectl python3; do
  command -v "$tool" >/dev/null 2>&1 || stop "missing required tool: $tool"
done

TERRAFORM_ONLY=""
case "${1:-}" in
  "") ;;
  --terraform-only) TERRAFORM_ONLY=1 ;;
  *) stop "unknown argument: $1" ;;
esac

read_state

# Before EVERY destroy, with or without a cluster: in the wrong account everything
# looks "not found", and terraform would drop the live resources from its state.
if [ -n "$CLUSTER" ] || [ "$LEFT" -gt 0 ]; then
  [ -n "$STATE_ACCOUNT" ] ||
    stop "cannot tell which AWS account the $LEFT resource(s) left in the terraform state belong to. Look at 'terraform state list' in $TF_DIR; if you are sure, run terraform destroy there yourself"
  aws sts get-caller-identity --query Account --output text >"$WORK/out" || stop "AWS credentials are not working"
  ACCOUNT="$(cat "$WORK/out")"
  [ "$ACCOUNT" = "$STATE_ACCOUNT" ] ||
    stop "these AWS credentials are for account $ACCOUNT, but the terraform state is for $STATE_ACCOUNT"
fi

if [ -n "$TERRAFORM_ONLY" ]; then
  echo "Skipping the in-cluster cleanup"
elif [ -z "$CLUSTER" ]; then
  echo "No EKS cluster in the terraform state; only terraform resources are left."
else
  [ -n "$REGION" ] || stop "the terraform state has no region for cluster $CLUSTER"

  echo "Tearing down cluster $CLUSTER in $REGION"
  if ! try_aws ResourceNotFoundException eks describe-cluster --name "$CLUSTER" --region "$REGION" \
    --query cluster.status --output text; then
    echo "cluster $CLUSTER is already gone"
  elif [ "$(cat "$WORK/out")" = DELETING ]; then
    echo "cluster $CLUSTER is already being deleted"
  else
    in_cluster
    step "Delete the EKS capabilities"
    delete_capabilities
  fi
fi

step "terraform destroy"
terraform -chdir="$TF_DIR" destroy -var-file=terraform.tfvars -auto-approve

printf '\n✓ teardown finished\n'
list_volumes
