/* global window, document, URLSearchParams */

(() => {
    "use strict";

    const api = window.SignTranslateAPI;
    const $ = (id) => document.getElementById(id);

    const dom = {
        form: $("loginForm"),
        username: $("username"),
        password: $("password"),
        usernameError: $("usernameError"),
        passwordError: $("passwordError"),
        formError: $("formError"),
        submitButton: $("submitButton"),
        submitLabel: $("submitLabel"),
        registeredBanner: $("registeredBanner"),
    };

    let submitting = false;

    function setFieldError(input, errorElement, message) {
        const hasMessage = Boolean(message);
        errorElement.hidden = !hasMessage;
        errorElement.textContent = hasMessage ? message : "";
        input.classList.toggle("is-invalid", hasMessage);
        input.setAttribute("aria-invalid", hasMessage ? "true" : "false");
    }

    function setFormError(message) {
        dom.formError.hidden = !message;
        dom.formError.textContent = message || "";
    }

    function setBusy(busy) {
        submitting = busy;
        dom.submitButton.disabled = busy;
        dom.submitButton.classList.toggle("is-busy", busy);
        dom.submitLabel.textContent = busy ? "Logging in…" : "Login";
    }

    function validate() {
        let valid = true;
        const username = dom.username.value.trim();
        const password = dom.password.value;

        if (!username) {
            setFieldError(dom.username, dom.usernameError, "Enter your username");
            valid = false;
        } else {
            setFieldError(dom.username, dom.usernameError, "");
        }

        if (!password) {
            setFieldError(dom.password, dom.passwordError, "Enter your password");
            valid = false;
        } else {
            setFieldError(dom.password, dom.passwordError, "");
        }

        return valid;
    }

    function showRegisteredBanner() {
        try {
            const params = new URLSearchParams(window.location.search);
            const username = params.get("registered");
            if (username) {
                dom.registeredBanner.textContent =
                    `Account created for "${username}". Sign in to continue.`;
                dom.registeredBanner.hidden = false;
            }
        } catch (error) {
            // Ignore malformed query strings.
        }
    }

    async function redirectIfAuthenticated() {
        if (!api.getToken()) return;
        try {
            await api.requireAuth();
            window.location.replace("/dashboard.html");
        } catch (error) {
            // 401 clears the stale token inside requireAuth; network errors
            // leave the user on the login form to try again.
        }
    }

    async function handleSubmit(event) {
        event.preventDefault();
        if (submitting) return;
        setFormError("");
        if (!validate()) return;

        setBusy(true);
        try {
            const response = await api.login({
                username: dom.username.value.trim(),
                password: dom.password.value,
            });
            // Defensive: a malformed success payload must not send the user
            // to the dashboard with no token (which would loop back to login).
            if (!response || typeof response.access_token !== "string" || !response.access_token) {
                throw new Error("Sign in failed. Please try again.");
            }
            api.setSession(response.access_token, response.user);
            dom.submitLabel.textContent = "Signed in — redirecting…";
            window.location.replace("/dashboard.html");
        } catch (error) {
            if (error && error.status === 0) {
                setFormError("Cannot reach the SignTranslate server. Please try again.");
            } else {
                setFormError(
                    (error && error.message) || "Sign in failed. Please try again."
                );
            }
            setBusy(false);
        }
    }

    dom.form.addEventListener("submit", handleSubmit);
    dom.username.addEventListener("input", () =>
        setFieldError(dom.username, dom.usernameError, "")
    );
    dom.password.addEventListener("input", () =>
        setFieldError(dom.password, dom.passwordError, "")
    );

    showRegisteredBanner();
    redirectIfAuthenticated();
})();
