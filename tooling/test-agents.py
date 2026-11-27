#!/usr/bin/env python3
"""Tests for agents.py that need no T3 server and no network.

    python3 test-agents.py

Pins the launch surface the two verbs share and the models.env key each
verb reads. The launch itself is a T3 call, so it is tested by running
`agents code TITLE --server asus --wait` against the real server.

agents.py imports t3mcp, which needs httpx, so this re-executes itself under
the built wrapper's interpreter when the one it started with cannot. Build the
wrapper first (`build`); without it the script stops with an import error.
"""

import importlib.util
import os
import pathlib
import re
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
WRAPPER = os.path.join(os.path.dirname(HERE), "bin", "agents")


def wrapper_python():
    """The interpreter the built wrapper runs, which has httpx."""
    try:
        with open(WRAPPER, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    match = re.search(r"^exec (\S+python\S*) ", text, re.MULTILINE)
    return match.group(1) if match else None


def reexec_as_wrapper_python():
    """Re-run under the wrapper's interpreter when httpx is missing."""
    if os.environ.get("AGENTS_TEST_REEXEC"):
        return
    try:
        import httpx  # noqa: F401

        return
    except ImportError:
        pass
    python = wrapper_python()
    if python:
        os.environ["AGENTS_TEST_REEXEC"] = "1"
        os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])
    sys.exit("build the wrapper first: ~/.pi/agent/tooling/build")


reexec_as_wrapper_python()
import httpx  # noqa: E402,F401  (the wrapper's interpreter provides it)

SPEC = importlib.util.spec_from_file_location(
    "agents_tool", os.path.join(HERE, "agents.py")
)
agents = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agents)


class LaunchFlags(unittest.TestCase):
    def test_each_verb_selects_its_model_pair(self):
        self.assertFalse(agents.parse(["start", "T"]).code)
        self.assertTrue(agents.parse(["code", "T"]).code)

    def test_both_verbs_take_the_same_flags(self):
        for verb in ("start", "code"):
            args = agents.parse(
                [
                    verb,
                    "T",
                    "--server",
                    "asus",
                    "--heavy",
                    "--mode",
                    "auto",
                    "--scratch",
                    "--wait",
                    "--task",
                    "go",
                    "--json",
                ]
            )
            self.assertEqual(args.title, "T")
            self.assertEqual(args.server, "asus")
            self.assertTrue(args.heavy)
            self.assertEqual(args.mode, "auto")
            self.assertTrue(args.scratch)
            self.assertTrue(args.wait)
            self.assertEqual(args.task, "go")
            self.assertTrue(args.json)

    def test_no_mode_flag_leaves_the_default(self):
        for verb in ("start", "code"):
            self.assertIsNone(agents.parse([verb, "T"]).mode)

    def test_json_works_before_and_after_the_verb(self):
        for verb in ("start", "code"):
            self.assertTrue(agents.parse([verb, "T", "--json"]).json)
            self.assertTrue(agents.parse(["--json", verb, "T"]).json)


class AccessMode(unittest.TestCase):
    def pairing(self, access):
        return {"name": "homelab", "access": access}

    def test_default_is_full_access(self):
        self.assertEqual(
            agents.access_mode(None, self.pairing("full-access")), "full-access"
        )

    def test_default_stops_at_the_pairing(self):
        self.assertEqual(agents.access_mode(None, self.pairing("auto")), "auto")

    def test_explicit_mode_may_go_lower(self):
        self.assertEqual(
            agents.access_mode("approval-required", self.pairing("full-access")),
            "approval-required",
        )

    def test_explicit_mode_above_the_pairing_is_refused(self):
        with self.assertRaises(agents.Usage):
            agents.access_mode("full-access", self.pairing("auto"))

    def test_read_only_is_not_launchable(self):
        with self.assertRaises(agents.Usage):
            agents.access_mode("read-only", self.pairing("full-access"))


class ModelsFile(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = pathlib.Path(directory.name, "models.env")
        self.previous = os.environ.get("AGENTS_MODELS")
        os.environ["AGENTS_MODELS"] = str(self.path)
        self.addCleanup(self.restore)

    def restore(self):
        if self.previous is None:
            os.environ.pop("AGENTS_MODELS", None)
        else:
            os.environ["AGENTS_MODELS"] = self.previous

    def write(self, text):
        self.path.write_text(text)

    def test_start_and_code_read_different_keys(self):
        self.write(
            "HOMELAB_LIGHT=pi/light\n"
            "HOMELAB_HEAVY=pi/heavy\n"
            "HOMELAB_CODE_LIGHT=opencode/code-light\n"
            "HOMELAB_CODE_HEAVY=opencode/code-heavy\n"
        )
        self.assertEqual(
            agents.model_for("homelab", False), {"provider": "pi", "model": "light"}
        )
        self.assertEqual(
            agents.model_for("homelab", True), {"provider": "pi", "model": "heavy"}
        )
        self.assertEqual(
            agents.model_for("homelab", False, True),
            {"provider": "opencode", "model": "code-light"},
        )
        self.assertEqual(
            agents.model_for("homelab", True, True),
            {"provider": "opencode", "model": "code-heavy"},
        )

    def test_missing_code_key_is_named(self):
        self.write("HOMELAB_LIGHT=pi/light\n")
        with self.assertRaises(agents.t3mcp.Failure) as caught:
            agents.model_for("homelab", False, True)
        self.assertIn("HOMELAB_CODE_LIGHT", str(caught.exception))

    def test_empty_code_key_is_refused(self):
        self.write("HOMELAB_CODE_LIGHT=\n")
        with self.assertRaises(agents.t3mcp.Failure) as caught:
            agents.model_for("homelab", False, True)
        self.assertIn("is empty", str(caught.exception))

    def test_code_refuses_a_non_opencode_provider(self):
        self.write("HOMELAB_CODE_LIGHT=pi/light\n")
        with self.assertRaises(agents.t3mcp.Failure) as caught:
            agents.model_for("homelab", False, True)
        self.assertIn("agents code launches opencode", str(caught.exception))

    def test_start_still_accepts_any_provider(self):
        self.write("HOMELAB_LIGHT=pi/light\n")
        self.assertEqual(
            agents.model_for("homelab", False), {"provider": "pi", "model": "light"}
        )


if __name__ == "__main__":
    unittest.main()
