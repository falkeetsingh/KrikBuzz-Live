import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../../context/auth-context.js";
import { StatePanel } from "../common/StatePanel.jsx";

export function ProtectedRoute({ children }) {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return (
      <StatePanel
        variant="loading"
        title="Checking your session"
        description="Please wait while we restore your account."
      />
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/auth" replace state={{ from: location }} />;
  }

  return children;
}
