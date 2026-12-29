import unittest

from mint_change_plan import DEPLOY_ALL_SERVICES, SERVICE_ORDER, develop_image_map, make_plan


class MintChangePlanTests(unittest.TestCase):
    def test_service_paths_build_and_restart_only_that_service(self):
        plan = make_plan(["ui-react/src/App.tsx"], "abcdef123456")
        self.assertEqual(plan["build_services"], ["ui"])
        self.assertEqual(plan["restart_services"], ["ui"])
        self.assertFalse(plan["deploy_all"])
        self.assertEqual(plan["images"]["ui"]["tag"], "sha-abcdef1")

    def test_develop_runtime_map_is_separate_from_sha_manifest(self):
        plan = make_plan(["ui-react/src/App.tsx"], "abcdef123456")
        runtime = develop_image_map(plan["build_services"])
        self.assertEqual(plan["images"]["ui"]["image_ref"], "ghcr.io/mintproject/ui:sha-abcdef1")
        self.assertEqual(runtime["ui"]["tag"], "develop")
        self.assertEqual(runtime["ui"]["image_ref"], "ghcr.io/mintproject/ui:develop")

    def test_each_owned_service_has_a_build_matrix_entry(self):
        expected = {
            "graphql_engine/schema.sql": "graphql",
            "docker/postgres-pgvector/Dockerfile": "postgres",
            "model-catalog-api/main.py": "api",
            "mint-ensemble-manager/main.py": "ensemble",
            "svo-adapter-service/main.py": "svo",
            "semantic-search-service/main.py": "semantic_search",
            "ui-react/src/App.tsx": "ui",
        }
        for path, service in expected.items():
            with self.subTest(path=path):
                plan = make_plan([path], "abcdef123456")
                self.assertEqual(plan["build_services"], [service])
                self.assertEqual(plan["matrix"]["include"][0]["service"], service)
                self.assertEqual(plan["images"][service]["image_ref"].split(":", 1)[1], "sha-abcdef1")

    def test_schema_changes_build_graphql_and_restart_semantic(self):
        plan = make_plan(["graphql_engine/migrations/1_add_table/up.sql"], "abcdef1")
        self.assertEqual(plan["build_services"], ["graphql"])
        self.assertEqual(plan["restart_services"], ["graphql", "semantic_search"])
        self.assertTrue(plan["schema_changed"])

    def test_postgres_changes_restart_database_dependents(self):
        plan = make_plan(["docker/postgres-pgvector/Dockerfile"])
        self.assertEqual(plan["build_services"], ["postgres"])
        self.assertEqual(
            plan["restart_services"],
            ["postgres", "graphql", "api", "ensemble", "svo", "semantic_search"],
        )

    def test_shared_and_unknown_paths_fail_closed_to_full_application_stack(self):
        for path in ("Makefile", "unknown.txt"):
            with self.subTest(path=path):
                plan = make_plan([path])
                self.assertTrue(plan["deploy_all"])
                self.assertEqual(plan["build_services"], list(DEPLOY_ALL_SERVICES))
                self.assertEqual(plan["restart_services"], list(DEPLOY_ALL_SERVICES))
                self.assertNotIn("postgres", plan["build_services"])
                self.assertNotIn("postgres", plan["restart_services"])

    def test_pod_spec_changes_roll_the_services_whose_settings_are_synced(self):
        plan = make_plan(["deploy/tapis/register_mint_stack.py"], "abcdef123456")
        self.assertEqual(plan["build_services"], ["ensemble", "semantic_search"])
        self.assertEqual(plan["restart_services"], ["ensemble", "semantic_search"])
        self.assertFalse(plan["deploy_all"])

    def test_ci_and_other_deployment_plumbing_changes_are_noop(self):
        for path in (".github/workflows/build.yml", "deploy/mint_change_plan.py", "deploy/test_mint_change_plan.py"):
            with self.subTest(path=path):
                plan = make_plan([path])
                self.assertFalse(plan["has_changes"])
                self.assertFalse(plan["deploy_all"])

    def test_service_change_with_ci_change_does_not_expand_to_full_stack(self):
        plan = make_plan(["ui-react/src/App.tsx", ".github/workflows/build.yml"])
        self.assertEqual(plan["build_services"], ["ui"])
        self.assertEqual(plan["restart_services"], ["ui"])

    def test_published_guide_changes_rebuild_only_ui(self):
        for path in ("ui-react/docs/docs/index.md", "ui-react/docs/docs/assets/example.png"):
            with self.subTest(path=path):
                plan = make_plan([path])
                self.assertEqual(plan["build_services"], ["ui"])
                self.assertEqual(plan["restart_services"], ["ui"])
                self.assertFalse(plan["schema_changed"])
                self.assertFalse(plan["deploy_all"])

    def test_internal_ui_documentation_remains_noop(self):
        plan = make_plan(["ui-react/docs/README.md", "ui-react/docs/superpowers/plans/example.md"])
        self.assertFalse(plan["has_changes"])

    def test_documentation_only_change_is_noop(self):
        plan = make_plan(["docs/deploy/mint-dev-pods.md", "README.md"])
        self.assertFalse(plan["has_changes"])
        self.assertEqual(plan["build_services"], [])
        self.assertEqual(plan["restart_services"], [])

    def test_paths_outside_the_dev_stack_are_noop(self):
        # A release commit, the chart, the chart-testing config and agent settings
        # never reach an image or a pod spec.
        for path in (
            ".claude/settings.json",
            ".claude/skills/test-on-k8s-dev/SKILL.md",
            "CLAUDE.md",
            "ct.yaml",
            "ct-arm-64.yaml",
            "charts/mint/Chart.yaml",
            ".release-please-manifest-develop.json",
            "release-please-config.json",
            "acceptance/run.py",
        ):
            with self.subTest(path=path):
                plan = make_plan([path])
                self.assertFalse(plan["deploy_all"])
                self.assertFalse(plan["has_changes"])

    def test_multi_service_order_is_canonical_and_duplicates_are_removed(self):
        plan = make_plan(["ui-react/a.tsx", "semantic-search-service/main.py", "ui-react/b.tsx"])
        self.assertEqual(plan["build_services"], ["semantic_search", "ui"])
        self.assertEqual(plan["restart_services"], ["semantic_search", "ui"])


    def test_without_a_base_nothing_is_retagged(self):
        plan = make_plan(["ui-react/src/App.tsx"], "abcdef123456")
        self.assertEqual(plan["retag_services"], [])
        self.assertEqual(plan["retag"], [])

    def test_unchanged_services_are_retagged_from_the_base_commit(self):
        plan = make_plan(["ui-react/src/App.tsx"], "abcdef123456", base_sha="0123456789ab")
        self.assertEqual(plan["build_services"], ["ui"])
        self.assertEqual(
            plan["retag_services"],
            ["postgres", "graphql", "api", "ensemble", "svo", "semantic_search"],
        )
        api = next(entry for entry in plan["retag"] if entry["service"] == "api")
        self.assertEqual(api["source_ref"], "ghcr.io/mintproject/model-catalog-api:sha-0123456")
        self.assertEqual(api["target_ref"], "ghcr.io/mintproject/model-catalog-api:sha-abcdef1")

    def test_documentation_only_change_retags_every_image(self):
        plan = make_plan(["README.md"], "abcdef123456", base_sha="0123456789ab")
        self.assertFalse(plan["has_changes"])
        self.assertEqual(plan["build_services"], [])
        self.assertEqual(plan["retag_services"], list(SERVICE_ORDER))

    def test_full_stack_change_still_retags_postgres(self):
        plan = make_plan(["Makefile"], "abcdef123456", base_sha="0123456789ab")
        self.assertEqual(plan["build_services"], list(DEPLOY_ALL_SERVICES))
        self.assertEqual(plan["retag_services"], ["postgres"])

    def test_a_service_without_a_base_image_is_built_and_restarted(self):
        plan = make_plan(
            ["README.md"], "abcdef123456", base_sha="0123456789ab", unavailable=["api"]
        )
        self.assertEqual(plan["build_services"], ["api"])
        self.assertEqual(plan["restart_services"], ["api"])
        self.assertNotIn("api", plan["retag_services"])
        self.assertTrue(plan["has_changes"])
        self.assertEqual(plan["images"]["api"]["tag"], "sha-abcdef1")
        self.assertEqual([entry["service"] for entry in plan["matrix"]["include"]], ["api"])

    def test_postgres_without_a_base_image_is_built_but_not_restarted(self):
        plan = make_plan(
            ["README.md"], "abcdef123456", base_sha="0123456789ab", unavailable=["postgres"]
        )
        self.assertEqual(plan["build_services"], ["postgres"])
        self.assertEqual(plan["restart_services"], [])

    def test_a_base_equal_to_the_source_retags_nothing(self):
        plan = make_plan(["README.md"], "abcdef123456", base_sha="abcdef1999")
        self.assertEqual(plan["retag_services"], [])

    def test_unknown_unavailable_service_is_refused(self):
        with self.assertRaises(ValueError):
            make_plan(["README.md"], "abcdef123456", base_sha="0123456789ab", unavailable=["nope"])

if __name__ == "__main__":
    unittest.main()
