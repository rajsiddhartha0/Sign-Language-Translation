import cv2
import csv
import os
from cvzone.HandTrackingModule import HandDetector

# ==========================================
# 1. SETUP CSV FILE
# ==========================================
csv_path = "dataset.csv"
classes = [chr(i) for i in range(ord('A'), ord('Z') + 1)] + ['next', 'space']
current_folder = "A"

if not os.path.exists(csv_path):
    with open(csv_path, mode='w', newline='') as f:
        writer = csv.writer(f)
        headers = ['label'] + [f'{axis}{i}' for i in range(21) for axis in ('x', 'y')]
        writer.writerow(headers)


def get_count(label):
    if not os.path.exists(csv_path): return 0
    with open(csv_path, mode='r') as f:
        return sum(1 for row in csv.reader(f) if row and row[0] == label)


count = get_count(current_folder)

# Standard 21-point skeletal connections
connections = [
    (0, 1), (1, 2), (2, 3), (3, 4),
    (0, 5), (5, 6), (6, 7), (7, 8),
    (5, 9), (9, 10), (10, 11), (11, 12),
    (9, 13), (13, 14), (14, 15), (15, 16),
    (13, 17), (17, 18), (18, 19), (19, 20),
    (0, 17)
]

# ==========================================
# 2. CAMERA AND DETECTOR
# ==========================================
cap = cv2.VideoCapture(0)
detector = HandDetector(maxHands=1, detectionCon=0.8)

while True:
    success, img = cap.read()
    if not success: continue

    cv2.putText(img, f"Class: {current_folder} | Count: {count}", (20, 50),
                cv2.FONT_HERSHEY_SIMPLEX, 1, (255, 0, 0), 2)

    hands, img = detector.findHands(img, draw=True)

    normalized_list = []

    if hands:
        hand = hands[0]
        lmList = hand["lmList"]

        # --- DRAW SKELETON ON LIVE FEED ---
        # 1. Draw the connecting lines
        for connection in connections:
            idx1, idx2 = connection
            x1, y1 = int(lmList[idx1][0]), int(lmList[idx1][1])
            x2, y2 = int(lmList[idx2][0]), int(lmList[idx2][1])
            cv2.line(img, (x1, y1), (x2, y2), (0, 255, 0), 2)

        # 2. Draw the points
        for lm in lmList:
            cx, cy = int(lm[0]), int(lm[1])
            cv2.circle(img, (cx, cy), 5, (0, 255, 255), cv2.FILLED)
        # ----------------------------------

        # Extract X and Y coordinates
        x_coords = [lm[0] for lm in lmList]
        y_coords = [lm[1] for lm in lmList]

        # Find the bounding box limits
        min_x, min_y = min(x_coords), min(y_coords)
        max_x, max_y = max(x_coords), max(y_coords)

        # Normalize coordinates between 0.0 and 1.0
        for lm in lmList:
            nx = (lm[0] - min_x) / (max_x - min_x + 1e-6)
            ny = (lm[1] - min_y) / (max_y - min_y + 1e-6)
            normalized_list.extend([nx, ny])

    cv2.imshow('Image', img)

    # ==========================================
    # 3. CONTROLS (Save or Switch Class)
    # ==========================================
    key = cv2.waitKey(1) & 0xFF

    if key == ord("s"):
        if hands and len(normalized_list) == 42:
            with open(csv_path, mode='a', newline='') as f:
                writer = csv.writer(f)
                writer.writerow([current_folder] + normalized_list)
            count += 1
            print(f"Saved coordinate data for: {current_folder}")

    elif key == ord("n"):
        current_index = classes.index(current_folder)
        current_folder = classes[(current_index + 1) % len(classes)]
        count = get_count(current_folder)
        print(f"Switched to: {current_folder}")

    elif key == 27:  # ESC
        break

cap.release()
cv2.destroyAllWindows()