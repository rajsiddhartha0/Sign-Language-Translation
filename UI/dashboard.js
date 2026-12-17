/* global window, document, URL, CustomEvent, encodeURIComponent */

/**
 * SignTranslate dashboard: authentication guard, verified connection
 * status, MongoDB-backed session timeline, and GridFS video replay.
 */
(() => {
    "use strict";

    const api = window.SignTranslateAPI;
    const PAGE_SIZE = 20;
    const HEALTH_INTERVAL_MS = 8000;
    const $ = (id) => document.getElementById(id);

    const dom = {
        connectionStatus: $("connectionStatus"),
        connectionLabel: $("connectionLabel"),
        retryConnection: $("retryConnection"),
        userAvatar: $("userAvatar"),
        topbarUsername: $("topbarUsername"),
        logoutButton: $("logoutButton"),
        welcomeHeading: $("welcomeHeading"),
        authError: $("authError"),
        authErrorMessage: $("authErrorMessage"),
        authRetryButton: $("authRetryButton"),
        historyLoading: $("historyLoading"),
        historyEmpty: $("historyEmpty"),
        historyError: $("historyError"),
        historyErrorMessage: $("historyErrorMessage"),
        historyRetryButton: $("historyRetryButton"),
        historyList: $("historyList"),
        loadMoreButton: $("loadMoreButton"),
        replayOverlay: $("replayOverlay"),
        replayCloseButton: $("replayCloseButton"),
        replayLoading: $("replayLoading"),
        replayVideo: $("replayVideo"),
        replayTrack: $("replayTrack"),
        replaySubtitleOverlay: $("replaySubtitleOverlay"),
        replayFullText: $("replayFullText"),
        replayError: $("replayError"),
    };

    let sessions = [];
    let totalSessions = 0;
    let historyRequestInFlight = false;
    let healthCheckInFlight = false;
    let healthTimer = null;
    let activeObjectUrl = null;
    let currentTranslationText = "";
    let subtitleUpdateBound = null;
    let replayTrackUrl = null;

    // Any authenticated request that answers 401 clears the token in api.js
    // and broadcasts this event; send the user back to the login page.
    window.addEventListener("signtranslate:unauthorized", () => {
        api.clearSession();
        window.location.replace("/login.html");
    });

    function setConnection(state) {
        const labels = {
            connected: "Connected",
            connecting: "Connecting...",
            disconnected: "Disconnected",
        };
        dom.connectionStatus.className = `connection-status is-${state}`;
        dom.connectionLabel.textContent = labels[state] || labels.connecting;
        dom.retryConnection.hidden = state !== "disconnected";
    }

    async function verifyConnection() {
        if (healthCheckInFlight) return;
        healthCheckInFlight = true;
        if (!dom.connectionStatus.classList.contains("is-connected")) {
            setConnection("connecting");
        }
        try {
            await api.fetchHealth(5000);
            setConnection("connected");
        } catch (error) {
            setConnection("disconnected");
        } finally {
            healthCheckInFlight = false;
        }
    }

    function showAuthError(message) {
        dom.authErrorMessage.textContent = message;
        dom.authError.hidden = false;
    }

    function populateUser(user) {
        const username = (user && user.username) || "there";
        dom.topbarUsername.textContent = username;
        dom.topbarUsername.title = username;
        dom.userAvatar.textContent = username.charAt(0) || "?";
        dom.userAvatar.title = username;
        dom.welcomeHeading.textContent = `Welcome to SignTranslate, ${username}!`;
    }

    function friendlyErrorMessage(error) {
        if (!error) return "Something went wrong. Please try again.";
        if (error.status === 0) {
            return "Cannot reach the SignTranslate server. Check your connection and try again.";
        }
        if (error.status === 503) {
            return "The database is temporarily unavailable. Please try again shortly.";
        }
        return error.message || "Could not load your history.";
    }

    // ---- history states ---------------------------------------------------

    function showHistoryState(state) {
        dom.historyLoading.hidden = state !== "loading";
        dom.historyEmpty.hidden = state !== "empty";
        dom.historyError.hidden = state !== "error";
        dom.historyList.hidden = state !== "ready";
    }

    function formatDate(value) {
        if (!value) return "";
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) return String(value);
        try {
            return parsed.toLocaleString(undefined, {
                year: "numeric",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
            });
        } catch (error) {
            return parsed.toLocaleString();
        }
    }

    function buildTimelineItem(session, index) {
        const item = document.createElement("li");
        item.className = "timeline-item";

        const rail = document.createElement("div");
        rail.className = "timeline-rail";
        const number = document.createElement("span");
        number.className = "timeline-number";
        number.textContent = String(index + 1);
        rail.appendChild(number);

        const entry = document.createElement("article");
        entry.className = "timeline-entry";

        const header = document.createElement("div");
        header.className = "timeline-entry-header";
        const title = document.createElement("h3");
        title.className = "timeline-title";
        title.textContent = session.title || "Untitled session";
        const date = document.createElement("span");
        date.className = "timeline-date";
        date.textContent = formatDate(session.created_at);
        header.appendChild(title);
        header.appendChild(date);

        const translation = document.createElement("p");
        translation.className = "timeline-translation";
        translation.textContent =
            session.translation_text && session.translation_text.trim()
                ? session.translation_text
                : "No translation recorded";

        entry.appendChild(header);
        entry.appendChild(translation);

        if (session.has_video && session.video_id) {
            const videoButton = document.createElement("button");
            videoButton.className = "button button-small timeline-video";
            videoButton.type = "button";
            videoButton.textContent = "🎥 Replay video";
            videoButton.setAttribute(
                "aria-label",
                `Replay session video for ${session.title || "this session"}`
            );
            videoButton.addEventListener("click", () => openReplay(session));
            entry.appendChild(videoButton);
        }

        item.appendChild(rail);
        item.appendChild(entry);
        return item;
    }

    function renderHistory() {
        dom.historyList.textContent = "";
        if (!sessions.length) {
            showHistoryState("empty");
            dom.loadMoreButton.hidden = true;
            return;
        }
        const fragment = document.createDocumentFragment();
        sessions.forEach((session, index) => {
            fragment.appendChild(buildTimelineItem(session, index));
        });
        dom.historyList.appendChild(fragment);
        showHistoryState("ready");
        dom.loadMoreButton.hidden = sessions.length >= totalSessions;
        dom.loadMoreButton.textContent = "Load more";
        dom.loadMoreButton.disabled = false;
    }

    async function loadHistory({append = false} = {}) {
        if (historyRequestInFlight) return;
        historyRequestInFlight = true;
        if (append) {
            dom.loadMoreButton.disabled = true;
            dom.loadMoreButton.textContent = "Loading…";
        } else {
            showHistoryState("loading");
        }

        try {
            const data = await api.fetchHistory({
                limit: PAGE_SIZE,
                skip: append ? sessions.length : 0,
            });
            const items = Array.isArray(data.sessions) ? data.sessions : [];
            totalSessions = Number(data.total) || items.length;
            sessions = append ? sessions.concat(items) : items;
            renderHistory();
        } catch (error) {
            if (error && error.status === 401) {
                // The unauthorized event already redirects to the login page.
                return;
            }
            if (append) {
                dom.loadMoreButton.disabled = false;
                dom.loadMoreButton.textContent = "Retry loading more";
            } else {
                dom.historyErrorMessage.textContent = friendlyErrorMessage(error);
                showHistoryState("error");
            }
        } finally {
            historyRequestInFlight = false;
        }
    }

    // ---- video replay -----------------------------------------------------

    function resetReplayStates() {
        dom.replayLoading.hidden = false;
        dom.replayError.hidden = true;
        dom.replayError.textContent = "";
        dom.replayVideo.hidden = true;
        if (dom.replayTrack) {
            dom.replayTrack.removeAttribute("src");
            if (dom.replayTrack.track) {
                dom.replayTrack.track.mode = "hidden";
            }
        }
        dom.replaySubtitleOverlay.textContent = "";
        dom.replayFullText.textContent = "";
    }

    function revokeActiveObjectUrl() {
        if (activeObjectUrl) {
            URL.revokeObjectURL(activeObjectUrl);
            activeObjectUrl = null;
        }
    }

    function revokeReplayTrackUrl() {
        if (replayTrackUrl) {
            URL.revokeObjectURL(replayTrackUrl);
            replayTrackUrl = null;
        }
    }

    async function openReplay(session) {
        if (!session || !session.video_id) return;

        resetReplayStates();
        dom.replayOverlay.hidden = false;
        dom.replayCloseButton.focus();

        try {
            const blob = await api.fetchVideoBlob(session.video_id);
            if (!blob || blob.size === 0) {
                throw new api.ApiError("The recorded video is empty", 0);
            }
            revokeActiveObjectUrl();
            activeObjectUrl = URL.createObjectURL(blob);
            dom.replayVideo.src = activeObjectUrl;
            dom.replayLoading.hidden = true;
            dom.replayVideo.hidden = false;
            // Autoplay may be blocked without a user gesture; controls stay
            // available either way.
            const playAttempt = dom.replayVideo.play();
            if (playAttempt && typeof playAttempt.catch === "function") {
                playAttempt.catch(() => {});
            }
            currentTranslationText = session.translation_text || "";
            dom.replayFullText.textContent = currentTranslationText || "No translation recorded.";

            // Generate strict WebVTT with a cue identifier
            const vttString = `WEBVTT\n\n1\n00:00:00.000 --> 01:00:00.000\n${session.translation_text || "No translation recorded"}`;
            const vttBlob = new Blob([vttString], { type: "text/vtt" });
            const vttUrl = URL.createObjectURL(vttBlob);

            // Assign to track and force the browser to display it
            if (dom.replayTrack) {
                dom.replayTrack.src = vttUrl;
                dom.replayTrack.default = true;

                // Some browsers need a slight delay for the .track property to initialize after src changes
                setTimeout(() => {
                    if (dom.replayTrack.track) {
                        dom.replayTrack.track.mode = "showing";
                    }
                }, 50);
            }

            revokeReplayTrackUrl();
            replayTrackUrl = vttUrl;

            subtitleUpdateBound = () => {
                if (!dom.replayVideo.duration || !currentTranslationText) return;
                const progress = dom.replayVideo.currentTime / dom.replayVideo.duration;
                const revealLength = Math.floor(currentTranslationText.length * progress);
                dom.replaySubtitleOverlay.textContent = currentTranslationText.slice(0, revealLength) || "";
            };
            dom.replayVideo.addEventListener("timeupdate", subtitleUpdateBound);
            subtitleUpdateBound();
        } catch (error) {
            dom.replayLoading.hidden = true;
            dom.replayVideo.hidden = true;
            if (dom.replayTrack) {
                dom.replayTrack.src = "";
            }
            dom.replaySubtitleOverlay.textContent = "";
            dom.replayFullText.textContent = "";
            currentTranslationText = "";
            if (error && error.status === 401) return;
            let message = friendlyErrorMessage(error);
            if (error && error.status === 404) {
                message = "This session video is no longer available.";
            }
            dom.replayError.textContent = message;
            dom.replayError.hidden = false;
        }
    }

    function closeReplay() {
        dom.replayVideo.pause();
        dom.replayVideo.removeAttribute("src");
        try {
            dom.replayVideo.load();
        } catch (error) {
            // Release is best-effort on older browsers.
        }
        dom.replayVideo.hidden = true;
        if (dom.replayTrack) {
            dom.replayTrack.removeAttribute("src");
            if (dom.replayTrack.track) {
                dom.replayTrack.track.mode = "hidden";
            }
        }
        dom.replayVideo.removeEventListener("timeupdate", subtitleUpdateBound);
        subtitleUpdateBound = null;
        dom.replaySubtitleOverlay.textContent = "";
        dom.replayFullText.textContent = "";
        currentTranslationText = "";
        revokeActiveObjectUrl();
        revokeReplayTrackUrl();
        dom.replayOverlay.hidden = true;
    }

    // ---- wiring -----------------------------------------------------------

    function bindEvents() {
        dom.logoutButton.addEventListener("click", () => api.logout());
        dom.retryConnection.addEventListener("click", verifyConnection);
        dom.historyRetryButton.addEventListener("click", () => loadHistory());
        dom.loadMoreButton.addEventListener("click", () => loadHistory({append: true}));
        dom.authRetryButton.addEventListener("click", () => window.location.reload());
        dom.replayCloseButton.addEventListener("click", closeReplay);
        dom.replayOverlay.addEventListener("click", (event) => {
            if (event.target === dom.replayOverlay) closeReplay();
        });
        document.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && !dom.replayOverlay.hidden) closeReplay();
        });
        window.addEventListener("pagehide", () => {
            if (healthTimer) window.clearInterval(healthTimer);
            closeReplay();
        });
    }

    async function init() {
        try {
            bindEvents();
        } catch (error) {
            // bindEvents only throws if required DOM nodes are missing; the
            // auth overlay is still removed by the shared guard's safety net.
            console.error("[SignTranslate] dashboard wiring failed", error);
        }
        if (!api) {
            showAuthError(
                "The SignTranslate app failed to load. Please hard-refresh (Ctrl+Shift+R)."
            );
            return;
        }
        setConnection("connecting");
        verifyConnection();
        healthTimer = window.setInterval(verifyConnection, HEALTH_INTERVAL_MS);

        let user;
        try {
            // Shares the in-flight deduplicated /auth/me with the auth guard.
            user = await api.requireAuth();
            console.debug("[SignTranslate] dashboard auth ok, loading dashboard");
        } catch (error) {
            if (error && error.status === 401) {
                // Invalid/expired token: api.requireAuth cleared the session
                // and broadcast signtranslate:unauthorized (handled above).
                // Redirect explicitly in case the event was missed.
                console.debug("[SignTranslate] dashboard auth rejected (401)");
                window.location.replace("/login.html");
                return;
            }
            console.debug(
                `[SignTranslate] dashboard auth failed (status=${error && error.status})`
            );
            showAuthError(friendlyErrorMessage(error));
            return;
        }

        populateUser(user);
        await loadHistory();
    }

    init();
})();
