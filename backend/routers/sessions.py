"""Authenticated session persistence: save, history, and video streaming.

Every route is protected by ``get_current_user`` and every database query is
filtered by the authenticated user's id, so one account can never read or
stream another account's sessions or videos.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Annotated, AsyncIterator

from bson import ObjectId
from bson.errors import InvalidId
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import StreamingResponse
from gridfs.errors import NoFile
from pydantic import BaseModel
from pymongo import DESCENDING
from pymongo.errors import PyMongoError

from backend.config import get_settings
from backend.database import GRIDFS_CHUNK_SIZE, get_mongo
from backend.security import CurrentUser, get_current_user

LOGGER = logging.getLogger(__name__)

router = APIRouter(prefix="/sessions", tags=["sessions"])

# Only browser recordings are accepted.
ALLOWED_VIDEO_MIME_EXTENSIONS = {"video/webm": ".webm", "video/mp4": ".mp4"}
MAX_TRANSLATION_LENGTH = 4000
MAX_TITLE_LENGTH = 120
STREAM_BUFFER_BYTES = 64 * 1024
UPLOAD_SLACK_BYTES = 64 * 1024  # multipart framing allowance for early 413s


class SessionRecordResponse(BaseModel):
    id: str
    title: str
    translation_text: str
    video_id: str | None
    created_at: str | None
    has_video: bool


class HistoryResponse(BaseModel):
    sessions: list[SessionRecordResponse]
    total: int
    skip: int
    limit: int


def _normalize_mime(content_type: str | None) -> str:
    if not content_type:
        return ""
    return content_type.split(";", 1)[0].strip().lower()


def _isoformat(value: datetime | None) -> str | None:
    if not isinstance(value, datetime):
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    else:
        value = value.astimezone(timezone.utc)
    return value.isoformat(timespec="seconds").replace("+00:00", "Z")


def _parse_object_id(raw: str, *, label: str) -> ObjectId:
    try:
        return ObjectId(raw)
    except (InvalidId, TypeError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid {label}") from exc


def _session_to_dict(document: dict) -> SessionRecordResponse:
    video_id = document.get("video_id")
    return SessionRecordResponse(
        id=str(document["_id"]),
        title=document.get("title") or "Untitled session",
        translation_text=document.get("translation_text", ""),
        video_id=str(video_id) if video_id is not None else None,
        created_at=_isoformat(document.get("created_at")),
        has_video=video_id is not None,
    )


def _parse_range_header(header: str, length: int) -> tuple[int, int] | None:
    """Return an inclusive ``(start, end)`` range, ``None`` when the header
    should be ignored, or raise 416 when the range cannot be satisfied."""
    if not header.startswith("bytes="):
        return None
    spec = header[len("bytes="):].strip()
    if "," in spec:
        # Multi-range requests are unusual for video; serve the full file.
        return None
    parts = spec.split("-")
    if len(parts) != 2:
        return None
    start_raw, end_raw = parts[0].strip(), parts[1].strip()

    def unsatisfiable() -> HTTPException:
        return HTTPException(
            status_code=416,
            detail="Requested range is not satisfiable",
            headers={"Content-Range": f"bytes */{length}"},
        )

    if not start_raw:
        # Suffix range: "bytes=-N" requests the final N bytes.
        try:
            suffix = int(end_raw)
        except ValueError:
            return None
        if suffix <= 0 or length == 0:
            raise unsatisfiable()
        start = max(0, length - suffix)
        end = length - 1
        return start, end

    try:
        start = int(start_raw)
    except ValueError:
        return None
    if start < 0:
        return None
    if end_raw:
        try:
            end = int(end_raw)
        except ValueError:
            return None
        if end < start:
            # Malformed relation: RFC 7233 says ignore the header.
            return None
        end = min(end, length - 1)
    else:
        end = length - 1
    if start >= length:
        raise unsatisfiable()
    return start, end


@router.post(
    "/save",
    response_model=SessionRecordResponse,
    status_code=201,
    summary="Upload a recorded session video and its finalized translation",
)
async def save_session(
        request: Request,
        translation_text: Annotated[str, Form(max_length=MAX_TRANSLATION_LENGTH)],
        video: Annotated[UploadFile, File()],
        title: Annotated[str | None, Form(max_length=MAX_TITLE_LENGTH)] = None,
        user: CurrentUser = Depends(get_current_user),
) -> SessionRecordResponse:
    settings = get_settings()

    translation = translation_text.strip()
    if not translation:
        raise HTTPException(400, "translation_text must not be empty")

    mime = _normalize_mime(video.content_type)
    if mime not in ALLOWED_VIDEO_MIME_EXTENSIONS:
        raise HTTPException(
            status_code=415,
            detail="Only WebM or MP4 recordings can be uploaded",
        )

    # Cheap rejection before a single byte reaches GridFS.
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit():
        if int(content_length) > settings.max_video_upload_bytes + UPLOAD_SLACK_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"Recording exceeds the {settings.max_video_upload_mb} MB upload limit",
            )

    mongo = get_mongo(request.app)
    now = datetime.now(timezone.utc)
    session_id = ObjectId()
    final_title = title.strip() if title else ""
    if not final_title:
        final_title = f"ASL Session {now.strftime('%Y-%m-%d %H:%M')}"

    filename = f"session-{session_id}{ALLOWED_VIDEO_MIME_EXTENSIONS[mime]}"
    metadata = {
        "user_id": user.id_str,
        "content_type": mime,
        "session_id": str(session_id),
    }

    # Pre-generate the GridFS file id so the session document can reference
    # it even though AsyncGridIn.close() returns no value.
    file_id = ObjectId()
    grid_in = None
    try:
        grid_in = mongo.bucket.open_upload_stream_with_id(
            file_id,
            filename,
            chunk_size_bytes=GRIDFS_CHUNK_SIZE,
            metadata=metadata,
        )
        total = 0
        while True:
            chunk = await video.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > settings.max_video_upload_bytes:
                await grid_in.abort()
                grid_in = None
                raise HTTPException(
                    status_code=413,
                    detail=f"Recording exceeds the {settings.max_video_upload_mb} MB upload limit",
                )
            await grid_in.write(chunk)

        if total == 0:
            await grid_in.abort()
            grid_in = None
            raise HTTPException(status_code=400, detail="The recorded video is empty")

        await grid_in.close()
        grid_in = None
    except HTTPException:
        raise
    except PyMongoError as exc:
        if grid_in is not None:
            try:
                await grid_in.abort()
            except PyMongoError:  # pragma: no cover - best-effort cleanup
                LOGGER.warning("Failed to abort a partial GridFS upload", exc_info=True)
        LOGGER.warning("GridFS upload failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc
    finally:
        await video.close()

    document = {
        "_id": session_id,
        "user_id": user.id,
        "title": final_title,
        "translation_text": translation,
        "video_id": file_id,
        "created_at": now,
    }
    try:
        await mongo.sessions.insert_one(document)
    except PyMongoError as exc:
        # Mongo metadata and GridFS are not atomic together; remove the
        # uploaded file so a failed save does not leave an orphan.
        try:
            await mongo.bucket.delete(file_id)
        except (PyMongoError, NoFile):  # pragma: no cover - best-effort cleanup
            LOGGER.warning(
                "Orphaned GridFS file %s could not be deleted after a failed save",
                file_id,
                exc_info=True,
            )
        LOGGER.warning("Session insert failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc

    return SessionRecordResponse(
        id=str(session_id),
        title=final_title,
        translation_text=translation,
        video_id=str(file_id),
        created_at=_isoformat(now),
        has_video=True,
    )


@router.get(
    "/history",
    response_model=HistoryResponse,
    summary="List the authenticated user's sessions, newest first",
)
async def session_history(
        request: Request,
        limit: Annotated[int, Query(ge=1, le=100)] = 20,
        skip: Annotated[int, Query(ge=0, le=10_000)] = 0,
        user: CurrentUser = Depends(get_current_user),
) -> HistoryResponse:
    mongo = get_mongo(request.app)
    try:
        cursor = (
            mongo.sessions.find({"user_id": user.id})
            .sort("created_at", DESCENDING)
            .skip(skip)
            .limit(limit)
        )
        documents = [document async for document in cursor]
        total = await mongo.sessions.count_documents({"user_id": user.id})
    except PyMongoError as exc:
        LOGGER.warning("History lookup failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc

    return HistoryResponse(
        sessions=[_session_to_dict(document) for document in documents],
        total=total,
        skip=skip,
        limit=limit,
    )


@router.get(
    "/video/{video_id}",
    summary="Stream one of the authenticated user's recorded videos",
)
async def stream_video(
        request: Request,
        video_id: str,
        user: CurrentUser = Depends(get_current_user),
) -> StreamingResponse:
    object_id = _parse_object_id(video_id, label="video identifier")
    mongo = get_mongo(request.app)

    # Ownership is enforced in the database query: another user's video id
    # looks exactly like a missing one.
    try:
        session = await mongo.sessions.find_one(
            {"video_id": object_id, "user_id": user.id}
        )
    except PyMongoError as exc:
        LOGGER.warning("Video ownership lookup failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc
    if session is None:
        raise HTTPException(404, "Video not found")

    try:
        grid_out = await mongo.bucket.open_download_stream(object_id)
    except NoFile as exc:
        raise HTTPException(404, "Video not found") from exc
    except PyMongoError as exc:
        LOGGER.warning("GridFS open failed: %s", exc)
        raise HTTPException(503, "Database is not available") from exc

    length = int(grid_out.length or 0)
    metadata_content_type = (grid_out.metadata or {}).get("content_type")
    content_type = (
            grid_out.content_type
            or (metadata_content_type if isinstance(metadata_content_type, str) else "")
            or "application/octet-stream"
    )

    start, end = 0, max(length - 1, 0)
    status_code = 200
    range_header = request.headers.get("range")
    if range_header and length > 0:
        parsed = _parse_range_header(range_header, length)
        if parsed is not None:
            start, end = parsed
            status_code = 206
    elif range_header and length == 0:
        raise HTTPException(
            status_code=416,
            detail="Requested range is not satisfiable",
            headers={"Content-Range": "bytes */0"},
        )

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(max(end - start + 1, 0)),
        "Cache-Control": "private, max-age=3600",
    }
    if status_code == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{length}"

    async def body() -> AsyncIterator[bytes]:
        try:
            if start:
                await grid_out.seek(start)
            remaining = max(end - start + 1, 0)
            while remaining > 0:
                data = await grid_out.read(min(STREAM_BUFFER_BYTES, remaining))
                if not data:
                    break
                remaining -= len(data)
                yield data
        finally:
            await grid_out.close()

    return StreamingResponse(
        body(),
        status_code=status_code,
        media_type=content_type,
        headers=headers,
    )
