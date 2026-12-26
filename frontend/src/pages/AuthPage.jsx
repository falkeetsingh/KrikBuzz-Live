import { AlertCircle, Loader2 } from "lucide-react";
import { useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../context/auth-context.js";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME_LENGTH = 80;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72;
const TABS = [
  { id: "login", label: "Sign in" },
  { id: "signup", label: "Sign up" },
];

function getSafeRedirectTarget(state) {
  const from = state?.from;
  if (!from || typeof from.pathname !== "string") {
    return "/";
  }
  if (
    !from.pathname.startsWith("/") ||
    from.pathname.startsWith("//") ||
    from.pathname.startsWith("/\\")
  ) {
    return "/";
  }
  if (from.pathname === "/auth") {
    return "/";
  }
  const search = typeof from.search === "string" ? from.search : "";
  const hash = typeof from.hash === "string" ? from.hash : "";
  return `${from.pathname}${search}${hash}`;
}

function utf8ByteLength(value) {
  return new TextEncoder().encode(value).length;
}

function validateForm({ mode, name, email, password }) {
  const errors = {};
  const trimmedEmail = email.trim().toLowerCase();

  if (mode === "signup") {
    if (name.trim().length === 0) {
      errors.name = "Name is required.";
    } else if (name.trim().length > MAX_NAME_LENGTH) {
      errors.name = `Name must not exceed ${MAX_NAME_LENGTH} characters.`;
    }
  }

  if (!EMAIL_PATTERN.test(trimmedEmail)) {
    errors.email = "Enter a valid email address.";
  }

  if (mode === "signup") {
    if (password.length < MIN_PASSWORD_LENGTH) {
      errors.password = `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    } else if (utf8ByteLength(password) > MAX_PASSWORD_BYTES) {
      errors.password = `Password must not exceed ${MAX_PASSWORD_BYTES} bytes.`;
    }
  } else if (password.length === 0) {
    errors.password = "Password is required.";
  }

  return errors;
}

export function AuthPage() {
  const { isAuthenticated, login, signup } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const redirectTarget = getSafeRedirectTarget(location.state);

  const [mode, setMode] = useState("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [serverError, setServerError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  if (isAuthenticated) {
    return <Navigate to={redirectTarget} replace />;
  }

  function switchMode(nextMode) {
    if (nextMode === mode || isSubmitting) {
      return;
    }
    setMode(nextMode);
    setFieldErrors({});
    setServerError(null);
  }

  function handleTabKeyDown(event) {
    const currentIndex = TABS.findIndex((tab) => tab.id === mode);
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const offset = event.key === "ArrowRight" ? 1 : -1;
      const next = TABS[(currentIndex + offset + TABS.length) % TABS.length];
      switchMode(next.id);
    } else if (event.key === "Home") {
      event.preventDefault();
      switchMode(TABS[0].id);
    } else if (event.key === "End") {
      event.preventDefault();
      switchMode(TABS[TABS.length - 1].id);
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }

    setServerError(null);
    const errors = validateForm({ mode, name, email, password });
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      return;
    }

    setIsSubmitting(true);
    try {
      const authenticatedUser =
        mode === "signup"
          ? await signup({
              name: name.trim(),
              email: email.trim().toLowerCase(),
              password,
            })
          : await login({
              email: email.trim().toLowerCase(),
              password,
            });
      if (authenticatedUser) {
        navigate(redirectTarget, { replace: true });
      }
    } catch (error) {
      setServerError(error?.message || "Authentication failed. Please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  const isSignup = mode === "signup";

  return (
    <div className="mx-auto w-full max-w-md py-4 sm:py-10">
      <div className="mb-6 text-center">
        <p className="text-xs font-semibold tracking-widest text-pitch uppercase">
          Fan Account
        </p>
        <h1 className="mt-2 text-2xl font-bold tracking-tight text-ink">
          {isSignup ? "Join KrikBuzz Live" : "Welcome back"}
        </h1>
        <p className="mt-1.5 text-sm text-ink-muted">
          {isSignup
            ? "Create a fan account for predictions, chat, and match insights."
            : "Sign in to access predictions, fan chat, and Ask the Match."}
        </p>
      </div>

      <div className="kb-card overflow-hidden">
        <div
          role="tablist"
          aria-label="Authentication options"
          onKeyDown={handleTabKeyDown}
          className="grid grid-cols-2 border-b border-line bg-canvas/50 p-1"
        >
          {TABS.map((tab) => {
            const selected = mode === tab.id;
            return (
              <button
                key={tab.id}
                id={`auth-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="auth-panel"
                tabIndex={selected ? 0 : -1}
                disabled={isSubmitting}
                onClick={() => switchMode(tab.id)}
                className={`rounded-lg py-2 text-sm font-semibold transition-colors ${
                  selected
                    ? "bg-surface-elevated text-ink shadow-xs ring-1 ring-line-strong"
                    : "text-ink-muted hover:text-ink"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <form
          id="auth-panel"
          role="tabpanel"
          aria-labelledby={`auth-tab-${mode}`}
          onSubmit={handleSubmit}
          noValidate
          className="space-y-4 p-5 sm:p-6"
        >
          {serverError ? (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-lg border border-danger/35 bg-danger-soft px-3.5 py-2.5 text-sm text-danger"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <span>{serverError}</span>
            </div>
          ) : null}

          {isSignup ? (
            <div>
              <label
                htmlFor="auth-name"
                className="mb-1.5 block text-sm font-medium text-ink"
              >
                Name
              </label>
              <input
                id="auth-name"
                name="name"
                type="text"
                autoComplete="name"
                required
                value={name}
                disabled={isSubmitting}
                aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? "auth-name-error" : undefined}
                onChange={(event) => setName(event.target.value)}
                placeholder="Your display name"
                maxLength={MAX_NAME_LENGTH}
                className="kb-input"
              />
              {fieldErrors.name ? (
                <p id="auth-name-error" className="mt-1.5 text-xs text-danger">
                  {fieldErrors.name}
                </p>
              ) : null}
            </div>
          ) : null}

          <div>
            <label
              htmlFor="auth-email"
              className="mb-1.5 block text-sm font-medium text-ink"
            >
              Email
            </label>
            <input
              id="auth-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              disabled={isSubmitting}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? "auth-email-error" : undefined}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="fan@example.com"
              className="kb-input"
            />
            {fieldErrors.email ? (
              <p id="auth-email-error" className="mt-1.5 text-xs text-danger">
                {fieldErrors.email}
              </p>
            ) : null}
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="mb-1.5 block text-sm font-medium text-ink"
            >
              Password
            </label>
            <input
              id="auth-password"
              name="password"
              type="password"
              autoComplete={isSignup ? "new-password" : "current-password"}
              required
              value={password}
              disabled={isSubmitting}
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={
                fieldErrors.password
                  ? "auth-password-error"
                  : isSignup
                    ? "auth-password-hint"
                    : undefined
              }
              onChange={(event) => setPassword(event.target.value)}
              placeholder={isSignup ? "Minimum 8 characters" : "Enter your password"}
              className="kb-input"
            />
            {fieldErrors.password ? (
              <p id="auth-password-error" className="mt-1.5 text-xs text-danger">
                {fieldErrors.password}
              </p>
            ) : isSignup ? (
              <p id="auth-password-hint" className="mt-1.5 text-xs text-ink-subtle">
                8 characters minimum, up to 72 bytes. New accounts always start
                as fans.
              </p>
            ) : null}
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="kb-btn-primary mt-2 w-full py-2.5 text-sm"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>{isSignup ? "Creating account..." : "Signing in..."}</span>
              </>
            ) : (
              <span>{isSignup ? "Create account" : "Sign in"}</span>
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
