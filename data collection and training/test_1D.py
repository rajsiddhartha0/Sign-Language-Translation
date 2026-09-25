import cv2
import numpy as np
import tensorflow as tf
from cvzone.HandTrackingModule import HandDetector
import os
from pathlib import Path

# ==========================================
# 1. SET PATHS AND LOAD MODEL
# ==========================================
# Resolve assets from the repository instead of a machine-specific Windows path.
project_root = Path(__file__).resolve().parents[1]
model_dir = Path(os.environ.get("MODEL_DIR", str(project_root / "model")))
if not model_dir.is_absolute():
    model_dir = project_root / model_dir
model_path = model_dir / "hand_sign_cnn1d_model.keras"
classes_path = model_dir / "classes.txt"

print("Loading model...")
model = tf.keras.models.load_model(str(model_path))

print("Loading classes...")
with open(classes_path, "r") as f:
    classes = [line.strip() for line in f.readlines()]

print(f"Loaded {len(classes)} classes: {classes}")

# ==========================================
# 2. SETUP CAMERA & DETECTOR
# ==========================================
cap = cv2.VideoCapture(0)
detector = HandDetector(maxHands=1, detectionCon=0.8)
offset = 20

print("Starting webcam... Press ESC to exit.")

while True:
    success, img = cap.read()
    if not success:
        continue

    imgOutput = img.copy()
    hands, img = detector.findHands(img, draw=True)

    if hands:
        hand = hands[0]
        lmList = hand["lmList"]
        x, y, w, h = hand['bbox']

        # Extract X and Y coordinates
        x_coords = [lm[0] for lm in lmList]
        y_coords = [lm[1] for lm in lmList]

        # Find the bounding box limits
        min_x, min_y = min(x_coords), min(y_coords)
        max_x, max_y = max(x_coords), max(y_coords)

        normalized_list = []

        # Normalize coordinates between 0.0 and 1.0
        for lm in lmList:
            nx = (lm[0] - min_x) / (max_x - min_x + 1e-6)
            ny = (lm[1] - min_y) / (max_y - min_y + 1e-6)
            normalized_list.extend([nx, ny])

        # ==========================================
        # 3. RUN INFERENCE
        # ==========================================
        if len(normalized_list) == 42:
            # Reshape for 1D CNN: (1 batch, 21 timesteps, 2 features)
            input_data = np.array(normalized_list).reshape(1, 21, 2)

            # Predict the sign
            prediction = model.predict(input_data, verbose=0)
            class_index = np.argmax(prediction)
            confidence = prediction[0][class_index]
            predicted_class = classes[class_index]

            # Display Results on the screen
            cv2.rectangle(imgOutput, (x - offset, y - offset - 50),
                          (x - offset + 200, y - offset - 10), (255, 0, 255), cv2.FILLED)
            cv2.putText(imgOutput, f"{predicted_class} ({confidence * 100:.1f}%)",
                        (x, y - 25), cv2.FONT_HERSHEY_COMPLEX, 1, (255, 255, 255), 2)
            cv2.rectangle(imgOutput, (x - offset, y - offset),
                          (x + w + offset, y + h + offset), (255, 0, 255), 4)

    cv2.imshow("Sign Language Detector", imgOutput)

    # Press ESC to exit the window safely
    if cv2.waitKey(1) & 0xFF == 27:
        break

cap.release()
cv2.destroyAllWindows()