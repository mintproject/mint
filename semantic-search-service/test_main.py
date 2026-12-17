"""Focused contract tests for the semantic-search service.

These tests use only an in-memory fake connection. The service dependencies are
provided by the container image; when running on a host without those
dependencies, the suite is skipped rather than contacting a live database.
"""

import json
import unittest
from unittest.mock import patch

try:
    import main
except ModuleNotFoundError as error:  # pragma: no cover - host-only fallback
    raise unittest.SkipTest(f"semantic-search dependencies unavailable: {error}")


class FakeResult:
    def __init__(self, rows):
        self.rows = rows

    def fetchall(self):
        return self.rows

    def fetchone(self):
        return self.rows[0] if self.rows else None


class FakeConnection:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.queries = []

    def execute(self, query, params=None):
        self.queries.append((query, params))
        return FakeResult(self.responses.pop(0))


class SemanticSearchContractTests(unittest.TestCase):
    def test_search_filters_are_returned_as_structured_hard_filters(self):
        filters = main.SearchFilters(
            region_ids=["region-1"],
            category_ids=["category-1"],
            variable_ids=["variable-1"],
            output_variable_ids=["output-1"],
            role="output",
        )

        self.assertEqual(
            filters.as_response(),
            {
                "region_ids": ["region-1"],
                "category_ids": ["category-1"],
                "variable_ids": ["variable-1"],
                "output_variable_ids": ["output-1"],
                "include_retired": False,
                "role": "output",
            },
        )
        parameters = main.configuration_filter_parameters(filters)
        self.assertEqual(len(parameters), 12)
        self.assertEqual(main.CONFIGURATION_FILTER_SQL.count("%s"), len(parameters))
        self.assertIs(parameters[0], False)

    def test_retired_configurations_are_left_out_unless_asked_for(self):
        # The first condition of the shared filter: the option, or not retired.
        first = main.CONFIGURATION_FILTER_SQL.split("AND", 2)[1]
        self.assertIn("%s::boolean OR NOT", first)
        self.assertIn("c.valid_until", main.RETIRED_SQL)
        # A missing valid_until makes the comparison NULL; without COALESCE, NOT NULL would
        # drop every configuration that was never retired.
        self.assertTrue(main.RETIRED_SQL.startswith("COALESCE("))
        self.assertIn("false", main.RETIRED_SQL)
        self.assertIn("AT TIME ZONE 'UTC'", main.RETIRED_SQL)
        asked = main.SearchFilters(include_retired=True)
        self.assertIs(main.configuration_filter_parameters(asked)[0], True)
        self.assertTrue(asked.as_response()["include_retired"])
        # Widening the search is not a relationship filter: it must not narrow the variables.
        self.assertFalse(asked.has_relationship_filters())

    def test_a_retired_result_says_so_and_names_its_replacement(self):
        connection = FakeConnection(
            [("old", "Flow", "A flow", None, "version-1", "v1", None, None, 0.9, "2026-12-09", "new", True)],
            [],
            [],
            [],
        )

        with patch.object(main, "vector_literal", return_value="[0,0]"):
            results = main.search_configurations(
                connection, "flow", 10, main.SearchFilters(include_retired=True)
            )

        self.assertEqual(
            (results[0]["retired"], results[0]["valid_until"], results[0]["replaced_by"]),
            (True, "2026-12-09", "new"),
        )
        self.assertIs(connection.queries[0][1][2], True)

    def test_role_only_filter_is_a_relationship_constraint(self):
        connection = FakeConnection([])

        with patch.object(main, "vector_literal", return_value="[0,0]"):
            results = main.search_svos(
                connection,
                "wildfire",
                10,
                main.SearchFilters(role="output"),
            )

        self.assertEqual(results, [])
        self.assertIn("role_links", connection.queries[0][0])
        self.assertIn("CAST(%s AS text) IS NULL", connection.queries[0][0])
        self.assertEqual(connection.queries[0][1][10:12], ("output", "output"))

    def test_region_filter_accepts_legacy_and_catalog_identifiers(self):
        connection = FakeConnection(
            [("south_sudan", "https://w3id.org/okn/i/mint/South_Sudan", None)]
        )

        resolved = main.resolve_region_ids(connection, ["south_sudan"])

        self.assertEqual(
            resolved,
            ["https://w3id.org/okn/i/mint/South_Sudan", "south_sudan"],
        )

    def test_region_filter_drops_a_dataset_area(self):
        connection = FakeConnection([("dataset-area-0123456789abcdef", None, "dataset_area")])

        resolved = main.resolve_region_ids(connection, ["dataset-area-0123456789abcdef"])

        self.assertEqual(resolved, [])

    def _recommend(self, request, region_rows):
        """Run recommendation_response, capturing the query text and filters it searched with."""
        calls = []

        def fake_search(conn, target, query, limit, filters):
            calls.append((query, filters))
            return []

        with patch.object(main, "search_target", side_effect=fake_search):
            main.recommendation_response(FakeConnection(region_rows), request)
        return calls

    def test_a_dataset_area_neither_filters_models_nor_names_the_query(self):
        request = main.ProblemStatementRequest(
            title="Wildfire narratives",
            region_id="dataset-area-0123456789abcdef",
            region_name="Dataset area (W −73.31, S −31.59, E −29.75, N 0.77)",
        )

        calls = self._recommend(
            request, [("dataset-area-0123456789abcdef", None, "dataset_area")]
        )

        self.assertEqual(len(calls), 2)
        for query, filters in calls:
            self.assertEqual(filters.region_ids, [])
            self.assertNotIn("Dataset area", query)
            self.assertIn("Wildfire narratives", query)

    def test_a_listed_region_still_filters_and_names_the_query(self):
        request = main.ProblemStatementRequest(
            title="Groundwater availability", region_id="texas", region_name="Texas"
        )

        calls = self._recommend(request, [("texas", None, None)])

        for query, filters in calls:
            self.assertEqual(filters.region_ids, ["texas"])
            self.assertIn("Texas", query)

    def test_default_svo_search_keeps_unlinked_embedded_rows(self):
        connection = FakeConnection(
            [("svo-1", "burn severity", "Description", 0.83)],
            [],
        )

        with patch.object(main, "vector_literal", return_value="[0,0]"):
            results = main.search_svos(connection, "wildfire", 10, main.SearchFilters())

        self.assertEqual(results[0]["id"], "svo-1")
        self.assertNotIn("role_links", connection.queries[0][0])

    def test_saved_problem_statement_loads_task_variables_and_selected_models(self):
        connection = FakeConnection(
            [("ps-1", "Wildfire study", "2026-01-01", "2026-12-31", "south_sudan", "South Sudan")],
            [("Fire impact", "response-1", "burn severity", "driving-1", "fire occurrence")],
            [("config-1",)],
        )

        request = main.saved_problem_statement_request(connection, "ps-1")

        self.assertEqual(request.title, "Wildfire study")
        self.assertEqual(request.region_name, "South Sudan")
        self.assertEqual(request.selected_variable_ids, ["response-1", "driving-1"])
        self.assertEqual(request.selected_model_configuration_ids, ["config-1"])

    def test_model_configuration_search_returns_inverse_context(self):
        connection = FakeConnection(
            [("config-1", "Wildfire model", "A fire model", None, "version-1", "v1", None, None, 0.91, None, None, False)],
            [("config-1", "svo-1", "burn severity", "output")],
            [("config-1", "category-1", "Fire")],
            [("config-1", "region-1", "California")],
        )

        with patch.object(main, "vector_literal", return_value="[0,0]"):
            results = main.search_configurations(
                connection,
                "wildfire",
                10,
                main.SearchFilters(),
            )

        self.assertEqual(results[0]["id"], "config-1")
        self.assertIs(results[0]["retired"], False)
        self.assertEqual(results[0]["standard_variables"][0]["role"], "output")
        self.assertEqual(results[0]["categories"][0]["label"], "Fire")
        self.assertEqual(results[0]["regions"][0]["label"], "California")
        self.assertEqual(
            {item["source"] for item in results[0]["evidence"]},
            {"standard_variable", "category", "region"},
        )
        self.assertIn("modelcatalog_configuration c", connection.queries[0][0])

    def test_problem_statement_recommendations_abstain_without_context(self):
        request = main.ProblemStatementRequest()
        connection = FakeConnection()

        response = main.recommendation_response(connection, request)

        self.assertEqual(response["capability"], "problem_statement_recommendations")
        self.assertEqual(response["status"], "abstained")
        self.assertEqual(response["results"], {"svo": [], "model_configuration": []})
        self.assertFalse(connection.queries)

    def test_problem_statement_preserves_optional_spatial_conditions_map(self):
        request = main.ProblemStatementRequest(
            title="Groundwater availability",
            spatial_conditions={
                "spatial_scope_type": "custom",
                "spatial_scope_id": "texas",
                "spatial_resolution": "region",
            },
        )
        connection = FakeConnection()
        with patch.object(main, "search_target", return_value=[]):
            response = main.recommendation_response(connection, request)

        self.assertEqual(
            response["spatial_conditions"],
            {
                "spatial_scope_type": "custom",
                "spatial_scope_id": "texas",
                "spatial_resolution": "region",
            },
        )

    def test_etl_piece_embedding_text_includes_contract(self):
        text = main.etl_piece_embedding_text("Clip", None, "Inputs: DEM Outputs: Slope")
        self.assertEqual(text, "Clip. . Data contract: Inputs: DEM Outputs: Slope")

    def test_etl_piece_search_only_reads_public_and_shared(self):
        connection = FakeConnection(
            [("p1", "Clip", "Clips", "public", "alice", 0.9)],
            [
                ("p1", "input", 0, "sv:dem", "DEM", "geotiff"),
                ("p1", "output", 0, "sv:slope", "Slope", "geotiff"),
            ],
        )
        with patch.object(main, "vector_literal", return_value="[0,0]"):
            results = main.search_etl_pieces(connection, "slope", 5)

        sql = connection.queries[0][0]
        self.assertIn("p.visibility IN ('public', 'shared')", sql)
        self.assertNotIn("private'", sql.replace("('public', 'shared')", ""))
        self.assertEqual(results[0]["inputs"][0]["standard_variable_uri"], "sv:dem")
        self.assertEqual(results[0]["outputs"][0]["label"], "Slope")
        self.assertEqual(results[0]["visibility"], "public")

    def test_etl_piece_search_falls_back_to_keywords_without_model(self):
        connection = FakeConnection([])
        with patch.object(main, "vector_literal", side_effect=RuntimeError("no model")):
            results = main.search_etl_pieces(connection, "slope", 5)

        self.assertEqual(results, [])
        self.assertNotIn("embedding", connection.queries[0][0])
        self.assertIn("p.visibility IN ('public', 'shared')", connection.queries[0][0])

    def test_similar_unknown_variable_is_404(self):
        with self.assertRaises(main.HTTPException) as caught:
            main.similar_variables(FakeConnection([]), "sv:none", 5)
        self.assertEqual(caught.exception.status_code, 404)

    def test_similar_unindexed_variable_returns_status(self):
        response = main.similar_variables(FakeConnection([(False,)]), "sv:a", 5)
        self.assertEqual(response["results"], [])
        self.assertEqual(response["status"], "not_indexed")

    def test_similar_excludes_itself_and_shapes_results(self):
        connection = FakeConnection([(True,)], [("sv:b", "B", "desc", 0.8)])
        response = main.similar_variables(connection, "sv:a", 5)
        self.assertEqual(connection.queries[1][1], ("sv:a", "sv:a", 5))
        self.assertEqual(
            response["results"], [{"id": "sv:b", "label": "B", "description": "desc", "score": 0.8}]
        )

    def test_pending_rows_skips_current_and_flags_stale(self):
        rows = [("a", "A", "d", "c", "A. d. Models and workflows: c", True),
                ("b", "B", "d", "c", "old", True),
                ("c", "C", "d", "c", None, False)]
        pending = main.pending_rows(rows, main.embedding_text, force=False)
        self.assertEqual([row[0] for row, _ in pending], ["b", "c"])



