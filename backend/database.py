"""Asynchronous MongoDB and GridFS integration for SignTranslate.

A single :class:`MongoManager` is created during application startup and
stored on ``app.state.mongo`` so request handlers reuse one client instead of
opening a new connection per request.

The driver is PyMongo's built-in async API (``pymongo.AsyncMongoClient`` and
``gridfs.asynchronous.AsyncGridFSBucket``). Motor is in maintenance mode and
PyMongo's async API is its supported successor; both expose the same
non-blocking, event-loop friendly behavior FastAPI needs.
"""

from __future__ import annotations

import logging
from typing import Any

from gridfs.asynchronous import AsyncGridFSBucket
from fastapi import HTTPException
from pymongo import AsyncMongoClient, ASCENDING, DESCENDING, IndexModel
from pymongo.asynchronous.database import AsyncDatabase
from pymongo.errors import ConnectionFailure, PyMongoError

from backend.config import get_settings

LOGGER = logging.getLogger(__name__)

# GridFS default chunk size is 255 KiB; the milestone requires it explicitly.
GRIDFS_CHUNK_SIZE = 255 * 1024


class MongoManager:
    """Owns the async client, database handle, and GridFS bucket."""

    def __init__(self, uri: str | None = None, database_name: str | None = None) -> None:
        settings = get_settings()
        self._uri = uri or settings.mongodb_uri
        self._database_name = database_name or settings.mongodb_database
        self._client: AsyncMongoClient | None = None
        self._db: AsyncDatabase | None = None
        self._bucket: AsyncGridFSBucket | None = None
        self._indexes_attempted = False

    # -- lifecycle ---------------------------------------------------------

    async def connect(self) -> bool:
        """Create the client, verify connectivity, and ensure indexes.

        Returns ``True`` when the server was reachable. Connection problems
        are logged and re-raised so callers can decide whether startup should
        fail; the FastAPI lifespan keeps the predictor available even when
        MongoDB is temporarily down and surfaces 503s on database routes.
        """
        if self._client is None:
            client = AsyncMongoClient(self._uri)
            database = client[self._database_name]
            self._client = client
            self._db = database
            self._bucket = AsyncGridFSBucket(database, bucket_name="fs")
            LOGGER.info("MongoDB client created for database %r", self._database_name)

        client = self._client
        await client.admin.command("ping")
        await self.ensure_indexes()
        return True

    async def close(self) -> None:
        if self._client is not None:
            await self._client.close()
            self._client = None
            self._db = None
            self._bucket = None
            LOGGER.info("MongoDB client closed")

    # -- indexes -----------------------------------------------------------

    async def ensure_indexes(self) -> None:
        """Create the unique username index and session history indexes.

        Retries after connection failures so a database that comes up after
        application startup still receives its indexes. Permanent failures
        (for example duplicate data blocking a unique index) are logged once
        and are not retried on every request.
        """
        if self._indexes_attempted or self._db is None:
            return
        try:
            await self.users.create_indexes(
                [IndexModel([("username", ASCENDING)], unique=True)]
            )
            await self.sessions.create_indexes(
                [
                    IndexModel([("user_id", ASCENDING)]),
                    IndexModel([("user_id", ASCENDING), ("created_at", DESCENDING)]),
                ]
            )
            # Standard GridFS chunk index (the driver never writes chunks by
            # hand; this only keeps lookups efficient).
            await self._db["fs.chunks"].create_index(
                [("files_id", ASCENDING), ("n", ASCENDING)], unique=True
            )
        except ConnectionFailure:
            LOGGER.warning("MongoDB unreachable while creating indexes; will retry later")
            return
        except PyMongoError:
            LOGGER.exception("Failed to create MongoDB indexes")
            self._indexes_attempted = True
            return
        self._indexes_attempted = True
        LOGGER.info("MongoDB indexes ensured for database %r", self._database_name)

    # -- handles used by route handlers ------------------------------------

    @property
    def client(self) -> AsyncMongoClient:
        if self._client is None:
            raise HTTPException(status_code=503, detail="Database is not available")
        return self._client

    @property
    def users(self):
        if self._db is None:
            raise HTTPException(status_code=503, detail="Database is not available")
        return self._db["users"]

    @property
    def sessions(self):
        if self._db is None:
            raise HTTPException(status_code=503, detail="Database is not available")
        return self._db["sessions"]

    @property
    def bucket(self) -> AsyncGridFSBucket:
        if self._bucket is None:
            raise HTTPException(status_code=503, detail="Database is not available")
        return self._bucket

    @property
    def database(self) -> AsyncDatabase:
        if self._db is None:
            raise HTTPException(status_code=503, detail="Database is not available")
        return self._db

    @property
    def database_name(self) -> str:
        return self._database_name

    async def ping(self) -> bool:
        """Cheap connectivity probe used by the health endpoint."""
        if self._client is None:
            return False
        try:
            await self._client.admin.command("ping")
            return True
        except PyMongoError:
            return False


def get_mongo(app: Any) -> MongoManager:
    """Return the application's :class:`MongoManager` or raise HTTP 503."""
    manager: MongoManager | None = getattr(app.state, "mongo", None)
    if manager is None:
        raise HTTPException(status_code=503, detail="Database is not available")
    return manager


def database_available(app: Any) -> bool:
    manager: MongoManager | None = getattr(app.state, "mongo", None)
    return manager is not None


__all__ = [
    "GRIDFS_CHUNK_SIZE",
    "MongoManager",
    "database_available",
    "get_mongo",
    "get_settings",
]
