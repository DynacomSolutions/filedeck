#!/usr/bin/env python3
"""Exercise the release workflow with a GitHub release that survives cancellation."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml


GH = """#!/usr/bin/env python3
import hashlib
import json
import os
from pathlib import Path
import sys

assert sys.argv[1] == "release", sys.argv
command, tag, *args = sys.argv[2:]
state = Path(os.environ["RELEASE_STATE"])
stored_asset = state.with_suffix(".tgz")
cancel = os.environ.get("CANCEL_RELEASE")
release = json.loads(state.read_text()) if state.exists() else None


def save(event):
    release["events"].append(event)
    state.write_text(json.dumps(release))


def upload(path):
    archive = Path(path)
    if any(asset["name"] == archive.name for asset in release["assets"]):
        assert "--clobber" in args, args
    stored_asset.write_bytes(archive.read_bytes())
    release["assets"] = [{
        "name": archive.name,
        "state": "uploaded",
        "digest": "sha256:" + hashlib.sha256(archive.read_bytes()).hexdigest(),
    }]
    save("upload")
    if cancel == "after-upload":
        sys.exit(143)


if command == "view":
    if release is None:
        sys.exit("release not found")
    assert args[0] == "--json", args
    print(json.dumps({key: release[key] for key in args[1].split(",")}))
elif command == "download":
    asset = args[args.index("--pattern") + 1]
    directory = Path(args[args.index("--dir") + 1])
    (directory / asset).write_bytes(stored_asset.read_bytes())
elif command == "create":
    assert release is None, release
    assert "--verify-tag" in args and "--generate-notes" in args, args
    notes = args[args.index("--notes") + 1] + "\\n" if "--notes" in args else ""
    release = {
        "tagName": tag, "isDraft": True, "body": notes + "Generated notes",
        "assets": [], "events": [],
    }
    save("create")
    if cancel == "before-upload":
        sys.exit(143)
    # Model the CLI's combined create, upload and publish sequence too.
    if not args[0].startswith("--"):
        upload(args[0])
    if "--draft" not in args:
        release["isDraft"] = False
        save("publish")
elif command == "upload":
    upload(args[0])
elif command == "edit":
    assert args == ["--draft=false"] and release["isDraft"], args
    release["isDraft"] = False
    save("publish")
else:
    sys.exit(f"Unexpected gh command: {sys.argv}")
"""

WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/release.yml"
PUBLISH_STEPS = yaml.safe_load(WORKFLOW.read_text())["jobs"]["publish"]["steps"]


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.state = work / "release.json"
        self.archive = work / "filedeck-0.10.1.tgz"
        self.archive.write_bytes(b"packaged chart")
        self.digest = "sha256:" + hashlib.sha256(self.archive.read_bytes()).hexdigest()
        gh = work / "gh"
        gh.write_text(GH)
        gh.chmod(0o755)
        self.env = os.environ | {
            "PATH": f"{work}:{os.environ['PATH']}",
            "RUNNER_TEMP": str(work),
            "RELEASE_STATE": str(self.state),
            "FILEDECK_RELEASE_TAG": "v0.10.1",
            "RELEASE_REVISION": "1" * 40,
            "CHART_ARCHIVE": str(self.archive),
        }

    def run_release(self, cancel=""):
        step = next(s for s in PUBLISH_STEPS if s.get("name") == "Ensure GitHub release and chart archive exist")
        return subprocess.run(
            ["bash", "-c", step["run"]], env=self.env | {"CANCEL_RELEASE": cancel},
            capture_output=True, text=True, timeout=15,
        )

    def read_release(self):
        return json.loads(self.state.read_text())

    def assert_published(self):
        result = self.run_release()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        release = self.read_release()
        self.assertFalse(release["isDraft"])
        self.assertEqual(release["assets"], [{
            "name": self.archive.name, "state": "uploaded", "digest": self.digest,
        }])
        return release["events"]

    def test_retry_before_upload(self):
        self.assertEqual(self.run_release("before-upload").returncode, 143)
        self.assertTrue(self.read_release()["isDraft"])
        self.assertEqual(self.read_release()["assets"], [])
        self.assertEqual(self.assert_published(), ["create", "upload", "publish"])

    def test_retry_after_upload(self):
        self.assertEqual(self.run_release("after-upload").returncode, 143)
        self.assertTrue(self.read_release()["isDraft"])
        self.assertEqual(self.read_release()["assets"][0]["digest"], self.digest)
        self.assertEqual(self.assert_published(), ["create", "upload", "publish"])
        self.assertEqual(self.assert_published(), ["create", "upload", "publish"])

    def test_retry_replaces_bad_draft_asset(self):
        for state, digest in [("starter", None), ("uploaded", "sha256:" + "0" * 64)]:
            with self.subTest(state=state):
                self.state.unlink(missing_ok=True)
                self.assertEqual(self.run_release("after-upload").returncode, 143)
                release = self.read_release()
                release["assets"][0].update(state=state, digest=digest)
                self.state.write_text(json.dumps(release))
                self.assertEqual(self.assert_published(), ["create", "upload", "upload", "publish"])

    def test_manual_draft_is_preserved(self):
        self.assertEqual(self.run_release("before-upload").returncode, 143)
        release = self.read_release() | {"body": "Manual release notes"}
        self.state.write_text(json.dumps(release))
        result = self.run_release()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not marked for this workflow and release commit", result.stderr)
        self.assertEqual(self.read_release(), release)

    def test_retry_hashes_asset_without_a_reported_digest(self):
        self.assertEqual(self.run_release("after-upload").returncode, 143)
        release = self.read_release()
        del release["assets"][0]["digest"]
        self.state.write_text(json.dumps(release))
        result = self.run_release()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.read_release()["isDraft"])
        self.assertEqual(self.read_release()["events"], ["create", "upload", "publish"])

    def test_wrong_published_asset_is_preserved(self):
        self.assertEqual(self.assert_published(), ["create", "upload", "publish"])
        release = self.read_release()
        release["assets"][0]["digest"] = "sha256:" + "0" * 64
        self.state.write_text(json.dumps(release))
        result = self.run_release()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Existing GitHub release contains a different chart", result.stderr)
        self.assertEqual(self.read_release(), release)

    def test_pull_check_runs_for_an_existing_stable_chart(self):
        step = next(s for s in PUBLISH_STEPS if s.get("name") == "Verify OCI chart pull")
        self.assertNotIn("if", step)
        self.assertEqual(step["env"]["CHART_DIGEST"],
                         "${{ steps.existing.outputs.chart_digest || steps.stage.outputs.digest }}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
