# SignTranslate

SignTranslate is a single-repository web application for real-time ASL alphabet translation. The browser owns webcam access and sends JPEG frames to a local FastAPI service. FastAPI runs the existing MediaPipe hand detector and the existing 28-class Keras model; no retraining or separate frontend project is required.

## Supported classes

The preserved model supports:

- `A` through `Z`
- `next` as a commit/advance control signal
- `space` as a word-spacing signal

## Local setup

From the repository root:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
```

Start the combined application:

```powershell
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

The first startup loads TensorFlow and the local MediaPipe hand landmarker, so allow a short initialization period before `/health` becomes available.

Open [http://127.0.0.1:8000](http://127.0.0.1:8000) in a browser. The FastAPI process serves both the API and the `UI` directory.

Camera access requires a secure browser context. `localhost` and `127.0.0.1` are treated as secure by modern browsers; a remote deployment must use HTTPS.

## API

Health check:

```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
```

Prediction endpoint (PowerShell example using a saved JPEG):

```powershell
curl.exe -X POST -F "file=@sample-frame.jpg" http://127.0.0.1:8000/predict
```

`POST /predict` accepts a multipart field named `file` containing a JPEG or PNG image. The response shape is:

```json
{
  "prediction": "A",
  "confidence": 0.94,
  "landmarks_detected": true
}
```

With no detected hand, `prediction` is `null`, confidence is `0`, and `landmarks_detected` is `false`.

## Prediction stability

The browser sends approximately 6–7 frames per second and permits only one prediction request at a time. A label must be seen in three consecutive frames at or above the minimum commit confidence before it becomes a stable sign.

Letters are committed once while they remain held, preventing a stream of identical frames from becoming repeated letters. A `next` signal is never written to the translation; it acts as a boundary and allows a repeated letter to be committed intentionally. A stable `space` adds one space. Low-confidence and no-hand responses remain visible but do not modify the translation.

## Configuration

All paths are repository-relative by default. They can be overridden for a deployment with:

- `MODEL_PATH`
- `CLASSES_PATH`
- `HAND_LANDMARKER_PATH`
- `CORS_ORIGINS` as a comma-separated list
- `MAX_FRAME_BYTES` for the upload limit

The application uses the existing `data collection and training/hand_landmarker.task` asset and does not download a hand model at runtime.

## Validation

Run the focused predictor tests with:

```powershell
python -m unittest discover -s tests -v
```

For the complete local smoke test, start Uvicorn and verify:

```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
```

A blank image submitted to `/predict` should return `prediction: null`, confidence `0`, and `landmarks_detected: false`. A live browser camera test is still required for real hand detection and confidence validation because the repository does not contain a labelled hand-image fixture.

## Docker

Build and run locally after the native application has been validated:

```powershell
docker build -t signtranslate .
docker run --rm -p 8000:8000 signtranslate
```

The image runs FastAPI on port 8000 and serves the same UI and model. Nginx and GCP deployment are intentionally not configured yet; they can be added after local and container validation.

## Project layout

```text
backend/
  main.py
  services/
    predictor.py
model/
  hand_sign_cnn1d_model.keras
  classes.txt
UI/
  index.html
  styles.css
  app.js
```

The original data collection and training scripts remain in the repository for reference. The trained model and class ordering are not modified.
