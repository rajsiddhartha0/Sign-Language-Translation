import threading
import unittest

import numpy as np

from backend.services.predictor import SignPredictor


class _FakeDetector:
    def __init__(self, hands):
        self.hands = hands
        self.closed = False

    def findHands(self, frame, draw=False):
        return self.hands, frame

    def close(self):
        self.closed = True


class _FakeModel:
    def __init__(self, class_index, class_count=28):
        self.class_index = class_index
        self.class_count = class_count
        self.last_input = None

    def predict(self, input_data, verbose=0):
        self.last_input = input_data.copy()
        probabilities = np.zeros((1, self.class_count), dtype=np.float32)
        probabilities[0, self.class_index] = 0.91
        return probabilities


def _predictor_for(class_index=None, hands=None):
    predictor = object.__new__(SignPredictor)
    predictor._lock = threading.RLock()
    predictor.classes = [chr(value) for value in range(65, 91)] + ["next", "space"]
    predictor.detector = _FakeDetector(hands or [])
    predictor.model = _FakeModel(class_index or 0)
    return predictor


class SignPredictorTests(unittest.TestCase):
    def test_normalization_returns_twenty_one_by_two(self):
        landmarks = [[index, index * 2, 0] for index in range(21)]
        normalized = SignPredictor.normalize_landmarks(landmarks)

        self.assertEqual(normalized.shape, (21, 2))
        self.assertAlmostEqual(float(normalized[:, 0].min()), 0.0, places=5)
        self.assertAlmostEqual(float(normalized[:, 0].max()), 1.0, places=5)
        self.assertAlmostEqual(float(normalized[:, 1].min()), 0.0, places=5)
        self.assertAlmostEqual(float(normalized[:, 1].max()), 1.0, places=5)

    def test_no_hand_returns_required_response(self):
        predictor = _predictor_for()

        result = predictor.predict(np.zeros((32, 32, 3), dtype=np.uint8))

        self.assertIsNone(result.prediction)
        self.assertEqual(result.confidence, 0.0)
        self.assertFalse(result.landmarks_detected)

    def test_detected_hand_uses_normalized_input_and_class(self):
        landmarks = [[index, index * 2, 0] for index in range(21)]
        predictor = _predictor_for(class_index=0, hands=[{"lmList": landmarks}])

        result = predictor.predict(np.zeros((32, 32, 3), dtype=np.uint8))

        self.assertEqual(result.prediction, "A")
        self.assertAlmostEqual(result.confidence, 0.91, places=5)
        self.assertTrue(result.landmarks_detected)
        self.assertEqual(predictor.model.last_input.shape, (1, 21, 2))

    def test_special_classes_keep_their_model_labels(self):
        landmarks = [[index, index * 2, 0] for index in range(21)]
        for index, expected in ((26, "next"), (27, "space")):
            with self.subTest(expected=expected):
                predictor = _predictor_for(class_index=index, hands=[{"lmList": landmarks}])
                result = predictor.predict(np.zeros((32, 32, 3), dtype=np.uint8))
                self.assertEqual(result.prediction, expected)
                self.assertTrue(result.landmarks_detected)


if __name__ == "__main__":
    unittest.main()
