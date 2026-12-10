import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "./auth/AuthContext";
import { App } from "./App";
import { isAndroidApp, restoreAndroidSession } from "./api/androidTransport";
import { clearToken, storeToken } from "./api/client";
import "./styles.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});
// Cache only the versioned application shell; private API data uses the account-scoped recovery store.
if (!isAndroidApp && import.meta.env.PROD && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js").catch(() => {
    console.warn("Offline application shell is unavailable; keep this page open while offline.");
  });
}
async function start() {
  if (isAndroidApp) {
    const token = await restoreAndroidSession().catch(() => undefined);
    if (token) storeToken(token);
    else clearToken();
  }
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

void start();
