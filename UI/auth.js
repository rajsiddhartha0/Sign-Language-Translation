/* global window, document, localStorage, sessionStorage, fetch */

/**
 * SignTranslate shared authentication guard.
 *
 * Included (with `defer`) on every page of the authenticated shell:
 * login.html, dashboard.html, and live.html.
 *
 * Responsibilities
 * ----------------
 *  - Standardize on the `jwt_token` localStorage key, the same key used by
 *    api.js (login, logout, and every authenticated request).
 *  - Keep unauthenticated visitors off protected pages
 *    (/dashboard.html, /live.html) by redirecting them to /login.html.
 *  - Never treat the mere presence of a token as proof of a valid session:
 *    any stored token is validated against GET /auth/me.
 *  - Never turn a temporary backend outage into a fake "invalid token"
 *    response, and never redirect in a loop:
 *    * the guard runs exactly once per page load,
 *    * an unreachable backend shows a retryable error instead of a redirect,
 *    * the login page always stays usable.
 *  - Validate once per page load and cache the outcome in sessionStorage so
 *    the per-page guards (api.requireAuth) do not repeat the /auth/me request.
 */
(() => {
    "use strict";

    const TOKEN_KEY = "jwt_token";
    const VALIDATION_CACHE_KEY = "signtranslate_auth_validation";
    const CACHE_TTL_MS = 60000;

    const LOGIN_URL = "/login.html";
    const DASHBOARD_URL = "/dashboard.html";

    const PROTECTED_PATHS = ["/dashboard.html", "/live.html"];

    let guardHasRun = false;
    let loadingOverlay = null;
    let loadingTimer = null;

    function currentPath() {
        const path = (window.location.pathname || "/").replace(/\/+$/, "") || "/";
        return path === "/" ? "/index.html" : path;
    }

    function isProtectedPage() {
        return PROTECTED_PATHS.includes(currentPath());
    }

    function isLoginPage() {
        return currentPath() === LOGIN_URL || currentPath() === "/index.html";
    }

    function redirect(url) {
        window.location.replace(url);
    }

    function clearStoredSession() {
        try {
            window.localStorage.removeItem(TOKEN_KEY);
        } catch (error) {
            // Storage may be unavailable; nothing else to clear.
        }
        try {
            window.sessionStorage.removeItem(VALIDATION_CACHE_KEY);
        } catch (error) {
            // Storage may be unavailable.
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

    function showLoadingOverlay() {
        const existing = document.getElementById("signtranslate-auth-loading");
        if (existing) {
            existing.hidden = false;
            existing.style.display = "flex";
            loadingOverlay = existing;
            return;
        }
        loadingOverlay = document.createElement("div");
        loadingOverlay.id = "signtranslate-auth-loading";
        loadingOverlay.hidden = false;
        loadingOverlay.setAttribute("role", "status");
        loadingOverlay.setAttribute("aria-label", "Validating session…");
        Object.assign(loadingOverlay.style, {
            position: "fixed",
            inset: 0,
            zIndex: 2147483647,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "12px",
            background: "#ffffff",
            color: "#111827",
            fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
            fontSize: "14px",
        });
        const message = document.createElement("span");
        message.textContent = "Validating your session…";
        loadingOverlay.appendChild(message);
        document.body.appendChild(loadingOverlay);
    }

    function hideLoadingOverlay() {
        if (loadingOverlay) {
            loadingOverlay.hidden = true;
            // The overlay div uses an inline display:flex style, which wins
            // over the [hidden] UA rule — clear it or the page stays covered
            // by "Validating your session…" forever.
            loadingOverlay.style.display = "none";
        }
        if (loadingTimer) {
            window.clearTimeout(loadingTimer);
            loadingTimer = null;
        }
    }

    function showUnavailableBanner(message) {
        const banner = document.createElement("div");
        banner.id = "signtranslate-auth-unavailable";
        banner.setAttribute("role", "alert");
        Object.assign(banner.style, {
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            zIndex: 2147483647,
            padding: "12px 16px",
            background: "#fff3cd",
            color: "#8a6d1b",
            borderBottom: "1px solid #ffe08c",
            fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
            fontSize: "14px",
            display: "flex",
            alignItems: "center",
            gap: "12px",
            justifyContent: "space-between",
        });
        banner.textContent = message;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.style =
            "margin-left: auto; background: transparent; border: 1px solid currentColor; " +
            "color: currentColor; cursor: pointer; padding: 2px 8px; font: inherit;";
        retry.addEventListener("click", () => {
            banner.remove();
            // Allow the guard to run again; without this reset the Retry
            // button is a no-op because runGuard() returns early.
            guardHasRun = false;
            runGuard();
        });
        banner.appendChild(retry);
        document.body.insertBefore(banner, document.body.firstChild);
    }

    async function validateSession() {
        const api = window.SignTranslateAPI;
        if (api && typeof api.requireAuth === "function") {
            // Single, shared validation strategy: the same one used by the
            // dashboard and live-studio page code. It also populates the
            // sessionStorage cache used by subsequent requireAuth() calls.
            return api.requireAuth();
        }

        // Fallback if the shared API layer failed to load.
        const token = window.localStorage.getItem(TOKEN_KEY);
        if (!token) {
            const error = new Error("Not signed in");
            error.status = 401;
            throw error;
        }
        try {
            const response = await fetch("/auth/me", {
                headers: {Authorization: `Bearer ${token}`},
                cache: "no-store",
            });
            if (response.status === 401) {
                const error = new Error("Invalid session");
                error.status = 401;
                throw error;
            }
            if (!response.ok) {
                throw new Error(`Server responded ${response.status}`);
            }
            const user = await response.json();
            return user;
        } catch (error) {
            if (error && error.status === 401) throw error;
            const networkError = new Error("Cannot reach the SignTranslate server");
            networkError.status = 0;
            throw networkError;
        }
    }

    async function runGuard() {
        if (guardHasRun) return;
        guardHasRun = true;

        const protectedPage = isProtectedPage();
        if (protectedPage) {
            showLoadingOverlay();
            // Safety net: never leave the page hidden if the guard stalls.
            // Track the timer so it can be cancelled once validation
            // completes; an orphan timer would otherwise hide a *fresh*
            // loading overlay started by a later Retry click.
            if (loadingTimer) window.clearTimeout(loadingTimer);
            loadingTimer = window.setTimeout(hideLoadingOverlay, 8000);
        }

        let user;
        try {
            user = await validateSession();
        } catch (error) {
            hideLoadingOverlay();
            if (protectedPage) {
                if (error && (error.status === 0 || (error.status >= 500 && error.status <= 599))) {
                    // Backend unreachable or server error: do not treat an
                    // outage as proof the token is invalid, and do not
                    // redirect. Keep the stored session intact and offer a
                    // retry, allowing the guard to run again on click.
                    guardHasRun = false;
                    showUnavailableBanner(
                        "Cannot reach the SignTranslate server to validate your session. "
                        + "Your stored session is kept intact — click Retry when the server is back."
                    );
                } else {
                    // 401: the token is invalid or expired.
                    clearStoredSession();
                    redirect(LOGIN_URL);
                }
            } else if (isLoginPage() && error && error.status === 401) {
                // Invalid or expired token on the login page: clear it and let
                // the user sign in again instead of redirecting in a loop.
                clearStoredSession();
            }
            return;
        }

        // Valid authenticated session.
        if (isLoginPage()) {
            redirect(DASHBOARD_URL);
        }
        // Protected page with a valid token: stay on the page.
        hideLoadingOverlay();
    }

    runGuard();
})();
