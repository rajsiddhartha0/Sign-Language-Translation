/* global window, document */

(() => {
    "use strict";

    const api = window.SignTranslateAPI;
    const USERNAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
    const $ = (id) => document.getElementById(id);

    const dom = {
        form: $("registerForm"),
        username: $("username"),
        password: $("password"),
        confirmPassword: $("confirmPassword"),
        usernameError: $("usernameError"),
        passwordError: $("passwordError"),
        confirmPasswordError: $("confirmPasswordError"),
        formError: $("formError"),
        submitButton: $("submitButton"),
        submitLabel: $("submitLabel"),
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
        dom.submitLabel.textContent = busy ? "Creating account…" : "Create Account";
    }

    function validate() {
        let valid = true;
        const username = dom.username.value.trim();
        const password = dom.password.value;
        const confirmation = dom.confirmPassword.value;

        if (!username) {
            setFieldError(dom.username, dom.usernameError, "Choose a username");
            valid = false;
        } else if (username.length < 3 || username.length > 32) {
            setFieldError(dom.username, dom.usernameError, "Username must be 3–32 characters");
            valid = false;
        } else if (!USERNAME_PATTERN.test(username)) {
            setFieldError(
                dom.username,
                dom.usernameError,
                "Only letters, numbers, dots, dashes, and underscores are allowed"
            );
            valid = false;
        } else {
            setFieldError(dom.username, dom.usernameError, "");
        }

        if (!password) {
            setFieldError(dom.password, dom.passwordError, "Choose a password");
            valid = false;
        } else if (password.length < 8) {
            setFieldError(dom.password, dom.passwordError, "Password must be at least 8 characters");
            valid = false;
        } else {
            setFieldError(dom.password, dom.passwordError, "");
        }

        if (!confirmation) {
            setFieldError(dom.confirmPassword, dom.confirmPasswordError, "Confirm your password");
            valid = false;
        } else if (password !== confirmation) {
            setFieldError(dom.confirmPassword, dom.confirmPasswordError, "Passwords do not match");
            valid = false;
        } else {
            setFieldError(dom.confirmPassword, dom.confirmPasswordError, "");
        }

        return valid;
    }

    async function handleSubmit(event) {
        event.preventDefault();
        if (submitting) return;
        setFormError("");
        if (!validate()) return;

        const username = dom.username.value.trim();
        setBusy(true);
        try {
            await api.register({username, password: dom.password.value});
            // One consistent behavior: always return to the sign-in page,
            // which confirms the new account in a banner.
            window.location.replace(
                `/login.html?registered=${encodeURIComponent(username)}`
            );
        } catch (error) {
            if (error && error.status === 0) {
                setFormError("Cannot reach the SignTranslate server. Please try again.");
            } else if (error && error.status === 409) {
                setFormError("That username is already taken. Try another one.");
            } else if (error && error.status === 429) {
                setFormError(
                    (error && error.message) ||
                    "Too many attempts. Please wait a moment and try again."
                );
            } else {
                setFormError(
                    (error && error.message) || "Registration failed. Please try again."
                );
            }
            setBusy(false);
        }
    }

    dom.form.addEventListener("submit", handleSubmit);
    dom.username.addEventListener("input", () =>
        setFieldError(dom.username, dom.usernameError, "")
    );
    dom.password.addEventListener("input", () => {
        setFieldError(dom.password, dom.passwordError, "");
        if (dom.confirmPassword.value) {
            setFieldError(dom.confirmPassword, dom.confirmPasswordError, "");
        }
    });
    dom.confirmPassword.addEventListener("input", () =>
        setFieldError(dom.confirmPassword, dom.confirmPasswordError, "")
    );
})();