class FakeHasuraResponse:
    def __init__(self, payload):
        self.payload = payload

    def read(self):
        return json.dumps(self.payload).encode()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class SavedProblemStatementAccessTests(unittest.TestCase):
    """GET /problem-statements/{id}/recommendations answers only a caller Hasura shows the
    problem statement to. docs/design/2026-12-07-problem-statement-sharing.md, section 7."""

    def status_for(self, authorization, hasura=None, error=None):
        def urlopen(request, timeout=None):
            self.sent = request
            if error is not None:
                raise error
            return FakeHasuraResponse(hasura)

        with patch.object(main.urllib.request, "urlopen", side_effect=urlopen) as opened:
            try:
                main.require_visible_problem_statement("ps-1", authorization)
            except main.HTTPException as caught:
                return caught.status_code, opened.call_count
            return 200, opened.call_count

    def test_no_token_is_401_without_asking_hasura(self):
        for authorization in (None, "", "Bearer ", "Basic abc"):
            self.assertEqual(self.status_for(authorization), (401, 0))

    def test_a_token_hasura_refuses_is_401(self):
        refused = {"errors": [{"message": "Could not verify JWT", "extensions": {"code": "invalid-jwt"}}]}
        self.assertEqual(self.status_for("Bearer expired", refused)[0], 401)
        denied = {"errors": [{"message": "Authentication hook unauthorized this request",
                              "extensions": {"code": "access-denied"}}]}
        self.assertEqual(self.status_for("Bearer expired", denied)[0], 401)
        http_401 = main.urllib.error.HTTPError(main.HASURA_GRAPHQL_URL, 401, "unauthorized", {}, None)
        self.assertEqual(self.status_for("Bearer expired", error=http_401)[0], 401)

    def test_a_statement_hasura_does_not_show_is_404_like_a_missing_one(self):
        self.assertEqual(self.status_for("Bearer t", {"data": {"problem_statement_by_pk": None}})[0], 404)
        other = {"errors": [{"message": "field not found", "extensions": {"code": "validation-failed"}}]}
        self.assertEqual(self.status_for("Bearer t", other)[0], 404)
        http_500 = main.urllib.error.HTTPError(main.HASURA_GRAPHQL_URL, 500, "boom", {}, None)
        self.assertEqual(self.status_for("Bearer t", error=http_500)[0], 404)

    def test_an_unexpected_hasura_answer_is_logged_though_the_caller_sees_404(self):
        other = {"errors": [{"message": "field not found", "extensions": {"code": "validation-failed"}}]}
        http_500 = main.urllib.error.HTTPError(main.HASURA_GRAPHQL_URL, 500, "boom", {}, None)
        for hasura, error, expected in ((other, None, "validation-failed"), (None, http_500, "500")):
            with self.assertLogs(main.log, level="WARNING") as logged:
                self.assertEqual(self.status_for("Bearer t", hasura, error)[0], 404)
            self.assertIn(expected, logged.output[0])
            self.assertNotIn("Bearer t", logged.output[0])

    def test_hasura_unreachable_is_503_not_500(self):
        down = main.urllib.error.URLError("connection refused")
        self.assertEqual(self.status_for("Bearer t", error=down)[0], 503)

    def test_a_visible_statement_passes_and_the_callers_token_is_forwarded(self):
        visible = {"data": {"problem_statement_by_pk": {"id": "ps-1"}}}
        self.assertEqual(self.status_for("Bearer caller-token", visible), (200, 1))
        self.assertEqual(self.sent.get_header("Authorization"), "Bearer caller-token")
        self.assertEqual(json.loads(self.sent.data)["variables"], {"id": "ps-1"})

    def test_the_endpoint_checks_before_it_reads_the_database(self):
        with patch.object(main, "require_visible_problem_statement",
                          side_effect=main.HTTPException(status_code=404)), \
                patch.object(main.psycopg, "connect") as connect:
            with self.assertRaises(main.HTTPException):
                main.saved_problem_statement_recommendations("ps-1", 10, None)
        connect.assert_not_called()


if __name__ == "__main__":
    unittest.main()
