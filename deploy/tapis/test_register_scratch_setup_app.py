"""Offline checks for the workspace setup app's register script."""

import copy
import json
import unittest

import register_scratch_setup_app as script


def registered_copy():
    """The file as Tapis returns it once registered: owner filled in, defaults added."""
    app = copy.deepcopy(json.loads(script.APP_FILE.read_text()))
    app["owner"] = script.OWNER
    app["jobAttributes"]["parameterSet"]["schedulerOptions"][0]["notes"] = {}
    app["jobAttributes"]["fileInputs"] = None
    app["jobAttributes"]["parameterSet"]["archiveFilter"] = {
        "includes": None, "excludes": [], "includeLaunchFiles": True}
    return app


class DriftTests(unittest.TestCase):
    def setUp(self):
        self.wanted = json.loads(script.APP_FILE.read_text())

    def test_the_registered_file_matches_itself(self):
        self.assertEqual(script.drift(registered_copy(), self.wanted), [])

    def test_every_field_the_adapter_checks_is_compared(self):
        app = registered_copy()
        app["runtimeOptions"] = ["SINGULARITY_START"]
        app["jobAttributes"]["subscriptions"] = [{"deliveryTargets": [{"deliveryAddress": "https://x"}]}]
        app["jobAttributes"]["execSystemInputDir"] = "/work/shared"
        app["jobAttributes"]["archiveSystemDir"] = "/corral/shared"
        app["jobAttributes"]["memoryMB"] = 192000
        app["jobAttributes"]["parameterSet"]["archiveFilter"] = {"includes": ["*"]}
        app["jobAttributes"]["parameterSet"]["schedulerOptions"].append({"arg": "-t 48:00:00"})
        self.assertEqual(sorted(script.drift(app, self.wanted)), sorted([
            "runtimeOptions",
            "jobAttributes.subscriptions",
            "jobAttributes.execSystemInputDir",
            "jobAttributes.archiveSystemDir",
            "jobAttributes.memoryMB",
            "jobAttributes.parameterSet.archiveFilter",
            "jobAttributes.parameterSet.schedulerOptions",
        ]))


class EnvFileTests(unittest.TestCase):
    def test_only_the_two_tapis_keys_are_read(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as folder:
            env_file = Path(folder) / ".env"
            env_file.write_text('# comment\nTAPIS_USERNAME=tasclient_dsso\nexport TAPIS_PASSWORD="p=w"\n'
                                "HASURA_ADMIN_SECRET=other\n")
            self.assertEqual(script.env_file_credentials(str(env_file)),
                             {"TAPIS_USERNAME": "tasclient_dsso", "TAPIS_PASSWORD": "p=w"})


class BaseUrlTests(unittest.TestCase):
    def test_a_tapis_tenant_over_https_is_accepted(self):
        self.assertEqual(script.tapis_base_url("https://portals.tapis.io/"), "https://portals.tapis.io")

    def test_anything_else_is_refused_before_a_password_is_sent(self):
        for url in ("http://portals.tapis.io", "https://tapis.io.example.com",
                    "https://example.com/portals.tapis.io"):
            with self.subTest(url=url), self.assertRaises(SystemExit):
                script.tapis_base_url(url)


if __name__ == "__main__":
    unittest.main()
