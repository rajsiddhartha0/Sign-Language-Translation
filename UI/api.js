/* global window, document, fetch, FormData, localStorage, AbortController, CustomEvent, JSON */

/**
 * Shared SignTranslate API layer.
 *
 * Every page reuses this module for authenticated JSON and multipart
 * requests so token handling, 401 detection, timeouts, and error shaping
 * live in exactly one place.
 */
(() => {
    "use strict";

    const API_BASE = window.SIGNTRANSLATE_API_BASE || "";
    const TOKEN_KEY = "jwt_token";
    const USER_KEY = "signtranslate_user";
    const VALIDATION_CACHE_KEY = "signtranslate_auth_validation";
    const CACHE_TTL_MS = 60000;
    const DEFAULT_TIMEOUT_MS = 15000;

    // At most one /auth/me validation is in flight at a time. The shared
    // auth guard and the per-page requireAuth() calls can otherwise fire
    // duplicate simultaneous validation requests on the same page load.
    let authValidationPromise = null;

    class ApiError extends Error {
        constructor(message, status = 0, detail = "") {
            super(message);
            this.name = "ApiError";
            this.status = status;
            this.detail = detail || message;
        }
    }

    function getToken() {
        try {
            return window.localStorage.getItem(TOKEN_KEY);
        } catch (error) {
            return null;
        }
    }

    function getUser() {
        try {
            const raw = window.localStorage.getItem(USER_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (error) {
            return null;
        }
    }

    function setSession(token, user) {
        window.localStorage.setItem(TOKEN_KEY, token);
        if (user) {
            window.localStorage.setItem(USER_KEY, JSON.stringify(user));
        }
    }

    function storeUser(user) {
        window.localStorage.setItem(USER_KEY, JSON.stringify(user));
    }

    function clearSession() {
        try {
            window.localStorage.removeItem(TOKEN_KEY);
            window.localStorage.removeItem(USER_KEY);
            window.sessionStorage.removeItem(VALIDATION_CACHE_KEY);
        } catch (error) {
            // Storage may be unavailable; nothing else to clear.
        }
    }

    function readValidationCache() {
        try {
            const raw = window.sessionStorage.getItem(VALIDATION_CACHE_KEY);
            if (!raw) return null;
            const entry = JSON.parse(raw);
            if (!entry || typeof entry.token !== "string" || !entry.user) return null;
            if (Date.now() - Number(entry.ts || 0) > CACHE_TTL_MS) return null;
            return entry;
        } catch (error) {
            return null;
        }
    }

    function writeValidationCache(token, user) {
        try {
            window.sessionStorage.setItem(
                VALIDATION_CACHE_KEY,
                JSON.stringify({token, user, ts: Date.now()})
            );
        } catch (error) {
            // Session storage unavailable; validations simply repeat.
        }
    }

    function notifyUnauthorized() {
        try {
            window.dispatchEvent(new CustomEvent("signtranslate:unauthorized"));
        } catch (error) {
            // CustomEvent is unavailable only on very old browsers.
        }
    }

    function authHeaders() {
        const token = getToken();
        return token ? {Authorization: `Bearer ${token}`} : {};
    }

    async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(url, {...options, signal: controller.signal});
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    function formatErrorDetail(payload, status) {
        const detail = payload ? payload.detail : null;
        if (typeof detail === "string" && detail.trim()) {
            return detail;
        }
        if (Array.isArray(detail)) {
            const messages = detail
                .map((item) => (item && item.msg ? String(item.msg) : ""))
                .filter(Boolean);
            if (messages.length) {
                return messages.join(" ");
            }
        }
        return `Request failed (${status})`;
    }

    async function parseJson(response) {
        try {
            return await response.json();
        } catch (error) {
            return {};
        }
    }

    /**
     * Perform an API request.
     *
     * - `body` objects are serialized as JSON.
     * - `formData` bodies are sent untouched so the browser generates the
     *   multipart boundary itself.
     * - `auth: true` attaches the Bearer token and reacts to HTTP 401 by
     *   clearing the session and broadcasting `signtranslate:unauthorized`.
     */
    async function request(path, options = {}) {
        const {
            method = "GET",
            body,
            formData,
            auth = true,
            timeoutMs = DEFAULT_TIMEOUT_MS,
        } = options;

        const headers = {};
        if (auth) {
            const token = getToken();
            if (!token) {
                clearSession();
                notifyUnauthorized();
                throw new ApiError("Please sign in to continue", 401, "Not signed in");
            }
            headers.Authorization = `Bearer ${token}`;
        }

        let payload;
        if (body !== undefined && body !== null) {
            headers["Content-Type"] = "application/json";
            payload = JSON.stringify(body);
        } else if (formData) {
            payload = formData;
        }

        let response;
        try {
            response = await fetchWithTimeout(
                `${API_BASE}${path}`,
                {method, headers, body: payload},
                timeoutMs
            );
        } catch (error) {
            const aborted = error && error.name === "AbortError";
            const message = aborted ? "The request timed out" : "Cannot reach the SignTranslate server";
            throw new ApiError(message, 0, message);
        }

        const data = await parseJson(response);
        if (!response.ok) {
            const message = formatErrorDetail(data, response.status);
            if (auth && response.status === 401) {
                clearSession();
                notifyUnauthorized();
            }
            throw new ApiError(message, response.status, message);
        }
        return data;
    }

    async function fetchVideoBlob(videoId, timeoutMs = 60000) {
        const token = getToken();
        if (!token) {
            clearSession();
            notifyUnauthorized();
            throw new ApiError("Please sign in to continue", 401, "Not signed in");
        }

        let response;
        try {
            response = await fetchWithTimeout(
                `${API_BASE}/sessions/video/${encodeURIComponent(videoId)}`,
                {headers: {Authorization: `Bearer ${token}`}},
                timeoutMs
            );
        } catch (error) {
            const aborted = error && error.name === "AbortError";
            const message = aborted ? "The video request timed out" : "Cannot reach the SignTranslate server";
            throw new ApiError(message, 0, message);
        }

        if (response.status === 401) {
            clearSession();
            notifyUnauthorized();
            throw new ApiError("Your session has expired. Please sign in again.", 401);
        }
        if (!response.ok) {
            const data = await parseJson(response);
            const message = formatErrorDetail(data, response.status);
            throw new ApiError(message, response.status, message);
        }
        try {
            return await response.blob();
        } catch (error) {
            throw new ApiError("The video could not be downloaded", 0, "Network error");
        }
    }

    async function fetchHealth(timeoutMs = 5000) {
        try {
            const response = await fetchWithTimeout(`${API_BASE}/health`, {cache: "no-store"}, timeoutMs);
            if (!response.ok) {
                throw new ApiError(`Health check failed (${response.status})`, response.status);
            }
            return await parseJson(response);
        } catch (error) {
            if (error instanceof ApiError) {
                throw error;
            }
            throw new ApiError("Cannot reach the SignTranslate server", 0, "Network error");
        }
    }

    const api = {
        API_BASE,
        TOKEN_KEY,
        USER_KEY,
        ApiError,
        getToken,
        getUser,
        setSession,
        storeUser,
        clearSession,
        authHeaders,
        request,
        fetchVideoBlob,
        fetchHealth,
        login: (credentials) =>
            request("/auth/login", {method: "POST", body: credentials, auth: false}),
        register: (credentials) =>
            request("/auth/register", {method: "POST", body: credentials, auth: false}),
        me: () => request("/auth/me"),
        fetchHistory: ({limit = 20, skip = 0} = {}) =>
            request(`/sessions/history?limit=${encodeURIComponent(limit)}&skip=${encodeURIComponent(skip)}`),
        saveSession: ({translationText, title, videoBlob, fileName}) => {
            const formData = new FormData();
            formData.append("translation_text", translationText);
            if (title) {
                formData.append("title", title);
            }
            formData.append("video", videoBlob, fileName || "recording.webm");
            // Large recordings need a longer timeout; never set the
            // multipart Content-Type header manually.
            return request("/sessions/save", {
                method: "POST",
                formData,
                auth: true,
                timeoutMs: 120000,
            });
        },
        /** Validate the stored token against the backend. Throws ApiError. */
        async requireAuth() {
            const token = getToken();
            if (!token) {
                clearSession();
                notifyUnauthorized();
                throw new ApiError("Please sign in to continue", 401, "Not signed in");
            }
            // Reuse a fresh validation result (for example from the shared
            // auth guard) instead of hitting /auth/me on every page load.
            const cached = readValidationCache();
            if (cached && cached.token === token && cached.user) {
                return cached.user;
            }
            // Share one in-flight /auth/me request so the shared guard and the
            // per-page init do not fire duplicate simultaneous validations.
            if (!authValidationPromise) {
                console.debug("[SignTranslate] GET /auth/me requested (token present: true)");
                authValidationPromise = api.me().then(
                    (user) => {
                        storeUser(user);
                        writeValidationCache(token, user);
                        console.debug("[SignTranslate] GET /auth/me -> 200 ok");
                        return user;
                    },
                    (error) => {
                        console.debug(
                            `[SignTranslate] GET /auth/me failed (status=${error && error.status})`
                        );
                        throw error;
                    }
                ).finally(() => {
                    authValidationPromise = null;
                });
            }
            return authValidationPromise;
        },
        logout() {
            clearSession();
            window.location.replace("/login.html");
        },
        redirectToLogin() {
            window.location.replace("/login.html");
        },
    };

    window.SignTranslateAPI = api;
})();
