import { LogIn, LogOut, UserRound } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useAuth } from "../../context/auth-context.js";

export function AppHeader() {
  const { user, isAuthenticated, logout } = useAuth();
  const location = useLocation();

  const onAuthPage = location.pathname === "/auth";

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-canvas/90 backdrop-blur-md">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-3 py-3 sm:gap-3 sm:px-6">
        <div className="flex shrink-0 items-center">
          <Link
            to="/"
            className="flex items-center gap-2 rounded-lg py-0.5 text-ink no-underline sm:gap-2.5"
          >
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-pitch/40 bg-pitch-soft text-xs font-extrabold tracking-tight text-pitch"
              aria-hidden="true"
            >
              KB
            </span>
            <span className="text-sm font-bold tracking-tight whitespace-nowrap sm:text-lg">
              KrikBuzz <span className="text-pitch">Live</span>
            </span>
          </Link>
        </div>

        <nav
          aria-label="Primary"
          className="flex min-w-0 items-center gap-1.5 sm:gap-3"
        >
          {isAuthenticated ? (
            <>
              <div
                className="flex min-w-0 max-w-[96px] items-center gap-1.5 rounded-full border border-line bg-surface px-2 py-1.5 text-xs text-ink sm:max-w-[220px] sm:gap-2 sm:px-3"
                title={user.name}
              >
                <UserRound
                  className="h-3.5 w-3.5 shrink-0 text-pitch"
                  aria-hidden="true"
                />
                <span className="truncate font-medium">{user.name}</span>
              </div>
              <button
                type="button"
                onClick={logout}
                className="kb-btn-secondary shrink-0 px-2.5 py-1.5 text-xs whitespace-nowrap sm:px-3 sm:text-sm"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Sign out</span>
              </button>
            </>
          ) : onAuthPage ? (
            <Link
              to="/"
              className="kb-btn-secondary px-3 py-1.5 text-xs no-underline sm:text-sm"
            >
              Match centre
            </Link>
          ) : (
            <Link
              to="/auth"
              state={{ from: location }}
              className="kb-btn-primary px-3.5 py-1.5 text-xs no-underline sm:text-sm"
            >
              <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Sign in</span>
            </Link>
          )}
        </nav>
      </div>
    </header>
  );
}
