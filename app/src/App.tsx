import { lazyWithRetry } from "@/utils/lazyWithRetry";
import { Toaster } from "@/components/ui/toaster";
import { Suspense, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Routes, Route } from "react-router-dom";
import { FluentThemeProvider } from "@/providers/FluentThemeProvider";
import { AppAuthProvider } from "@/providers/AppAuthProvider";
import { UltraBlurProvider } from "@/providers/UltraBlurProvider";
import { QueueStatusProvider } from "@/providers/QueueStatusProvider";
import { PlayerProvider } from "@/providers/PlayerProvider";
import { LIBRARY_TABS } from "@/pages/library/libraryTabs";
import AppBootstrapGate from "@/components/AppBootstrapGate";
import Layout from "@/components/Layout";
import ErrorBoundary from "@/components/ErrorBoundary";
import PageErrorBoundary from "@/components/PageErrorBoundary";
import RouteLoadingFallback from "@/components/loading/RouteLoadingFallback";

// Lazy-loaded pages for code splitting
const Auth = lazyWithRetry(() => import("@/pages/Auth"));
const AdminLogin = lazyWithRetry(() => import("@/pages/AdminLogin"));
const Library = lazyWithRetry(() => import("@/pages/Library"));
const ArtistPage = lazyWithRetry(() => import("@/pages/ArtistPage"));
const AlbumPage = lazyWithRetry(() => import("@/pages/AlbumPage"));
const QueuePage = lazyWithRetry(() => import("@/pages/activity/QueuePage"));
const HistoryPage = lazyWithRetry(() => import("@/pages/activity/HistoryPage"));
const DiscoverPage = lazyWithRetry(() => import("@/pages/DiscoverPage"));
const PlaylistsPage = lazyWithRetry(() => import("@/pages/PlaylistsPage"));
const PlaylistPage = lazyWithRetry(() => import("@/pages/PlaylistPage"));
const MissingPage = lazyWithRetry(() => import("@/pages/MissingPage"));
const UnmappedFilesPage = lazyWithRetry(() => import("@/pages/activity/UnmappedFilesPage"));
const BackupsPage = lazyWithRetry(() => import("@/pages/BackupsPage"));
const TasksPage = lazyWithRetry(() => import("@/pages/TasksPage"));
const VideoPage = lazyWithRetry(() => import("@/pages/VideoPage"));
const SettingsPage = lazyWithRetry(() => import("@/pages/SettingsPage"));
const StatusPage = lazyWithRetry(() => import("@/pages/StatusPage"));
const NotFound = lazyWithRetry(() => import("@/pages/NotFound"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10000),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
});

const PageFallback = () => <RouteLoadingFallback />;

const SuspendedPage = ({
  children,
  pageName,
}: {
  children: ReactNode;
  pageName?: string;
}) => (
  <Suspense fallback={<PageFallback />}>
    {pageName ? (
      <PageErrorBoundary pageName={pageName}>{children}</PageErrorBoundary>
    ) : (
      children
    )}
  </Suspense>
);

export function AppRoutes() {
  return (
    <Routes>
      <Route
        path="/login"
        element={
          <SuspendedPage>
            <AdminLogin />
          </SuspendedPage>
        }
      />

      <Route element={<AppBootstrapGate />}>
        <Route element={<Layout />}>
          <Route
            path="/auth"
            element={
              <SuspendedPage>
                <Auth />
              </SuspendedPage>
            }
          />
          {LIBRARY_TABS.map((tab) => (
            <Route
              key={tab.key}
              path={tab.path}
              element={
                <SuspendedPage pageName="Library">
                  <Library tab={tab.key} />
                </SuspendedPage>
              }
            />
          ))}
          <Route
            path="/library"
            element={<Navigate to="/" replace />}
          />
          <Route
            path="/discover"
            element={
              <SuspendedPage pageName="Discover">
                <DiscoverPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/playlists"
            element={
              <SuspendedPage pageName="Playlists">
                <PlaylistsPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/playlists/:provider/:category/:listId"
            element={
              <SuspendedPage pageName="Playlist">
                <PlaylistPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/wanted/missing"
            element={
              <SuspendedPage pageName="Missing">
                <MissingPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/unmapped"
            element={
              <SuspendedPage pageName="Unmapped files">
                <UnmappedFilesPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/artist/:artistId"
            element={
              <SuspendedPage pageName="Artist">
                <ArtistPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/album/:albumId"
            element={
              <SuspendedPage pageName="Album">
                <AlbumPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/video/:videoId"
            element={
              <SuspendedPage pageName="Video">
                <VideoPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/dashboard"
            element={<Navigate to="/activity/queue" replace />}
          />
          <Route
            path="/activity/queue"
            element={
              <SuspendedPage pageName="Queue">
                <QueuePage />
              </SuspendedPage>
            }
          />
          <Route
            path="/activity/history"
            element={
              <SuspendedPage pageName="History">
                <HistoryPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/settings/:section?"
            element={
              <SuspendedPage pageName="Settings">
                <SettingsPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/system/tasks"
            element={
              <SuspendedPage pageName="Tasks">
                <TasksPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/system/backups"
            element={
              <SuspendedPage pageName="Backups">
                <BackupsPage />
              </SuspendedPage>
            }
          />
          <Route
            path="/system/status"
            element={
              <SuspendedPage pageName="Status">
                <StatusPage />
              </SuspendedPage>
            }
          />

          <Route
            path="*"
            element={
              <SuspendedPage>
                <NotFound />
              </SuspendedPage>
            }
          />
        </Route>
      </Route>
    </Routes>
  );
}

const App = () => {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <FluentThemeProvider defaultTheme="system" storageKey="discogenius-theme">
          <AppAuthProvider>
            <UltraBlurProvider>
              <QueueStatusProvider>
                <Toaster />
                <BrowserRouter future={{ v7_relativeSplatPath: true }}>
                  <PlayerProvider>
                    <AppRoutes />
                  </PlayerProvider>
                </BrowserRouter>
              </QueueStatusProvider>
            </UltraBlurProvider>
          </AppAuthProvider>
        </FluentThemeProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
};

export default App;
