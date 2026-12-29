"""What an app approval pins, read from Tapis and from the image registry.

An approval names a Tapis app, but an app record can be edited by its owner after it was
approved. So an approval also records the app's owner and ``containerImage`` as Tapis shows
them, and the registry digest that image tag resolves to. They are read again, with the
runner's token, before a job is submitted: in the adapter, and in the generated app-piece
task right before it posts the job.

Tapis caps ``containerImage`` at 128 characters, so the app carries a commit tag and not a
digest: the digest is resolved here, at approval and again at submit. Only GitHub's public
registry (ghcr.io) can be resolved; any other image cannot be approved.

Design: docs/design/2026-12-02-transcription-flow-step.md, Decision B.
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .config import settings

_ACCEPT = ", ".join((
    "application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json"))
_IMAGE = re.compile(r"^(?:docker://)?ghcr\.io/([a-z0-9][a-z0-9._/-]*):([A-Za-z0-9_][A-Za-z0-9._-]{0,127})$")
_DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
TIMEOUT = 15


class PinError(Exception):
    """A pin could not be read. ``code`` is the API error code; ``status`` the HTTP status."""

    def __init__(self, code: str, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def fetch_app(token: str, app_id: str, version: str) -> dict[str, Any]:
    """The Tapis app at this id and version, as the caller sees it. Raises ``PinError`` when it
    is absent or cannot be read."""
    url = "%s/v3/apps/%s/%s" % (settings.tapis_base_url.rstrip("/"),
                                urllib.parse.quote(app_id, safe=""), urllib.parse.quote(version, safe=""))
    request = urllib.request.Request(url, headers={"X-Tapis-Token": token, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            result = (json.loads(response.read().decode()) or {}).get("result")
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise PinError("APP_NOT_FOUND", f"Tapis has no app {app_id} version {version}") from error
        raise PinError("APP_UNREADABLE", f"Tapis answered HTTP {error.code} for the app", 503) from error
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise PinError("APP_UNREADABLE", "Tapis could not be reached to read the app", 503) from error
    if not isinstance(result, dict) or not result.get("containerImage") or not result.get("owner"):
        raise PinError("APP_UNREADABLE", "Tapis returned an app with no owner or container image", 503)
    return result


def snapshot(app: dict[str, Any]) -> dict[str, str]:
    """The fields of a Tapis app an approval pins."""
    return {"owner": str(app["owner"]), "container_image": str(app["containerImage"])}


def resolve_digest(image: str) -> str:
    """The registry digest an image tag points at now. Fails closed: ``PinError`` (503) when the
    registry cannot be reached or answers with no digest; ``UNSUPPORTED_REGISTRY`` (422) for an
    image that is not a tagged ghcr.io image."""
    match = _IMAGE.match(image or "")
    if not match:
        raise PinError("UNSUPPORTED_REGISTRY",
                       "only a tagged ghcr.io image can be pinned, as ghcr.io/<owner>/<name>:<tag>")
    repo, tag = match.groups()
    try:
        token_url = "https://ghcr.io/token?scope=" + urllib.parse.quote(f"repository:{repo}:pull", safe=":/")
        with urllib.request.urlopen(token_url, timeout=TIMEOUT) as response:
            bearer = (json.loads(response.read().decode()) or {}).get("token")
        manifest = urllib.request.Request(
            f"https://ghcr.io/v2/{repo}/manifests/{urllib.parse.quote(tag, safe='')}", method="HEAD",
            headers={"Authorization": f"Bearer {bearer}", "Accept": _ACCEPT})
        with urllib.request.urlopen(manifest, timeout=TIMEOUT) as response:
            digest = response.headers.get("Docker-Content-Digest") or ""
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise PinError("IMAGE_DIGEST_UNAVAILABLE",
                       "the image registry could not be asked for the image's digest; nothing was changed",
                       503) from error
    if not _DIGEST.match(digest):
        raise PinError("IMAGE_DIGEST_UNAVAILABLE", "the registry gave no usable digest for the image", 503)
    return digest
