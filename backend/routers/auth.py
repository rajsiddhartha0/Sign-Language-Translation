"""Username/password registration, login, and profile endpoints."""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, field_validator
from pymongo.errors import DuplicateKeyError, PyMongoError

from backend.database import get_mongo
from backend.security import (
    PASSWORD_MAX_LENGTH,
    PASSWORD_MIN_LENGTH,
    USERNAME_MAX_LENGTH,
    USERNAME_MIN_LENGTH,
    CurrentUser,
    auth_rate_limiter,
    create_access_token,
    enforce_auth_rate_limit,
    get_current_user,
    hash_password,
    rate_limit_key,
    verify_password,
)

LOGGER = logging.getLogger(__name__)

router = APIRouter(prefix="/auth", tags=["auth"])

USERNAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+$")

# A real Argon2id hash burned once so unknown-user logins spend comparable
# CPU time instead of returning instantly and revealing account existence.
_DUMMY_PASSWORD_HASH: str | None = None


def _burn_password_time(password: str) -> None:
    global _DUMMY_PASSWORD_HASH
    dummy_hash = _DUMMY_PASSWORD_HASH
    if dummy_hash is None:
        dummy_hash = hash_password("timing-equalization-placeholder")
        _DUMMY_PASSWORD_HASH = dummy_hash
    verify_password(dummy_hash, password)


class RegisterRequest(BaseModel):
    username: str = Field(min_length=USERNAME_MIN_LENGTH, max_length=USERNAME_MAX_LENGTH)
    password: str = Field(min_length=PASSWORD_MIN_LENGTH, max_length=PASSWORD_MAX_LENGTH)

    @field_validator("username")
    @classmethod
    def validate_username(cls, value: str) -> str:
        value = value.strip()
        if not USERNAME_PATTERN.fullmatch(value):
            raise ValueError(
                "Username may only contain letters, numbers, dots, dashes, and underscores"
            )
        return value

    @field_validator("password")
    @classmethod
    def validate_password(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Password cannot be blank")
        return value


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=USERNAME_MAX_LENGTH)
    password: str = Field(min_length=1, max_length=PASSWORD_MAX_LENGTH)


class UserResponse(BaseModel):
    id: str
    username: str


class RegisterResponse(BaseModel):
    id: str
    username: str


class MeResponse(BaseModel):
    id: str
    username: str
    created_at: datetime | None = None


class LoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UserResponse


def _generic_login_failure() -> HTTPException:
    # Deliberately identical for unknown users and wrong passwords so the
    # response cannot be used to enumerate accounts.
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Incorrect username or password",
    )


@router.post(
    "/register",
    response_model=RegisterResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new account",
)
async def register(
        request: Request,
        payload: RegisterRequest,
        _: None = Depends(enforce_auth_rate_limit),
) -> RegisterResponse:
    mongo = get_mongo(request.app)

    try:
        existing = await mongo.users.find_one({"username": payload.username})
    except PyMongoError as exc:
        LOGGER.warning("Registration lookup failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc

    if existing is not None:
        raise HTTPException(409, "That username is already taken")

    document = {
        "username": payload.username,
        "password_hash": hash_password(payload.password),
        "created_at": datetime.now(timezone.utc),
    }
    try:
        result = await mongo.users.insert_one(document)
    except DuplicateKeyError as exc:
        # A concurrent registration won the unique-index race.
        raise HTTPException(409, "That username is already taken") from exc
    except PyMongoError as exc:
        LOGGER.warning("Registration insert failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc

    return RegisterResponse(id=str(result.inserted_id), username=payload.username)


@router.post(
    "/login",
    response_model=LoginResponse,
    summary="Exchange credentials for a JWT access token",
)
async def login(
        request: Request,
        payload: LoginRequest,
        _: None = Depends(enforce_auth_rate_limit),
) -> LoginResponse:
    mongo = get_mongo(request.app)
    key = rate_limit_key(request)

    try:
        user = await mongo.users.find_one({"username": payload.username})
    except PyMongoError as exc:
        LOGGER.warning("Login lookup failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc

    if user is None:
        # Spend comparable time hashing to reduce username timing oracles.
        _burn_password_time(payload.password)
        raise _generic_login_failure()

    if not verify_password(user.get("password_hash", ""), payload.password):
        raise _generic_login_failure()

    auth_rate_limiter.reset(key)
    token = create_access_token(str(user["_id"]), user["username"])
    return LoginResponse(
        access_token=token,
        user=UserResponse(id=str(user["_id"]), username=user["username"]),
    )


@router.get(
    "/me",
    response_model=MeResponse,
    summary="Return the authenticated user's safe profile",
)
async def read_current_user(user: CurrentUser = Depends(get_current_user)) -> MeResponse:
    return MeResponse(id=user.id_str, username=user.username)
