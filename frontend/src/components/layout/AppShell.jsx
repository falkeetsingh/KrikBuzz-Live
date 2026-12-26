import { AppHeader } from "./AppHeader.jsx";

export function AppShell({ children }) {
  return (
    <div className="flex min-h-svh flex-col">
      <AppHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
        {children}
      </main>
      <footer className="border-t border-line/70 py-4 text-center text-xs text-ink-subtle">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          KrikBuzz Live · Real-time cricket match centre
        </div>
      </footer>
    </div>
  );
}
