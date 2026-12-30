import { useContext } from "react";
import { Navigate } from "react-router-dom";
import { RefreshCw, LogOut, AlertTriangle } from "lucide-react";
import { AuthContext } from "../context/AuthContext";

export default function ProtectedRoute({ children }) {
  const { token, user, loading, sessionError, retrySession, logout } = useContext(AuthContext);

  if (loading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[var(--bg-base)] text-[var(--text-secondary)]">
        <div className="flex flex-col items-center gap-3">
          <div className="w-6 h-6 border-2 border-cyan-500 border-t-transparent rounded-full animate-spin" />
          <span className="text-xs font-medium">Carregando sessão...</span>
        </div>
      </div>
    );
  }

  if (!token) {
    return <Navigate to="/login" replace />;
  }

  if (!user && sessionError) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[var(--bg-base)] p-6">
        <div className="max-w-md w-full bg-[var(--bg-surface)] border border-[var(--border-medium)] rounded-2xl p-6 text-center space-y-4 shadow-lg">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 text-amber-500 flex items-center justify-center mx-auto">
            <AlertTriangle size={24} />
          </div>
          <div>
            <h1 className="text-lg font-bold text-[var(--text-primary)]">Erro ao carregar sua conta</h1>
            <p className="text-xs text-[var(--text-secondary)] mt-1">{sessionError}</p>
          </div>
          <div className="flex gap-2 justify-center pt-1">
            <button type="button" onClick={retrySession} className="btn-primary text-xs py-2 px-4">
              <RefreshCw size={14} />
              Tentar novamente
            </button>
            <button type="button" onClick={logout} className="btn-outline text-xs py-2 px-4">
              <LogOut size={14} />
              Sair
            </button>
          </div>
        </div>
      </div>
    );
  }

  return children;
}
