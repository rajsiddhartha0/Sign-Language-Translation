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
    configured = os.getenv("CORS_ORIGINS", "*")
    origins = [origin.strip() for origin in configured.split(",") if origin.strip()]
    return origins or ["*"]


def create_app() -> FastAPI:
    """Build the app so startup owns exactly one predictor instance."""

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        predictor = SignPredictor()
        application.state.predictor = predictor
        LOGGER.info("SignTranslate predictor loaded with %d classes", len(predictor.classes))
        try:
            yield
        finally:
            predictor.close()
            application.state.predictor = None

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

    @application.get("/health", tags=["system"])
    async def health(request: Request) -> dict[str, str]:
        predictor = getattr(request.app.state, "predictor", None)
        if predictor is None:
            raise HTTPException(status_code=503, detail="Predictor is starting")
        return {"status": "ok"}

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

    # API routes are registered before the catch-all static mount.
    application.mount(
        "/",
        StaticFiles(directory=str(UI_DIRECTORY), html=True),
        name="signtranslate-ui",
    )
    return application


app = create_app()
