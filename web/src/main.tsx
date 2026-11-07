import "./styles.css";
import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider, createConfig, http } from "wagmi";
import { injected } from "wagmi/connectors";
import { sepolia } from "wagmi/chains";
import { BrowserRouter, Link, Navigate, Route, Routes } from "react-router-dom";
import { deployment, sepoliaRpc } from "@/lib/config";
import { AppShell } from "@/components/AppShell";

// Route-level code splitting: owner/wallet and history code load only when visited.
const DashboardPage = lazy(() => import("@/pages/DashboardPage").then((m) => ({ default: m.DashboardPage })));
const VerifyPage = lazy(() => import("@/pages/VerifyPage").then((m) => ({ default: m.VerifyPage })));
const PromotePage = lazy(() => import("@/pages/PromotePage").then((m) => ({ default: m.PromotePage })));
const ReleasesPage = lazy(() => import("@/pages/ReleasesPage").then((m) => ({ default: m.ReleasesPage })));

function PageFallback() {
  return <div role="status" aria-live="polite" className="py-24 text-center text-xs text-muted-foreground">Loading…</div>;
}

function NotFoundPage() {
  return <section className="py-24 text-center">
    <p className="eyebrow">404</p>
    <h1 className="mt-3 text-3xl font-medium tracking-tight">This page doesn't exist.</h1>
    <p className="mt-3 text-sm text-muted-foreground">Check the address, or go back to the overview.</p>
    <Link className="mt-6 inline-block text-sm underline underline-offset-4" to="/">Back to overview</Link>
  </section>;
}

export const wagmiConfig = createConfig({
  chains: [sepolia],
  connectors: [injected()],
  transports: { [sepolia.id]: sepoliaRpc ?? http() },
});

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 15_000, retry: 1, refetchOnWindowFocus: false } },
});

function App() {
  return <WagmiProvider config={wagmiConfig}><QueryClientProvider client={queryClient}><BrowserRouter>
    <Suspense fallback={<PageFallback />}><Routes><Route element={<AppShell />}>
      <Route index element={<Suspense fallback={<PageFallback />}><DashboardPage /></Suspense>} />
      {/* OAuth sign-in returns here (server/src/auth.ts). There is no separate dashboard yet. */}
      <Route path="dashboard" element={<Navigate to="/" replace />} />
      <Route path="verify" element={<Suspense fallback={<PageFallback />}><VerifyPage /></Suspense>} />
      <Route path="promote" element={<Suspense fallback={<PageFallback />}><PromotePage /></Suspense>} />
      <Route path="releases" element={<Suspense fallback={<PageFallback />}><ReleasesPage /></Suspense>} />
      <Route path="*" element={<NotFoundPage />} />
    </Route></Routes></Suspense>
  </BrowserRouter></QueryClientProvider></WagmiProvider>;
}

document.title = `ENSure · ${deployment.projectName}`;
ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
