/* global window, document, navigator, fetch, FormData, SpeechSynthesisUtterance */

(() => {
    "use strict";

    const API_BASE = window.SIGNTRANSLATE_API_BASE || "";
    const PREDICTION_DELAY_MS = 150;
    const HEALTH_INTERVAL_MS = 5000;
    const MIN_COMMIT_CONFIDENCE = 0.65;
    const STABLE_SAMPLE_COUNT = 3;
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

    const $ = (id) => document.getElementById(id);
    const dom = {
        connectionStatus: $("connectionStatus"),
        connectionLabel: $("connectionLabel"),
        retryConnection: $("retryConnection"),
        backendAlert: $("backendAlert"),
        retryAlert: $("retryAlert"),
        webcam: $("webcam"),
        startCameraButton: $("startCameraButton"),
        pauseCameraButton: $("pauseCameraButton"),
        stopCameraButton: $("stopCameraButton"),
        predictionCard: $("predictionCard"),
        detectedSign: $("detectedSign"),
        predictionHint: $("predictionHint"),
        signState: $("signState"),
        confidenceValue: $("confidenceValue"),
        confidenceTrack: $("confidenceTrack"),
        confidenceBar: $("confidenceBar"),
        confidenceState: $("confidenceState"),
        translationText: $("translationText"),
        clearButton: $("clearButton"),
        backspaceButton: $("backspaceButton"),
        copyButton: $("copyButton"),
        speakButton: $("speakButton"),
        actionStatus: $("actionStatus"),
        alphabetGrid: $("alphabetGrid"),
    };

    let mediaStream = null;
    let cameraRunning = false;
    let cameraPaused = false;
    let cameraRequestId = 0;
    let predictionTimer = null;
    let predictionInFlight = false;
    let healthTimer = null;
    let healthCheckInFlight = false;
    let candidate = null;
    let lastCommittedLetter = null;
    let nextArmed = false;
    let translation = "";
    const captureCanvas = document.createElement("canvas");
    const captureContext = captureCanvas.getContext("2d");

    function setConnection(state) {
        const labels = {
            connected: "Connected",
            connecting: "Connecting...",
            disconnected: "Disconnected",
        };
        dom.connectionStatus.className = `connection-status is-${state}`;
        dom.connectionLabel.textContent = labels[state] || labels.connecting;
        dom.retryConnection.hidden = state !== "disconnected";
        dom.backendAlert.hidden = state !== "disconnected";
    }

    function setActionStatus(message) {
        dom.actionStatus.textContent = message;
    }

    function updateCameraControls() {
        dom.startCameraButton.disabled = cameraRunning && !cameraPaused;
        dom.startCameraButton.innerHTML = cameraPaused
            ? '<span aria-hidden="true">▶</span> Resume'
            : '<span aria-hidden="true">▶</span> Start Camera';
        dom.pauseCameraButton.disabled = !cameraRunning || cameraPaused;
        dom.stopCameraButton.disabled = !cameraRunning;
    }

    function updateTranslationView() {
        const hasTranslation = translation.length > 0;
        dom.translationText.textContent = hasTranslation
            ? translation
            : "Your translation will appear here";
        dom.translationText.classList.toggle("is-empty", !hasTranslation);
        dom.clearButton.disabled = !hasTranslation;
        dom.backspaceButton.disabled = !hasTranslation;
        dom.copyButton.disabled = !hasTranslation;
        dom.speakButton.disabled = !hasTranslation || !("speechSynthesis" in window);
    }

    function updateAlphabet(activeLetter) {
        dom.alphabetGrid.querySelectorAll(".alphabet-key").forEach((key) => {
            key.classList.toggle("is-active", key.dataset.letter === activeLetter);
        });
    }

    function updatePredictionDisplay(result) {
        const hasHand = Boolean(result.landmarks_detected && result.prediction);
        const label = hasHand ? String(result.prediction) : null;
        const confidence = Math.max(0, Math.min(1, Number(result.confidence) || 0));
        const percentage = Math.round(confidence * 100);
        const isSpecial = label === "next" || label === "space";
        const isLowConfidence = hasHand && confidence < MIN_COMMIT_CONFIDENCE;

        dom.detectedSign.textContent = label ? label.toUpperCase() : "—";
        dom.detectedSign.classList.remove("is-changing", "is-special", "is-low");
        void dom.detectedSign.offsetWidth;
        if (label) {
            dom.detectedSign.classList.add("is-changing");
            if (isSpecial) dom.detectedSign.classList.add("is-special");
            if (isLowConfidence) dom.detectedSign.classList.add("is-low");
        }

        dom.confidenceValue.textContent = hasHand ? `${percentage}%` : "—";
        dom.confidenceBar.style.width = hasHand ? `${percentage}%` : "0%";
        dom.confidenceBar.classList.toggle("is-low", isLowConfidence);
        dom.confidenceTrack.setAttribute("aria-valuenow", String(hasHand ? percentage : 0));

        if (!hasHand) {
            dom.signState.textContent = cameraPaused ? "Paused" : "Waiting";
            dom.signState.className = "state-label";
            dom.predictionHint.textContent = cameraPaused
                ? "Resume the camera to continue"
                : "Show your hand to the camera";
            dom.confidenceState.textContent = cameraPaused
                ? "Prediction loop is paused"
                : "Waiting for a hand";
            updateAlphabet(null);
        } else if (isLowConfidence) {
            dom.signState.textContent = "Low confidence";
            dom.signState.className = "state-label is-warn";
            dom.predictionHint.textContent = "Hold the sign steadier to commit it";
            dom.confidenceState.textContent = "Prediction is visible, but not ready to commit";
            updateAlphabet(isSpecial ? null : label);
        } else {
            dom.signState.textContent = isSpecial ? "Control signal" : "Stable candidate";
            dom.signState.className = "state-label is-good";
            dom.predictionHint.textContent = isSpecial
                ? label === "space"
                    ? "Stable space signal detected"
                    : "Stable next signal detected"
                : "Hold steady for a moment";
            dom.confidenceState.textContent = isSpecial
                ? "Control signal ready"
                : "Confidence is high enough to stabilize";
            updateAlphabet(isSpecial ? null : label);
        }
    }

    function commitLetter(label) {
        const canRepeat = nextArmed && label === lastCommittedLetter;
        if (label === lastCommittedLetter && !canRepeat) {
            setActionStatus(`${label} is already added — use NEXT for a repeat`);
            return;
        }

        translation += label;
        lastCommittedLetter = label;
        nextArmed = false;
        updateTranslationView();
        setActionStatus(`${label} committed to translation`);
    }

    function addStableSpace() {
        if (!translation || translation.endsWith(" ")) {
            setActionStatus("Space is ready — sign a letter first");
            updateTranslationView();
            return;
        }
        translation += " ";
        lastCommittedLetter = null;
        nextArmed = false;
        updateTranslationView();
        setActionStatus("Space added to translation");
    }

    function handleStablePrediction(label) {
        if (label === "space") {
            addStableSpace();
            return;
        }

        if (label === "next") {
            if (!nextArmed) {
                setActionStatus("NEXT received — ready for the next sign");
            } else {
                setActionStatus("NEXT is armed — show the next sign");
            }
            nextArmed = true;
            return;
        }

        commitLetter(label);
    }

    function registerStableCandidate(result) {
        const hasHand = Boolean(result.landmarks_detected && result.prediction);
        if (!hasHand) {
            candidate = null;
            return;
        }

        const label = String(result.prediction);
        const confidence = Math.max(0, Math.min(1, Number(result.confidence) || 0));
        if (confidence < MIN_COMMIT_CONFIDENCE) {
            candidate = null;
            return;
        }

        if (candidate && candidate.label === label) {
            candidate.count += 1;
            candidate.confidence = Math.max(candidate.confidence, confidence);
        } else {
            candidate = {label, confidence, count: 1};
        }

        if (candidate.count >= STABLE_SAMPLE_COUNT) {
            const stableCandidate = candidate;
            candidate = null;
            handleStablePrediction(stableCandidate.label);
        }
    }

    function resetCandidate() {
        candidate = null;
    }

    function processPrediction(result) {
        updatePredictionDisplay(result);
        registerStableCandidate(result);
    }

    function schedulePrediction(delay = PREDICTION_DELAY_MS) {
        window.clearTimeout(predictionTimer);
        if (!cameraRunning || cameraPaused) return;

        predictionTimer = window.setTimeout(() => {
            if (!cameraRunning || cameraPaused) return;
            if (predictionInFlight) {
                schedulePrediction(PREDICTION_DELAY_MS);
                return;
            }
            captureAndPredict();
        }, delay);
    }

    async function fetchWithTimeout(url, options = {}, timeoutMs = 7000) {
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(url, {...options, signal: controller.signal});
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    async function captureAndPredict() {
        if (!cameraRunning || cameraPaused || !captureContext) {
            schedulePrediction();
            return;
        }
        if (dom.webcam.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
            schedulePrediction();
            return;
        }

        predictionInFlight = true;
        const requestId = cameraRequestId;
        const width = dom.webcam.videoWidth;
        const height = dom.webcam.videoHeight;
        if (!width || !height) {
            predictionInFlight = false;
            schedulePrediction();
            return;
        }

        captureCanvas.width = width;
        captureCanvas.height = height;
        // Draw the unmirrored video frame. CSS mirrors only the visible preview.
        captureContext.drawImage(dom.webcam, 0, 0, width, height);
        const blob = await new Promise((resolve) => captureCanvas.toBlob(resolve, "image/jpeg", 0.82));
        if (!blob || requestId !== cameraRequestId || !cameraRunning || cameraPaused) {
            predictionInFlight = false;
            if (requestId === cameraRequestId) schedulePrediction();
            return;
        }

        const formData = new FormData();
        formData.append("file", blob, "frame.jpg");

        try {
            const response = await fetchWithTimeout(`${API_BASE}/predict`, {
                method: "POST",
                body: formData,
            }, 10000);
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(payload.detail || `Prediction failed (${response.status})`);
            }
            if (requestId === cameraRequestId) {
                setConnection("connected");
                processPrediction(payload);
            }
        } catch (error) {
            if (requestId === cameraRequestId) {
                setConnection("disconnected");
                setActionStatus("Prediction paused until the backend reconnects");
            }
        } finally {
            predictionInFlight = false;
            if (requestId === cameraRequestId) schedulePrediction();
        }
    }

    function releaseCamera() {
        if (mediaStream) {
            mediaStream.getTracks().forEach((track) => track.stop());
        }
        mediaStream = null;
        dom.webcam.srcObject = null;
    }

    async function startCamera() {
        if (cameraRunning && cameraPaused) {
            cameraPaused = false;
            updateCameraControls();
            schedulePrediction(0);
            return;
        }
        if (cameraRunning) return;

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setActionStatus("Camera access is unavailable in this browser");
            return;
        }

        const requestId = ++cameraRequestId;
        setActionStatus("Requesting camera access…");
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {
                    facingMode: "user",
                    width: {ideal: 1280},
                    height: {ideal: 720},
                },
            });

            if (requestId !== cameraRequestId) {
                stream.getTracks().forEach((track) => track.stop());
                return;
            }

            mediaStream = stream;
            dom.webcam.srcObject = stream;
            await dom.webcam.play();
            cameraRunning = true;
            cameraPaused = false;
            updateCameraControls();
            setActionStatus("Camera ready — show a sign");
            schedulePrediction(0);
        } catch (error) {
            const name = error && error.name;
            const messages = {
                NotAllowedError: "Camera access was not allowed",
                PermissionDeniedError: "Camera access was not allowed",
                NotFoundError: "No camera was detected",
                DevicesNotFoundError: "No camera was detected",
                NotReadableError: "The camera is already in use",
            };
            setActionStatus(messages[name] || "Camera unavailable — check browser permissions");
            updateCameraControls();
        }
    }

    function pauseCamera() {
        if (!cameraRunning) return;
        cameraPaused = true;
        window.clearTimeout(predictionTimer);
        resetCandidate();
        updateCameraControls();
        updatePredictionDisplay({prediction: null, confidence: 0, landmarks_detected: false});
        setActionStatus("Camera paused");
    }

    function stopCamera() {
        cameraRequestId += 1;
        cameraRunning = false;
        cameraPaused = false;
        window.clearTimeout(predictionTimer);
        resetCandidate();
        releaseCamera();
        updateCameraControls();
        updatePredictionDisplay({prediction: null, confidence: 0, landmarks_detected: false});
        setActionStatus("Camera stopped");
    }

    async function fetchHealth() {
        if (healthCheckInFlight) return;
        healthCheckInFlight = true;
        if (!dom.connectionStatus.classList.contains("is-connected")) {
            setConnection("connecting");
        }

        try {
            const response = await fetchWithTimeout(`${API_BASE}/health`, {cache: "no-store"}, 5000);
            if (!response.ok) throw new Error(`Health check failed (${response.status})`);
            setConnection("connected");
        } catch (error) {
            setConnection("disconnected");
        } finally {
            healthCheckInFlight = false;
        }
    }

    async function copyTranslation() {
        if (!translation) return;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(translation);
            } else {
                const helper = document.createElement("textarea");
                helper.value = translation;
                helper.setAttribute("readonly", "");
                helper.style.position = "fixed";
                helper.style.opacity = "0";
                document.body.appendChild(helper);
                helper.select();
                document.execCommand("copy");
                helper.remove();
            }
            const original = dom.copyButton.textContent;
            dom.copyButton.textContent = "Copied";
            setActionStatus("Translation copied to clipboard");
            window.setTimeout(() => {
                dom.copyButton.textContent = original;
            }, 1200);
        } catch (error) {
            setActionStatus("Copy was blocked by the browser");
        }
    }

    function speakTranslation() {
        if (!translation || !("speechSynthesis" in window)) return;
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(translation);
        utterance.lang = "en-US";
        utterance.rate = 0.95;
        window.speechSynthesis.speak(utterance);
        setActionStatus("Speaking translation");
    }

    function clearTranslation() {
        translation = "";
        lastCommittedLetter = null;
        nextArmed = false;
        resetCandidate();
        updateTranslationView();
        setActionStatus("Translation cleared");
    }

    function backspaceTranslation() {
        if (!translation) return;
        translation = Array.from(translation).slice(0, -1).join("");
        lastCommittedLetter = null;
        nextArmed = false;
        resetCandidate();
        updateTranslationView();
        setActionStatus("Last character removed");
    }

    function buildAlphabet() {
        const fragment = document.createDocumentFragment();
        ALPHABET.forEach((letter) => {
            const key = document.createElement("span");
            key.className = "alphabet-key";
            key.dataset.letter = letter;
            key.textContent = letter;
            fragment.appendChild(key);
        });
        dom.alphabetGrid.appendChild(fragment);
    }

    dom.startCameraButton.addEventListener("click", startCamera);
    dom.pauseCameraButton.addEventListener("click", pauseCamera);
    dom.stopCameraButton.addEventListener("click", stopCamera);
    dom.retryConnection.addEventListener("click", fetchHealth);
    dom.retryAlert.addEventListener("click", fetchHealth);
    dom.clearButton.addEventListener("click", clearTranslation);
    dom.backspaceButton.addEventListener("click", backspaceTranslation);
    dom.copyButton.addEventListener("click", copyTranslation);
    dom.speakButton.addEventListener("click", speakTranslation);

    window.addEventListener("pagehide", stopCamera);

    buildAlphabet();
    updateTranslationView();
    updateCameraControls();
    setConnection("connecting");
    fetchHealth();
    healthTimer = window.setInterval(fetchHealth, HEALTH_INTERVAL_MS);
})();
