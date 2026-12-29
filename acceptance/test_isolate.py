"""Unit tests for isolate.py. They need no Docker."""

from __future__ import annotations

import copy

import pytest

from isolate import (
    FAKE_TAPIS,
    JWKS_URI,
    TOKEN_ISSUER,
    IsolationError,
    built_images,
    isolate,
)

ROOT = "/tmp/run-root"
CLONE = f"{ROOT}/repo"
WWW = f"{ROOT}/www"
RUN = "20261228-120000-abc123"
PROJECT = f"mint-acceptance-{RUN}"


def compose_config() -> dict:
    """A trimmed copy of `docker compose config --format json` for compose.yaml."""
    return {
        "name": "mint",
        "networks": {"default": {"name": "mint_default", "ipam": {}}},
        "volumes": {"postgres-data-16": {"name": "mint_postgres-data-16"}},
        "services": {
            "postgres": {
                "image": "mint/postgres-pgvector:dev",
                "build": {"context": f"{CLONE}/docker/postgres-pgvector", "dockerfile": "Dockerfile"},
                "platform": "linux/amd64",
                "volumes": [{"type": "volume", "source": "postgres-data-16", "target": "/var/lib/postgresql/data"}],
                "networks": {"default": None},
            },
            "auth-webhook": {
                "image": "ghcr.io/in-for-disaster-analytics/hasura-tapis-auth-webhook:1.0.0",
                "environment": {
                    "TAPIS_JWKS_URI": "https://portals.tapis.io/v3/tenants/portals",
                    "TAPIS_TOKEN_ISSUER": "https://portals.tapis.io/v3/tokens",
                    "PORT": "3000",
                },
                "networks": {"default": None},
            },
            "hasura": {
                "image": "mint/graphql-engine:dev",
                "build": {"context": f"{CLONE}/graphql_engine", "dockerfile": "Dockerfile"},
                "ports": [{"mode": "ingress", "target": 8080, "published": "8082", "protocol": "tcp"}],
                "depends_on": {"postgres": {"condition": "service_healthy", "required": True}},
                "networks": {"default": None},
            },
            "hasura-init": {
                "image": "mint/graphql-engine:dev",
                "build": {"context": f"{CLONE}/graphql_engine", "dockerfile": "Dockerfile"},
                "volumes": [{"type": "bind", "source": f"{CLONE}/graphql_engine", "target": "/hasura"}],
                "networks": {"default": None},
            },
            "model-catalog-api": {
                "image": "mint/model-catalog-api:dev",
                "build": {"context": f"{CLONE}/model-catalog-api", "target": "builder"},
                "ports": [{"mode": "ingress", "target": 3002, "published": "3002", "protocol": "tcp"}],
                "environment": {"PORT": "3002", "TAPIS_JWKS_URI": "https://portals.tapis.io/x"},
                "depends_on": {"hasura": {"condition": "service_healthy", "required": True}},
                "networks": {"default": None},
            },
            "redis": {
                "image": "redis:7-alpine",
                "platform": "linux/arm64",
                "ports": [{"mode": "ingress", "target": 6379, "published": "6380", "protocol": "tcp"}],
                "networks": {"default": None},
            },
        },
    }


def run(config=None, services=("model-catalog-api",), **kw):
    return isolate(
        config if config is not None else compose_config(),
        run_id=RUN,
        services=list(services),
        root=kw.pop("root", ROOT),
        www=kw.pop("www", WWW),
    )


def test_does_not_change_its_input():
    config = compose_config()
    before = copy.deepcopy(config)
    run(config)
    assert config == before


def test_sets_the_project_name():
    assert run()["name"] == PROJECT


def test_renames_each_volume_and_network_with_the_project():
    out = run()
    assert out["volumes"]["postgres-data-16"]["name"] == f"{PROJECT}_postgres-data-16"
    assert out["networks"]["default"]["name"] == f"{PROJECT}_default"


def test_no_name_is_left_from_the_developer_project():
    out = run()
    names = [v["name"] for v in out["volumes"].values()] + [n["name"] for n in out["networks"].values()]
    assert all(n.startswith(PROJECT + "_") for n in names)


def test_refuses_an_external_volume():
    config = compose_config()
    config["volumes"]["shared"] = {"name": "shared", "external": True}
    with pytest.raises(IsolationError, match="external"):
        run(config)


