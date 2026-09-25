"""Reusable hand-landmark and SignTranslate model inference."""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

import numpy as np
import tensorflow as tf
from cvzone.HandTrackingModule import HandDetector


PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MODEL_PATH = PROJECT_ROOT / "model" / "hand_sign_cnn1d_model.keras"
DEFAULT_CLASSES_PATH = PROJECT_ROOT / "model" / "classes.txt"
DEFAULT_HAND_LANDMARKER_PATH = (
    PROJECT_ROOT / "data collection and training" / "hand_landmarker.task"
)


def _resolve_configured_path(environment_name: str, default: Path) -> Path:
    """Resolve an optional relative path against the repository root."""
    configured = os.getenv(environment_name)
    if not configured:
        return default

    path = Path(configured).expanduser()
    if not path.is_absolute():
        path = PROJECT_ROOT / path
    return path


class _ConfiguredHandDetector(HandDetector):
    """Use cvzone's detector without its implicit current-directory download."""

    def __init__(
        self,
        model_asset_path: Path,
        *,
        max_hands: int = 1,
        detection_confidence: float = 0.8,
        min_tracking_confidence: float = 0.5,
    ) -> None:
        # cvzone 2.x resolves this class attribute when constructing the
        # MediaPipe task. An absolute path also prevents a runtime download.
        self.MODEL_NAME = str(model_asset_path)
        super().__init__(
            maxHands=max_hands,
            detectionCon=detection_confidence,
            minTrackCon=min_tracking_confidence,
        )

    def close(self) -> None:
        """Release the underlying MediaPipe task when the app shuts down."""
        underlying = getattr(self, "detector", None)
        if underlying is not None and hasattr(underlying, "close"):
            underlying.close()
        self.detector = None


@dataclass(frozen=True)
class PredictionResult:
    """The stable API-facing result of one frame prediction."""

    prediction: str | None
    confidence: float
    landmarks_detected: bool

    def as_dict(self) -> dict[str, Any]:
        return {
            "prediction": self.prediction,
            "confidence": self.confidence,
            "landmarks_detected": self.landmarks_detected,
        }


class SignPredictor:
    """Load the existing model and detector once, then run frame inference."""

    def __init__(
        self,
        model_path: str | Path | None = None,
        classes_path: str | Path | None = None,
        hand_landmarker_path: str | Path | None = None,
        *,
        max_hands: int = 1,
        detection_confidence: float = 0.8,
    ) -> None:
        self.model_path = Path(model_path) if model_path else _resolve_configured_path(
            "MODEL_PATH", DEFAULT_MODEL_PATH
        )
        self.classes_path = Path(classes_path) if classes_path else _resolve_configured_path(
            "CLASSES_PATH", DEFAULT_CLASSES_PATH
        )
        self.hand_landmarker_path = (
            Path(hand_landmarker_path)
            if hand_landmarker_path
            else _resolve_configured_path(
                "HAND_LANDMARKER_PATH", DEFAULT_HAND_LANDMARKER_PATH
            )
        )

        self._lock = threading.RLock()
        if not self.hand_landmarker_path.is_file():
            raise FileNotFoundError(
                f"Hand landmarker asset not found: {self.hand_landmarker_path}"
            )
        self.classes = self._load_classes()
        self.model = self._load_model()
        self.detector = _ConfiguredHandDetector(
            self.hand_landmarker_path,
            max_hands=max_hands,
            detection_confidence=detection_confidence,
        )

    def _load_classes(self) -> list[str]:
        if not self.classes_path.is_file():
            raise FileNotFoundError(f"Class file not found: {self.classes_path}")

        classes = [
            line.strip()
            for line in self.classes_path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        if len(classes) != 28:
            raise ValueError(
                f"Expected 28 model classes, found {len(classes)} in {self.classes_path}"
            )
        return classes

    def _load_model(self) -> Any:
        if not self.model_path.is_file():
            raise FileNotFoundError(f"Model file not found: {self.model_path}")

        model = tf.keras.models.load_model(str(self.model_path), compile=False)
        output_shape = getattr(model, "output_shape", None)
        if isinstance(output_shape, list):
            output_shape = output_shape[0] if output_shape else None
        try:
            output_width = int(output_shape[-1])
        except (TypeError, IndexError, ValueError) as exc:
            raise ValueError("The Keras model does not expose a class output shape") from exc

        if output_width != len(self.classes):
            raise ValueError(
                f"Model output width ({output_width}) does not match "
                f"the class file ({len(self.classes)})"
            )
        return model

    @staticmethod
    def normalize_landmarks(landmarks: Sequence[Sequence[float]]) -> np.ndarray:
        """Apply the exact min/max normalization used during data collection."""
        coordinates = np.asarray(landmarks, dtype=np.float32)
        if (
            coordinates.ndim != 2
            or coordinates.shape[0] != 21
            or coordinates.shape[1] < 2
        ):
            raise ValueError("Expected 21 landmarks with at least x and y coordinates")

        xy = coordinates[:, :2]
        min_x = np.min(xy[:, 0])
        max_x = np.max(xy[:, 0])
        min_y = np.min(xy[:, 1])
        max_y = np.max(xy[:, 1])

        normalized_x = (xy[:, 0] - min_x) / (max_x - min_x + 1e-6)
        normalized_y = (xy[:, 1] - min_y) / (max_y - min_y + 1e-6)
        return np.column_stack((normalized_x, normalized_y)).astype(np.float32)

    @staticmethod
    def _no_hand_result() -> PredictionResult:
        return PredictionResult(prediction=None, confidence=0.0, landmarks_detected=False)

    def predict(self, frame: np.ndarray) -> PredictionResult:
        """Detect one hand and classify its normalized 21-point landmark sequence."""
        if not isinstance(frame, np.ndarray) or frame.size == 0:
            raise ValueError("A decoded image frame is required")

        # cvzone's video landmarker maintains a timestamp and is not intended
        # to be called concurrently for the same detector instance.
        with self._lock:
            hands, _ = self.detector.findHands(frame, draw=False)
            if not hands:
                return self._no_hand_result()

            landmarks = hands[0].get("lmList") if isinstance(hands[0], dict) else None
            if not landmarks or len(landmarks) != 21:
                return self._no_hand_result()

            try:
                normalized = self.normalize_landmarks(landmarks)
            except (TypeError, ValueError):
                return self._no_hand_result()

            input_data = normalized.reshape(1, 21, 2)
            raw_prediction = self.model.predict(input_data, verbose=0)
            if isinstance(raw_prediction, (list, tuple)):
                raw_prediction = raw_prediction[0]
            probabilities = np.asarray(raw_prediction, dtype=np.float32)
            if probabilities.ndim == 1:
                probabilities = probabilities.reshape(1, -1)
            if probabilities.ndim != 2 or probabilities.shape[1] != len(self.classes):
                raise RuntimeError("The model returned an unexpected prediction shape")
            if not np.isfinite(probabilities).all():
                raise RuntimeError("The model returned a non-finite prediction")

            class_index = int(np.argmax(probabilities[0]))
            confidence = float(np.clip(probabilities[0, class_index], 0.0, 1.0))
            return PredictionResult(
                prediction=self.classes[class_index],
                confidence=confidence,
                landmarks_detected=True,
            )

    def close(self) -> None:
        with self._lock:
            if self.detector is not None:
                self.detector.close()
                self.detector = None

    def __enter__(self) -> "SignPredictor":
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()
