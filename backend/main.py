"""FastAPI application for the SignTranslate web application."""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from backend.config import get_settings
from backend.database import MongoManager
from backend.routers import auth as auth_router
from backend.routers import sessions as sessions_router
from backend.services.predictor import PredictionResult, SignPredictor


LOGGER = logging.getLogger(__name__)
PROJECT_ROOT = Path(__file__).resolve().parents[1]
UI_DIRECTORY = PROJECT_ROOT / "UI"


class PredictionResponse(BaseModel):
    prediction: str | None
    confidence: float = Field(ge=0.0, le=1.0)
    landmarks_detected: bool


def _max_frame_bytes() -> int:
    try:
        return max(1, int(os.getenv("MAX_FRAME_BYTES", str(5 * 1024 * 1024))))
    except ValueError:
        return 5 * 1024 * 1024


def _cors_origins() -> list[str]:
    # Settings resolve CORS_ORIGINS first, then FRONTEND_ORIGIN, then "*".
    return list(get_settings().cors_origins)


def create_app() -> FastAPI:
    """Build the app so startup owns exactly one predictor and Mongo client."""

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        predictor = SignPredictor()
        application.state.predictor = predictor
        LOGGER.info("SignTranslate predictor loaded with %d classes", len(predictor.classes))

        # One shared async MongoDB client + GridFS bucket for every request.
        mongo = MongoManager()
        application.state.mongo = mongo
        settings = get_settings()
        if settings.jwt_secret_is_ephemeral:
            LOGGER.warning(
                "JWT_SECRET_KEY is not set — using an ephemeral development key. "
                "Set JWT_SECRET_KEY in the environment for production deployments."
            )
        try:
            await mongo.connect()
            LOGGER.info("MongoDB connected (database=%s)", mongo.database_name)
        except Exception:  # noqa: BLE001 - keep inference available without a DB
            LOGGER.exception(
                "MongoDB is unavailable — authentication and session routes "
                "will return 503 until it recovers"
            )
        try:
            yield
        finally:
            predictor.close()
            application.state.predictor = None
            await mongo.close()
            application.state.mongo = None

    application = FastAPI(
        title="SignTranslate API",
        description="Real-time ASL alphabet inference powered by the existing local model.",
        version="1.0.0",
        lifespan=lifespan,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins(),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # Authentication and session persistence (protected by get_current_user).
    application.include_router(auth_router.router)
    application.include_router(sessions_router.router)

    @application.get("/health", tags=["system"])
    async def health(request: Request) -> dict[str, str]:
        predictor = getattr(request.app.state, "predictor", None)
        if predictor is None:
            raise HTTPException(status_code=503, detail="Predictor is starting")
        mongo: MongoManager | None = getattr(request.app.state, "mongo", None)
        database_status = "unavailable"
        if mongo is not None:
            database_status = "ok" if await mongo.ping() else "unavailable"
        return {"status": "ok", "database": database_status}

    @application.post(
        "/predict",
        response_model=PredictionResponse,
        tags=["inference"],
        summary="Predict a sign from one browser camera frame",
    )
    async def predict(request: Request, file: UploadFile = File(...)) -> PredictionResponse:
        contents = await file.read(_max_frame_bytes() + 1)
        if not contents:
            raise HTTPException(status_code=400, detail="The uploaded frame is empty")
        if len(contents) > _max_frame_bytes():
            raise HTTPException(status_code=413, detail="The uploaded frame is too large")

        frame = cv2.imdecode(np.frombuffer(contents, dtype=np.uint8), cv2.IMREAD_COLOR)
        if frame is None or frame.size == 0:
            raise HTTPException(status_code=400, detail="The uploaded file is not a valid image")

        predictor: SignPredictor | None = getattr(request.app.state, "predictor", None)
        if predictor is None:
            raise HTTPException(status_code=503, detail="Predictor is not ready")

        try:
            result: PredictionResult = await run_in_threadpool(predictor.predict, frame)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:  # pragma: no cover - defensive API boundary
            LOGGER.exception("Prediction failed")
            raise HTTPException(status_code=500, detail="Prediction failed") from exc

        return PredictionResponse(**result.as_dict())

    if not UI_DIRECTORY.is_dir():
        raise RuntimeError(f"UI directory not found: {UI_DIRECTORY}")

    # Root ("/") and /index.html serve the shared entry router (UI/index.html):
    # it sends signed-in visitors to /dashboard.html and everyone else to
    # /login.html based on the stored jwt_token. The entry router never opens
    # the webcam interface. The JWT lives in browser localStorage, so the
    # backend cannot detect an existing session here; the login page and the
    # protected pages validate any stored token against /auth/me themselves.
    #
    # Login/register/dashboard/live pages plus their JS/CSS assets are served
    # from the UI directory by this final mount, registered after the API
    # routers so /auth/*, /sessions/*, /health, and /predict keep precedence.
    application.mount(
        "/",
        StaticFiles(directory=str(UI_DIRECTORY), html=True),
        name="signtranslate-ui",
    )
    return application


app = create_app()
