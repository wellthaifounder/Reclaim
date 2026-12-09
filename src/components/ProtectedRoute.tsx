import { useEffect, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Loader2 } from "lucide-react";
import {
  CONSENT_PATH,
  isValidAuthorizationId,
  PENDING_CONSENT_KEY,
} from "@/lib/oauthConsentPath";

interface ProtectedRouteProps {
  children: React.ReactNode;
}

export function ProtectedRoute({ children }: ProtectedRouteProps) {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);
  const location = useLocation();

  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setIsAuthenticated(!!session);
    });

    // Check current session immediately
    supabase.auth.getSession().then(({ data: { session } }) => {
      setIsAuthenticated(!!session);
    });

    return () => subscription.unsubscribe();
  }, []);

  if (isAuthenticated === null) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!isAuthenticated) {
    // A connector sign-in (Claude → Reclaim) that arrives signed out must
    // land back on the consent screen after /auth, not on the dashboard.
    if (location.pathname === CONSENT_PATH) {
      const id = new URLSearchParams(location.search).get("authorization_id");
      if (isValidAuthorizationId(id)) {
        sessionStorage.setItem(PENDING_CONSENT_KEY, id);
      }
    }
    return <Navigate to="/auth" replace />;
  }

  return <>{children}</>;
}
