#!/usr/bin/env python3
"""Offline tests for scripts/teardown.sh (what `task down` runs).

This file is both the test suite and the fake `aws`, `kubectl` and `terraform`: each
test runs the script with a PATH that holds ONLY those fakes and symlinks to basic
tools, an empty HOME and no inherited environment, so no real command, kubeconfig or
credential is reachable. The fakes share a small world (a JSON file) with the rules
that matter: a cascade needs its controller, a bucket must be empty, and terraform
cannot destroy a cluster that has capabilities.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ACCOUNT = "123456789012"
CLUSTER = "demo-eks"
BUCKET = f"{CLUSTER}-microvm-artifacts"
SCRIPT = pathlib.Path(__file__).resolve().with_name("teardown.sh")

APPS = "applications.argoproj.io"
CLAIMS = "sandboxclaims.extensions.agents.x-k8s.io"
VMS = "microvms.lambdamicrovms.services.k8s.aws"
IMAGES = "microvmimages.lambdamicrovms.services.k8s.aws"
BUCKETS = "buckets.s3.services.k8s.aws"
ROLES = "roles.iam.services.k8s.aws"
PIA = "podidentityassociations.eks.services.k8s.aws"
NODES = "nodeclaims.karpenter.sh"
RUNTIMES = "agentcoresandboxes.kro.run"
CRDS = [APPS, CLAIMS, VMS, IMAGES, BUCKETS, ROLES, PIA, NODES, RUNTIMES,
        "workflows.argoproj.io", "resourcegraphdefinitions.kro.run"]


# ── The fakes ────────────────────────────────────────────────────────────────
def fake(tool, argv):
    path = pathlib.Path(os.environ["FAKE_WORLD"])
    world = json.loads(path.read_text())
    world["log"].append(" ".join([tool, *argv]))

    def finish(out="", err="", code=0):
        path.write_text(json.dumps(world))
        sys.stdout.write(out)
        sys.stderr.write(err)
        sys.exit(code)

    line = " ".join(argv)
    for pattern, message in world["fail"].items():
        if pattern in f"{tool} {line}":
            finish(err=message + "\n", code=1)

    def opt(name):
        return argv[argv.index(name) + 1]

    if tool == "terraform":
        if "show" in argv:
            finish(json.dumps(world["state"]))
        if "destroy" in argv:
            if world["caps"] and world["cluster"]:
                finish(err="ResourceInUseException: Cluster has capabilities attached\n", code=1)
            world["cluster"] = None
            finish("Destroy complete!\n")

    if tool == "aws":
        missing = "An error occurred (ResourceNotFoundException): No cluster found\n"
        if argv[:2] == ["sts", "get-caller-identity"]:
            finish(world["account"] + "\n")
        if argv[0] == "eks":
            name = opt("--name") if "--name" in argv else opt("--cluster-name")
            assert name == CLUSTER and opt("--region") == "us-west-2", line
            if not world["cluster"]:
                finish(err=missing, code=254)
            if argv[1] == "describe-cluster":
                finish(world["cluster"] + "\n")
            if argv[1] == "update-kubeconfig":
                pathlib.Path(opt("--kubeconfig")).write_text(CLUSTER)
                finish()
            if argv[1] == "list-capabilities":
                out = json.dumps({"capabilities": world["caps"]})
                if not world["stuck"]:
                    world["caps"] = [c for c in world["caps"] if c["status"] != "DELETING"]
                finish(out)
            if argv[1] == "delete-capability":
                for c in world["caps"]:
                    if c["capabilityName"] == opt("--capability-name"):
                        c["status"] = world["delete_status"]
                        finish("{}")
                finish(err=missing, code=254)
        if argv[:2] == ["s3api", "head-bucket"]:
            assert opt("--expected-bucket-owner") == ACCOUNT, line
            if opt("--bucket") not in world["buckets"]:
                finish(err="An error occurred (404) when calling the HeadBucket operation: Not Found\n", code=254)
            finish()
        if argv[:2] == ["s3", "rm"]:
            world["buckets"][argv[2][len("s3://"):]] = 0
            finish()

    if tool == "kubectl":
        # The point of the temporary kubeconfig: never the current context.
        assert argv[0] == "--kubeconfig" and pathlib.Path(argv[1]).read_text() == CLUSTER, line
        argv = [a for a in argv[2:] if not a.startswith("--request-timeout")]
        verb, kinds = argv[0], argv[1].split(",")
        objs = world["objects"]
        if verb == "get":
            if kinds == ["crd"]:
                finish("".join(f"customresourcedefinition.apiextensions.k8s.io/{c}\n" for c in world["crds"]))
            if kinds == ["pv"]:
                finish("".join(v + "\n" for v in world["volumes"]))
            for k in kinds:
                assert k in world["crds"], f"asked for {k}, which is not installed"
            hits = [o for o in objs if o["kind"] in kinds]
            if ".spec.name" in line:
                finish("".join(o["name"] + "\n" for o in hits))
            out = "".join(f"{o['kind']} ns/{o['name']}\n" for o in hits)
            if kinds == [NODES]:  # terminate after being seen once
                world["objects"] = [o for o in objs if o["kind"] != NODES or o.get("stuck")]
            finish(out)
        if verb == "delete":
            assert "--ignore-not-found" in argv and "--timeout" in line, line
            timeout = "error: timed out waiting for the condition\n"
            types = {c["type"] for c in world["caps"]}
            live = {o["name"] for o in objs}
            if "--all" in argv:
                doomed = [o for o in objs if o["kind"] == kinds[0]]
            elif "--field-selector" in argv:
                doomed = [o for o in objs if o["kind"] == kinds[0]
                          and "metadata.name=" + o["name"] == opt("--field-selector")]
            else:
                doomed = [o for o in objs if o["kind"] == kinds[0] and o["name"] == argv[2]]
                if doomed:
                    doomed += [o for o in objs if o.get("app") == argv[2] and o["kind"] != NODES]
                    if "ARGOCD" not in types:
                        finish(err=timeout, code=1)
            for o in doomed:
                kind = o["kind"]
                if kind in (VMS, IMAGES) and "ack-lambdamicrovms" not in live:
                    finish(err=timeout, code=1)
                if kind.endswith(".services.k8s.aws") and kind not in (VMS, IMAGES) and "ACK" not in types:
                    finish(err=timeout, code=1)
                if kind.endswith(".kro.run") and "KRO" not in types:
                    finish(err=timeout, code=1)
                if kind == BUCKETS and world["buckets"].pop(o["name"], 0):
                    finish(err=timeout, code=1)
            if kinds == [CLAIMS] and any(o["kind"] == "workflows.argoproj.io" for o in objs):
                doomed = []  # a running workflow creates its claim again
            world["objects"] = [o for o in objs if o not in doomed]
            finish()
    raise SystemExit(f"fake {tool} has no answer for: {line}")


# ── The tests ────────────────────────────────────────────────────────────────
def cap(kind, status="ACTIVE"):
    return {"type": kind, "capabilityName": kind.lower(), "status": status}


def state(outputs=True):
    values = {"outputs": {}, "root_module": {"child_modules": [{"resources": [{
        "mode": "managed", "type": "aws_eks_cluster",
        "values": {"name": CLUSTER, "arn": f"arn:aws:eks:us-west-2:{ACCOUNT}:cluster/{CLUSTER}"}}]}]}}
    if outputs:
        values["outputs"] = {"cluster_name": {"value": CLUSTER}, "region": {"value": "us-west-2"}}
    return {"format_version": "1.0", "values": values}


def full_world():
    def obj(kind, name, app=None):
        return {"kind": kind, "name": name, "app": app}
    apps = ["agentcore-substrate", "lambda-microvm-substrate", "ack-lambdamicrovms",
            "kata-sandbox-templates", "nitro-sandbox-templates", "kata-nodepools",
            "nitro-sandbox-nodepools", "kata-deploy-fc", "kata-deploy", "kata-runtimeclasses",
            "nitro-sandbox-runtimeclasses", "platform-addons"]
    return {
        "log": [], "fail": {}, "stuck": False, "delete_status": "DELETING",
        "account": ACCOUNT, "cluster": "ACTIVE",
        "state": state(), "crds": list(CRDS), "volumes": ["vol-0abc"],
        # List order is deliberately not the delete order.
        "caps": [cap("ACK"), cap("KRO"), cap("ARGOCD")],
        "buckets": {BUCKET: 3, "coder-microvm-artifacts": 5},
        "objects": [obj(APPS, a) for a in apps] + [
            obj(APPS, "karpenter", "platform-addons"),
            obj("service", "dark-factory-webhook"), obj("service", "someone-elses"),
            obj("workflows.argoproj.io", "df-run-1"),
            obj(CLAIMS, "claim-1"), obj(VMS, "vm-1"),
            obj(PIA, f"{CLUSTER}-dark-factory-workflow"),
            obj(RUNTIMES, "coder", "agentcore-substrate"),
            obj(IMAGES, "image", "lambda-microvm-substrate"),
            obj(BUCKETS, BUCKET, "lambda-microvm-substrate"),
            obj(ROLES, "controller", "lambda-microvm-substrate"),
            obj(NODES, "node-1", "kata-nodepools"),
        ],
    }


class Teardown(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        for tool in ("aws", "kubectl", "terraform"):
            f = self.bin / tool
            f.write_text(f"#!{sys.executable} -S\nimport sys\nsys.dont_write_bytecode = True\n"
                         f"sys.path.insert(0, {str(SCRIPT.parent)!r})\n"
                         f"import test_teardown\ntest_teardown.fake({tool!r}, sys.argv[1:])\n")
            f.chmod(0o755)
        for tool in ("bash", "mktemp", "rm", "cat", "cp", "grep", "sed", "awk", "wc", "tr", "paste", "sleep"):
            (self.bin / tool).symlink_to(shutil.which(tool))
        (self.bin / "python3").symlink_to(sys.executable)
        self.world = full_world()

    def run_script(self):
        path = self.dir / "world.json"
        path.write_text(json.dumps(self.world))
        env = {"PATH": str(self.bin), "HOME": str(self.dir), "FAKE_WORLD": str(path),
               "TMPDIR": str(self.dir), "TEARDOWN_POLL_SECONDS": "0",
               "TEARDOWN_POLL_ATTEMPTS": "5", "TF_DIR": "tf"}
        for tool in ("aws", "kubectl", "terraform"):
            self.assertEqual(shutil.which(tool, path=env["PATH"]), str(self.bin / tool))
        r = subprocess.run([str(self.bin / "bash"), str(SCRIPT)], env=env, cwd=self.dir,
                           capture_output=True, text=True, timeout=120)
        self.world = json.loads(path.read_text())
        self.out = r.stdout + r.stderr
        self.assertNotIn("Traceback", self.out)
        self.assertNotIn("has no answer", self.out)
        self.assertEqual(list(self.dir.glob("tmp.*")), [], "temporary kubeconfig left behind")
        return r.returncode

    def index(self, text):
        hits = [i for i, l in enumerate(self.world["log"]) if text in l]
        self.assertTrue(hits, f"{text!r} was never called\n{self.out}")
        return hits[0]

    def called(self, text):
        return any(text in l for l in self.world["log"])

    def assert_done(self):
        self.assertEqual(self.run_script(), 0, self.out)
        self.assertIn(" destroy ", self.world["log"][-1])
        self.assertIsNone(self.world["cluster"])

    def assert_stopped(self, message, *never):
        self.assertNotEqual(self.run_script(), 0, self.out)
        self.assertIn(message, self.out)
        self.assertIn("terraform destroy did not start", self.out)
        for text in ("terraform -chdir=tf destroy", *never):
            self.assertFalse(self.called(text), f"{text!r} ran after the failure")

    def test_full_teardown_order(self):
        self.assert_done()
        order = ["dark-factory-webhook", "delete workflows", "delete sandboxclaims", "delete microvms",
                 "delete applications.argoproj.io agentcore-substrate", "-dark-factory-workflow",
                 f"s3 rm s3://{BUCKET} ", "delete applications.argoproj.io lambda-microvm-substrate",
                 "delete applications.argoproj.io ack-lambdamicrovms",
                 "delete applications.argoproj.io kata-sandbox-templates",
                 "delete applications.argoproj.io kata-nodepools", f"get {NODES}",
                 "delete applications.argoproj.io kata-deploy ",
                 "delete applications.argoproj.io platform-addons",
                 "--capability-name argocd", "--capability-name kro", "--capability-name ack",
                 "terraform -chdir=tf destroy"]
        found = [self.index(o) for o in order]
        self.assertEqual(found, sorted(found), "\n".join(self.world["log"]))
        # Nothing but the one unrelated Service and the other deployment's bucket is left.
        self.assertEqual([o["name"] for o in self.world["objects"]], ["someone-elses"])
        self.assertEqual(self.world["buckets"], {"coder-microvm-artifacts": 5})

    def test_running_workflow_cannot_recreate_a_claim(self):
        self.assert_done()
        self.assertFalse([o for o in self.world["objects"] if o["kind"] == CLAIMS])
        self.assertLess(self.index("delete workflows"), self.index("delete sandboxclaims"))

    def test_volumes_are_listed_and_never_deleted(self):
        self.assert_done()
        self.assertFalse(self.called("aws ec2"))
        final = self.out[self.out.index("teardown finished"):]
        self.assertIn("aws ec2 delete-volume --region us-west-2 --volume-id vol-0abc", final)

    def test_nothing_installed(self):
        self.world.update(caps=[], crds=[], objects=[], volumes=[], buckets={BUCKET: 3})
        self.assert_done()
        self.assertFalse(self.called("delete-capability"))
        self.assertFalse(self.called("s3 rm"), "a bucket this cluster does not manage was emptied")

    def test_one_capability_disabled(self):
        self.world["caps"] = [cap("ACK"), cap("ARGOCD")]
        self.world["objects"] = [o for o in self.world["objects"] if o["kind"] != RUNTIMES]
        self.assert_done()
        self.assertFalse(self.called("--capability-name kro"))

    def test_rerun_after_each_failure(self):
        for pattern in ("applications.argoproj.io lambda-microvm-substrate", "platform-addons",
                        "--capability-name kro", "tf destroy"):
            with self.subTest(pattern):
                self.world = full_world()
                self.world["fail"] = {pattern: "boom"}
                self.assertNotEqual(self.run_script(), 0)
                self.world.update(fail={}, log=[])
                self.assert_done()

    def test_cluster_already_gone(self):
        self.world.update(cluster=None, caps=[])
        self.assert_done()
        self.assertFalse(self.called("kubectl"))

    def test_cluster_being_deleted(self):
        self.world.update(cluster="DELETING", caps=[])
        self.assert_done()
        self.assertFalse(self.called("kubectl"))

    def test_no_cluster_in_state(self):
        self.world.update(state={"format_version": "1.0"}, cluster=None)
        self.assert_done()
        self.assertFalse(self.called("aws"))

    def test_outputs_gone_but_cluster_in_state(self):
        self.world["state"] = state(outputs=False)
        self.assert_done()
        self.assertTrue(self.called("--capability-name ack"))

    def test_wrong_account(self):
        self.world["account"] = ACCOUNT[::-1]
        self.assert_stopped("these AWS credentials are for account", "kubectl", "aws eks")

    def test_errors_stop(self):
        denied = "An error occurred (AccessDeniedException): not authorized"
        network = "Unable to connect to the server: dial tcp: i/o timeout"
        cases = {
            "terraform -chdir=tf show": ("Backend error", "could not read the terraform state"),
            "aws sts": ("ExpiredToken", "AWS credentials are not working"),
            "describe-cluster": (denied, "aws eks describe-cluster failed"),
            "update-kubeconfig": (denied, "could not write a kubeconfig"),
            "get crd": (network, "kubectl get crd failed"),
            "delete sandboxclaims": (network, "could not delete sandboxclaims"),
            "s3api head-bucket": ("An error occurred (403): Forbidden", "aws s3api head-bucket failed"),
            "s3 rm": ("delete failed", "could not empty"),
            "list-capabilities": (denied, "aws eks list-capabilities failed"),
            "delete-capability": (denied, "aws eks delete-capability failed"),
        }
        for pattern, (error, message) in cases.items():
            with self.subTest(pattern):
                self.world = full_world()
                self.world["fail"] = {pattern: error}
                never = () if pattern == "delete-capability" else ("delete-capability",)
                self.assert_stopped(message, *never)

    def test_every_application_timeout_stops(self):
        for app in [o["name"] for o in full_world()["objects"] if o["kind"] == APPS and not o["app"]]:
            with self.subTest(app):
                self.world = full_world()
                self.world["fail"] = {f"delete {APPS} {app} ": "error: timed out waiting for the condition"}
                self.assert_stopped("could not delete applications.argoproj.io", "delete-capability")

    def test_capability_stuck_deleting(self):
        self.world.update(stuck=True)
        self.assert_stopped("capability argocd is still DELETING", "--capability-name kro")

    def test_capability_delete_failed(self):
        self.world.update(delete_status="DELETE_FAILED")
        self.assert_stopped("capability argocd is DELETE_FAILED", "--capability-name kro")

    def test_leftovers_block_the_capabilities(self):
        for kind, message in ((APPS, "ArgoCD Applications remain"), (ROLES, "still need the ACK or KRO"),
                              (RUNTIMES, "still need the ACK or KRO"), (IMAGES, "MicroVM resources remain")):
            with self.subTest(kind):
                self.world = full_world()
                self.world["objects"].append({"kind": kind, "name": "users-own"})
                self.assert_stopped(message, "delete-capability")
                self.assertIn("users-own", self.out)

    def test_nodes_that_never_terminate(self):
        self.world["objects"].append({"kind": NODES, "name": "node-2", "stuck": True})
        self.assert_stopped("nodes are still running", "platform-addons", "delete-capability")


if __name__ == "__main__":
    unittest.main()
