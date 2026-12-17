"""Centralized environment-backed configuration for SignTranslate.

All secrets and deployment-specific values are read from environment
variables. A repository-local ``.env`` file is loaded when present so local
development matches the documented setup. No credentials are hardcoded.
"""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parents[1]

# Load repository-local .env (already excluded from version control).
load_dotenv(PROJECT_ROOT / ".env")

DEFAULT_MONGODB_URI = "mongodb://localhost:27017"
DEFAULT_MONGODB_DATABASE = "signtranslate"
DEFAULT_ACCESS_TOKEN_EXPIRE_MINUTES = 30
DEFAULT_MAX_VIDEO_UPLOAD_MB = 100


def _int_env(name: str, default: int, *, minimum: int = 1) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return max(minimum, value)


def _cors_origins() -> tuple[str, ...]:
    """CORS_ORIGINS (comma separated) wins, then FRONTEND_ORIGIN, then "*".

    The frontend is normally served from the same origin as the API, so a
    permissive default keeps the existing single-origin deployment working.
    """
    configured = os.getenv("CORS_ORIGINS", "").strip()
    if configured:
        return tuple(origin.strip() for origin in configured.split(",") if origin.strip())
    frontend_origin = os.getenv("FRONTEND_ORIGIN", "").strip()
    if frontend_origin:
        return (frontend_origin,)
    return ("*",)


@dataclass(frozen=True)
class Settings:
    mongodb_uri: str = DEFAULT_MONGODB_URI
    mongodb_database: str = DEFAULT_MONGODB_DATABASE
    jwt_secret_key: str = ""
    jwt_secret_is_ephemeral: bool = False
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = DEFAULT_ACCESS_TOKEN_EXPIRE_MINUTES
    max_video_upload_mb: int = DEFAULT_MAX_VIDEO_UPLOAD_MB
    frontend_origin: str = ""
    cors_origins: tuple[str, ...] = field(default=("*",))

    @property
    def max_video_upload_bytes(self) -> int:
        return self.max_video_upload_mb * 1024 * 1024


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Build the process-wide settings object (cached after first call)."""
    secret = os.getenv("JWT_SECRET_KEY", "").strip()
    ephemeral = False
    if not secret:
        # Never fall back to a hardcoded key. A per-process random key keeps
        # the application runnable while making it obvious that production
        # deployments must provide JWT_SECRET_KEY.
        secret = secrets.token_urlsafe(48)
        ephemeral = True

    return Settings(
        mongodb_uri=os.getenv("MONGODB_URI", "").strip() or DEFAULT_MONGODB_URI,
        mongodb_database=os.getenv("MONGODB_DATABASE", "").strip() or DEFAULT_MONGODB_DATABASE,
        jwt_secret_key=secret,
        jwt_secret_is_ephemeral=ephemeral,
        jwt_algorithm=os.getenv("JWT_ALGORITHM", "").strip() or "HS256",
        access_token_expire_minutes=_int_env(
            "ACCESS_TOKEN_EXPIRE_MINUTES",
            DEFAULT_ACCESS_TOKEN_EXPIRE_MINUTES,
            minimum=1,
        ),
        max_video_upload_mb=_int_env(
            "MAX_VIDEO_UPLOAD_MB",
            DEFAULT_MAX_VIDEO_UPLOAD_MB,
            minimum=1,
        ),
        frontend_origin=os.getenv("FRONTEND_ORIGIN", "").strip(),
        cors_origins=_cors_origins(),
    )


def clear_settings_cache() -> None:
    """Reset the cached settings (used by tests that vary the environment)."""
    get_settings.cache_clear()