def test_gives_each_built_image_a_run_tag():
    out = run()
    for name in ("postgres", "hasura", "hasura-init", "model-catalog-api"):
        assert out["services"][name]["image"] == f"{PROJECT}-{name}"
    assert built_images(out) == sorted(f"{PROJECT}-{n}" for n in ("postgres", "hasura", "hasura-init", "model-catalog-api"))


def test_keeps_the_tag_of_a_pulled_image():
    out = run()
    assert out["services"]["redis"]["image"] == "redis:7-alpine"
    assert out["services"]["auth-webhook"]["image"].endswith("hasura-tapis-auth-webhook:1.0.0")


def test_publishes_ports_only_for_the_scenario_services_on_loopback_with_a_docker_port():
    out = run()
    assert out["services"]["model-catalog-api"]["ports"] == [
        {"target": 3002, "host_ip": "127.0.0.1", "protocol": "tcp"}
    ]
    for name, svc in out["services"].items():
        if name != "model-catalog-api":
            assert "ports" not in svc, name


def test_publishes_two_scenario_services():
    out = run(services=("model-catalog-api", "hasura"))
    assert [p["target"] for p in out["services"]["hasura"]["ports"]] == [8080]
    assert "published" not in out["services"]["hasura"]["ports"][0]


def test_refuses_an_unknown_service():
    with pytest.raises(IsolationError, match="unknown services: nope"):
        run(services=("nope",))


def test_removes_the_arm64_platform_from_redis_only():
    out = run()
    assert "platform" not in out["services"]["redis"]
    assert out["services"]["postgres"]["platform"] == "linux/amd64"


def test_refuses_a_bind_mount_outside_the_temporary_directory():
    config = compose_config()
    config["services"]["hasura-init"]["volumes"][0]["source"] = "/Users/someone/secrets"
    with pytest.raises(IsolationError, match="mounts /Users/someone/secrets"):
        run(config)


def test_refuses_a_bind_mount_that_only_shares_a_prefix():
    config = compose_config()
    config["services"]["hasura-init"]["volumes"][0]["source"] = ROOT + "-other/x"
    with pytest.raises(IsolationError, match="outside"):
        run(config)


def test_refuses_a_build_context_outside_the_temporary_directory():
    config = compose_config()
    config["services"]["hasura"]["build"]["context"] = "/Users/someone/repo/graphql_engine"
    with pytest.raises(IsolationError, match="builds from"):
        run(config)


def test_allows_a_named_volume():
    out = run()
    assert out["services"]["postgres"]["volumes"][0]["source"] == "postgres-data-16"


def test_adds_fake_tapis_serving_www_read_only():
    svc = run()["services"][FAKE_TAPIS]
    assert svc["image"] == "nginx:1.27-alpine"
    assert svc["volumes"] == [
        {"type": "bind", "source": WWW, "target": "/usr/share/nginx/html", "read_only": True, "bind": {}}
    ]
    assert "healthcheck" in svc
    assert "ports" not in svc


def test_refuses_www_outside_the_temporary_directory():
    with pytest.raises(IsolationError, match="outside"):
        run(www="/srv/www")


def test_points_the_webhook_and_the_catalog_at_fake_tapis():
    out = run()
    for name in ("auth-webhook", "model-catalog-api"):
        env = out["services"][name]["environment"]
        assert env["TAPIS_JWKS_URI"] == JWKS_URI == "http://fake-tapis/v3/tenants/portals"
        assert env["TAPIS_TOKEN_ISSUER"] == TOKEN_ISSUER == "http://fake-tapis/v3/tokens"
        assert out["services"][name]["depends_on"][FAKE_TAPIS]["condition"] == "service_healthy"
    assert out["services"]["model-catalog-api"]["depends_on"]["hasura"]["condition"] == "service_healthy"


def test_does_not_point_other_services_at_fake_tapis():
    out = run()
    assert FAKE_TAPIS not in (out["services"]["hasura"].get("depends_on") or {})


@pytest.mark.parametrize("service", ["model-catalog-api", "hasura"])
def test_fails_when_a_service_sets_mint_e2e_mode(service):
    config = compose_config()
    config["services"][service].setdefault("environment", {})["MINT_E2E_MODE"] = "1"
    with pytest.raises(IsolationError, match="MINT_E2E_MODE"):
        run(config)


def test_refuses_a_fixed_container_name():
    config = compose_config()
    config["services"]["redis"]["container_name"] = "redis"
    with pytest.raises(IsolationError, match="container_name"):
        run(config)
