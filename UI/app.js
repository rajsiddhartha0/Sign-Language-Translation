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
        aslAlphabetButton: $("aslAlphabetButton"),
        aslAlphabetDropdown: $("aslAlphabetDropdown"),
        sessionTitleInput: $("sessionTitleInput"),
        unifiedRecordSaveButton: $("unifiedRecordSaveButton"),
    };

    const api = window.SignTranslateAPI || null;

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
    const RECORDER_MIME_CANDIDATES = [
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8",
        "video/webm",
        "video/mp4",
    ];
    let recorderMimeType = null;
    let mediaRecorder = null;
    let recordedChunks = [];
    let recordingActive = false;
    let savingSession = false;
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

    function setText(element, value) {
        if (element) element.textContent = value;
    }

    function setClassName(element, value) {
        if (element) element.className = value;
    }

    function updateCameraControls() {
        dom.startCameraButton.disabled = cameraRunning && !cameraPaused;
        dom.startCameraButton.innerHTML = cameraPaused
            ? '<span aria-hidden="true">▶</span> Resume'
            : '<span aria-hidden="true">▶</span> Start Camera';
        dom.pauseCameraButton.disabled = !cameraRunning || cameraPaused;
        dom.stopCameraButton.disabled = !cameraRunning;
        updateUnifiedButtonState();
    }

    // ---- Session recording (MediaRecorder + /sessions/save) --------------

    function setSessionStatus(message) {
        setText(dom.sessionStatus, message);
    }

    // -----------------------------------------------------------------------
    // Unified Record/Save button state management
    // -----------------------------------------------------------------------
    // Centralized function that computes the state of the single unified
    // button that handles both starting recording and saving the session.
    //
    // State priority (highest first):
    //   1. savingSession      -> disabled, "Saving..."
    //   2. recordingActive    -> enabled,  "💾 Save Session"
    //   3. recordedChunks>0   -> enabled,  "💾 Save Session"
    //   4. cameraRunning      -> enabled,  "🔴 Record Session"
    //   5. otherwise          -> disabled, "🔴 Record Session"
    // -----------------------------------------------------------------------
    function updateUnifiedButtonState() {
        const btn = dom.unifiedRecordSaveButton;
        if (!btn) return;

        // 1. Upload in progress takes precedence over everything.
        if (savingSession) {
            btn.disabled = true;
            btn.textContent = "Saving...";
            btn.classList.add("is-disabled");
            return;
        }

        // 2. Recorder is actively recording -> offer save.
        if (recordingActive) {
            btn.disabled = false;
            btn.textContent = "💾 Save Session";
            btn.classList.remove("is-disabled");
            return;
        }

        // 3. A recording has been captured -> offer save.
        if (recordedChunks.length > 0) {
            btn.disabled = false;
            btn.textContent = "💾 Save Session";
            btn.classList.remove("is-disabled");
            return;
        }

        // 4. Camera is running, no recording yet -> offer record.
        if (cameraRunning) {
            btn.disabled = false;
            btn.textContent = "🔴 Record Session";
            btn.classList.remove("is-disabled");
            return;
        }

        // 5. Camera stopped, nothing to record or save -> disabled.
        btn.disabled = true;
        btn.textContent = "🔴 Record Session";
        btn.classList.add("is-disabled");
    }

    function detectRecorderMimeType() {
        if (
            typeof window.MediaRecorder === "undefined" ||
            typeof window.MediaRecorder.isTypeSupported !== "function"
        ) {
            return null;
        }
        return (
            RECORDER_MIME_CANDIDATES.find((type) =>
                window.MediaRecorder.isTypeSupported(type)
            ) || null
        );
    }

    function startRecording() {
        if (savingSession || recordingActive) return;
        if (!cameraRunning || !mediaStream) {
            setSessionStatus("Start the camera before recording");
            return;
        }
        if (!recorderMimeType) {
            setSessionStatus("Recording is not supported in this browser");
            return;
        }

        recordedChunks = [];
        try {
            mediaRecorder = new window.MediaRecorder(mediaStream, {
                mimeType: recorderMimeType,
            });
        } catch (error) {
            mediaRecorder = null;
            setSessionStatus("Recording could not start in this browser");
            return;
        }

        mediaRecorder.addEventListener("dataavailable", (event) => {
            if (event.data && event.data.size > 0) {
                recordedChunks.push(event.data);
            }
        });
        mediaRecorder.addEventListener("error", () => {
            recordingActive = false;
            updateUnifiedButtonState();
            setSessionStatus("Recording failed — check browser permissions");
        });
        mediaRecorder.addEventListener("stop", () => {
            recordingActive = false;
            updateUnifiedButtonState();
            if (!savingSession) {
                setSessionStatus(
                    recordedChunks.length > 0
                        ? "Recording captured — press Save Session to upload"
                        : "Recording captured no data — please record again"
                );
            }
        });

        // A timeslice keeps memory bounded during long sessions.
        mediaRecorder.start(1000);
        recordingActive = true;
        updateUnifiedButtonState();
        setSessionStatus("Recording — sign your translation, then press Save Session");
    }

    function stopRecorderOnly() {
        if (!mediaRecorder || mediaRecorder.state !== "recording") return;
        try {
            mediaRecorder.stop();
        } catch (error) {
            setSessionStatus("Recording could not be stopped cleanly");
        }
        updateUnifiedButtonState();
    }

    function redirectToLoginSoon(message) {
        setSessionStatus(message);
        window.setTimeout(() => {
            window.location.replace("/login.html");
        }, 400);
    }

    /**
     * Page-load auth guard for the webcam interface.
     *
     * Validates any stored token against /auth/me before the camera is used.
     * A missing, expired, or invalid token clears the session in api.js and
     * dispatches "signtranslate:unauthorized", whose listener registered at
     * startup redirects this page to the login page. Backend connectivity
     * failures (status 0) keep the user here — the existing disconnected
     * banner already explains how to recover — so a token is never treated
     * as valid merely because it exists in localStorage.
     */
    function enforceAuthGuard() {
        if (!api) return;
        api.requireAuth().catch(() => {
            // 401 clears the session and dispatches the unauthorized event
            // that redirects to login; connectivity failures leave the page
            // usable behind the existing disconnected banner.
        });
    }

    async function finishAndSaveSession() {
        if (savingSession) return;
        if (!recordingActive && recordedChunks.length === 0) {
            setSessionStatus("Nothing to save — start a recording first");
            return;
        }

        const finalizedTranslation = translation.trim();
        if (!finalizedTranslation) {
            setSessionStatus("Commit at least one sign before saving the session");
            return;
        }
        if (!api || !api.getToken()) {
            redirectToLoginSoon("Sign in to save your sessions — redirecting…");
            return;
        }

        savingSession = true;
        updateUnifiedButtonState();
        setSessionStatus("Finalizing recording…");

        try {
            if (mediaRecorder && mediaRecorder.state === "recording") {
                await new Promise((resolve) => {
                    const onStop = () => {
                        mediaRecorder.removeEventListener("stop", onStop);
                        resolve();
                    };
                    mediaRecorder.addEventListener("stop", onStop);
                    try {
                        mediaRecorder.stop();
                    } catch (error) {
                        resolve();
                    }
                });
            }

            const mimeType = (recorderMimeType || "video/webm").split(";")[0];
            const blob = new Blob(recordedChunks, {type: mimeType});
            if (!blob.size) {
                recordedChunks = [];
                mediaRecorder = null;
                setSessionStatus("The recording was empty — please record again");
                return;
            }

            const extension = mimeType === "video/mp4" ? "mp4" : "webm";
            const title = dom.sessionTitleInput
                ? dom.sessionTitleInput.value.trim()
                : "";
            setSessionStatus("Uploading session…");

            await api.saveSession({
                translationText: finalizedTranslation,
                title: title,
                videoBlob: blob,
                fileName: `session.${extension}`,
            });

            // Success: drop the chunks so a repeated stop/save cannot upload
            // the same session twice.
            recordedChunks = [];
            mediaRecorder = null;
            if (dom.sessionTitleInput) dom.sessionTitleInput.value = "";
            setSessionStatus("Session saved — view it in your Dashboard");
        } catch (error) {
            if (error && error.status === 401) {
                // api.js cleared the token and fired the unauthorized event,
                // which redirects to the login page.
                setSessionStatus("Sign in required — redirecting to login…");
                return;
            }
            let message = (error && error.message) || "Upload failed — session not saved";
            if (error && error.status === 0) {
                message = "Cannot reach the server — session not saved";
            } else if (error && error.status === 413) {
                message = "Recording exceeds the upload limit — session not saved";
            }
            setSessionStatus(message);
        } finally {
            savingSession = false;
            updateUnifiedButtonState();
        }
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
        if (!dom.alphabetGrid) return;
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

        setText(dom.detectedSign, label ? label.toUpperCase() : "—");
        if (dom.detectedSign) {
            dom.detectedSign.classList.remove("is-changing", "is-special", "is-low");
            void dom.detectedSign.offsetWidth;
            if (label) {
                dom.detectedSign.classList.add("is-changing");
                if (isSpecial) dom.detectedSign.classList.add("is-special");
                if (isLowConfidence) dom.detectedSign.classList.add("is-low");
            }
        }

        setText(dom.confidenceValue, hasHand ? `${percentage}%` : "—");
        if (dom.confidenceBar) {
            dom.confidenceBar.style.width = hasHand ? `${percentage}%` : "0%";
            dom.confidenceBar.classList.toggle("is-low", isLowConfidence);
        }
        if (dom.confidenceTrack) {
            dom.confidenceTrack.setAttribute("aria-valuenow", String(hasHand ? percentage : 0));
        }

        if (!hasHand) {
            setText(dom.signState, cameraPaused ? "Paused" : "Waiting");
            setClassName(dom.signState, "state-label");
            setText(dom.predictionHint, cameraPaused
                ? "Resume the camera to continue"
                : "Show your hand to the camera");
            setText(dom.confidenceState, cameraPaused
                ? "Prediction loop is paused"
                : "Waiting for a hand");
            updateAlphabet(null);
        } else if (isLowConfidence) {
            setText(dom.signState, "Low confidence");
            setClassName(dom.signState, "state-label is-warn");
            setText(dom.predictionHint, "Hold the sign steadier to commit it");
            setText(dom.confidenceState, "Prediction is visible, but not ready to commit");
            updateAlphabet(isSpecial ? null : label);
        } else {
            setText(dom.signState, isSpecial ? "Control signal" : "Stable candidate");
            setClassName(dom.signState, "state-label is-good");
            setText(dom.predictionHint, isSpecial
                ? label === "space"
                    ? "Stable space signal detected"
                    : "Stable next signal detected"
                : "Hold steady for a moment");
            setText(dom.confidenceState, isSpecial
                ? "Control signal ready"
                : "Confidence is high enough to stabilize");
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

    function clearPredictionTimer() {
        window.clearTimeout(predictionTimer);
        predictionTimer = null;
    }

    function schedulePrediction(delay = PREDICTION_DELAY_MS) {
        clearPredictionTimer();
        if (!cameraRunning || cameraPaused) return;

        predictionTimer = window.setTimeout(() => {
            predictionTimer = null;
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
        clearPredictionTimer();
        resetCandidate();
        updateCameraControls();
        updatePredictionDisplay({prediction: null, confidence: 0, landmarks_detected: false});
        setActionStatus("Camera paused");
    }

    function stopCamera() {
        cameraRequestId += 1;
        cameraRunning = false;
        cameraPaused = false;
        clearPredictionTimer();
        resetCandidate();
        if (recordingActive && mediaRecorder && mediaRecorder.state !== "inactive") {
            // Keep the recorded chunks so the clip can still be saved after
            // the camera stops; nothing is uploaded automatically.
            try {
                mediaRecorder.stop();
            } catch (error) {
                setSessionStatus("Recording stopped unexpectedly");
            }
        }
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
    dom.unifiedRecordSaveButton.addEventListener("click", () => {
        if (savingSession) return;
        if (recordingActive) {
            finishAndSaveSession();
        } else if (recordedChunks.length > 0) {
            finishAndSaveSession();
        } else {
            startRecording();
        }
    });

    // ASL Alphabet dropdown toggle
    function toggleAslDropdown() {
        const expanded = dom.aslAlphabetButton.getAttribute("aria-expanded") === "true";
        dom.aslAlphabetButton.setAttribute("aria-expanded", String(!expanded));
        dom.aslAlphabetDropdown.hidden = expanded;
    }

    function closeAslDropdown() {
        dom.aslAlphabetButton.setAttribute("aria-expanded", "false");
        dom.aslAlphabetDropdown.hidden = true;
    }

    dom.aslAlphabetButton.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleAslDropdown();
    });

    // Close on outside click
    window.addEventListener("click", (event) => {
        if (!dom.aslAlphabetDropdown.hidden &&
            !dom.aslAlphabetDropdown.contains(event.target) &&
            !dom.aslAlphabetButton.contains(event.target)) {
            closeAslDropdown();
        }
    });

    // Close on Escape
    window.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !dom.aslAlphabetDropdown.hidden) {
            closeAslDropdown();
        }
    });

    // Any authenticated request rejected with 401 (expired/invalid token)
    // clears the stored session in api.js and notifies this page.
    window.addEventListener("signtranslate:unauthorized", () => {
        redirectToLoginSoon("Sign in required — redirecting to login…");
    });

    window.addEventListener("pagehide", stopCamera);

    // Opened directly (for example by typing the URL), the webcam page must
    // send anonymous visitors to the login page; an authenticated session
    // continues into the live translation interface.
    enforceAuthGuard();

    buildAlphabet();
    updateTranslationView();
    recorderMimeType = detectRecorderMimeType();
    if (!recorderMimeType) {
        setSessionStatus(
            "Recording is not supported in this browser — translation still works"
        );
    }
    updateCameraControls();
    setConnection("connecting");
    fetchHealth();
    healthTimer = window.setInterval(fetchHealth, HEALTH_INTERVAL_MS);
})();
