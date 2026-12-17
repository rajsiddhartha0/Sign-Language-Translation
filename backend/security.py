"""Password hashing, JWT handling, and the current-user dependency.

Credentials are hashed with Argon2id (via argon2-cffi) and tokens are signed
with PyJWT using a key that is always read from the environment. Passwords
and password hashes never appear in JWT claims.
"""

from __future__ import annotations

import logging
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Deque

import jwt
from argon2 import PasswordHasher
from argon2.exceptions import (
    InvalidHashError,
    VerificationError,
    VerifyMismatchError,
)
from bson import ObjectId
from bson.errors import InvalidId
from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pymongo.errors import PyMongoError

from backend.config import Settings, get_settings
from backend.database import get_mongo

LOGGER = logging.getLogger(__name__)

# Argon2id with the library defaults (t=2, m=64 MiB, p=4).
_password_hasher = PasswordHasher()
_bearer_scheme = HTTPBearer(auto_error=False)

USERNAME_MIN_LENGTH = 3
USERNAME_MAX_LENGTH = 32
PASSWORD_MIN_LENGTH = 8
PASSWORD_MAX_LENGTH = 128


def hash_password(plain_password: str) -> str:
    """Hash a password with Argon2id. The plaintext is never stored."""
    return _password_hasher.hash(plain_password)


def verify_password(password_hash: str, plain_password: str) -> bool:
    """Constant-time-ish verification that never raises on malformed hashes."""
    try:
        return _password_hasher.verify(password_hash, plain_password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def create_access_token(
        user_id: str,
        username: str,
        *,
        settings: Settings | None = None,
        expires_delta: timedelta | None = None,
) -> str:
    """Sign a compact HS JWT containing only safe claims."""
    settings = settings or get_settings()
    now = datetime.now(timezone.utc)
    expire = now + (
        expires_delta
        if expires_delta is not None
        else timedelta(minutes=settings.access_token_expire_minutes)
    )
    payload = {
        "sub": user_id,
        "username": username,
        "type": "access",
        "iat": int(now.timestamp()),
        "exp": int(expire.timestamp()),
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def decode_access_token(token: str, *, settings: Settings | None = None) -> dict:
    """Verify signature, expiration, and required claims.

    Raises ``ValueError`` for missing, malformed, expired, or otherwise
    invalid tokens.
    """
    settings = settings or get_settings()
    try:
        payload = jwt.decode(
            token,
            settings.jwt_secret_key,
            algorithms=[settings.jwt_algorithm],
            options={"require": ["exp", "sub", "iat"]},
        )
    except jwt.ExpiredSignatureError as exc:
        raise ValueError("Token has expired") from exc
    except jwt.InvalidTokenError as exc:
        raise ValueError("Invalid token") from exc

    if payload.get("type") != "access":
        raise ValueError("Invalid token type")
    if not isinstance(payload.get("sub"), str):
        raise ValueError("Invalid token subject")
    try:
        ObjectId(payload["sub"])
    except (InvalidId, TypeError) as exc:
        raise ValueError("Invalid token subject") from exc
    return payload


@dataclass(frozen=True)
class CurrentUser:
    """The authenticated user resolved from MongoDB."""

    id: ObjectId
    username: str

    @property
    def id_str(self) -> str:
        return str(self.id)


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(
        status_code=401,
        detail=detail,
        headers={"WWW-Authenticate": "Bearer"},
    )


async def get_current_user(
        request: Request,
        credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> CurrentUser:
    """Resolve the authenticated user from the Authorization header.

    Returns HTTP 401 for missing, malformed, expired, or unknown tokens and
    HTTP 503 when the database itself is unavailable (so an outage does not
    invalidate a client's token).
    """
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise _unauthorized("Not authenticated")
    try:
        payload = decode_access_token(credentials.credentials)
    except ValueError as exc:
        raise _unauthorized(str(exc)) from exc

    try:
        user_object_id = ObjectId(payload["sub"])
    except (InvalidId, TypeError) as exc:
        raise _unauthorized("Invalid token subject") from exc

    try:
        mongo = get_mongo(request.app)
        user = await mongo.users.find_one({"_id": user_object_id})
    except HTTPException:
        raise
    except PyMongoError as exc:
        LOGGER.warning("Failed to resolve the current user: %s", exc)
        raise HTTPException(status_code=503, detail="Database is not available") from exc

    if user is None:
        raise _unauthorized("User no longer exists")
    return CurrentUser(id=user["_id"], username=user["username"])


class SlidingWindowRateLimiter:
    """Minimal in-memory sliding-window limiter for authentication attempts.

    Suitable for a single-process deployment; multi-process deployments
    should front the API with a shared rate limiter instead.
    """

    def __init__(self, max_attempts: int = 10, window_seconds: float = 60.0) -> None:
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._hits: dict[str, Deque[float]] = defaultdict(deque)

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        bucket = self._hits[key]
        cutoff = now - self.window_seconds
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= self.max_attempts:
            return False
        bucket.append(now)
        return True

    def reset(self, key: str) -> None:
        self._hits.pop(key, None)

    def clear(self) -> None:
        """Drop all recorded attempts (used between isolated test runs)."""
        self._hits.clear()


# Shared limiter for /auth/login and /auth/register.
auth_rate_limiter = SlidingWindowRateLimiter(max_attempts=10, window_seconds=60.0)


def enforce_auth_rate_limit(request: Request) -> None:
    """Raise HTTP 429 when a client exceeds the authentication attempt budget."""
    host = request.client.host if request.client else "unknown"
    retry_after = int(auth_rate_limiter.window_seconds)
    if not auth_rate_limiter.allow(host):
        raise HTTPException(
            status_code=429,
            detail="Too many authentication attempts. Please try again shortly.",
            headers={"Retry-After": str(retry_after)},
        )


def rate_limit_key(request: Request) -> str:
    return request.client.host if request.client else "unknown"


__all__ = [
    "PASSWORD_MAX_LENGTH",
    "PASSWORD_MIN_LENGTH",
    "USERNAME_MAX_LENGTH",
    "USERNAME_MIN_LENGTH",
    "CurrentUser",
    "auth_rate_limiter",
    "create_access_token",
    "decode_access_token",
    "enforce_auth_rate_limit",
    "get_current_user",
    "hash_password",
    "rate_limit_key",
    "verify_password",
]
