import cors from "cors";
import { randomBytes } from "crypto";
import express, { Express } from "express";
import fs from "fs";
import path from "path";

import { closeDatabase, initDatabase, withSqliteWriteGate } from "./database.js";
import { startedFromBackup } from "./services/database/database-restore.js";
import { startReadWorkers, stopReadWorkers } from "./services/database/read-workers.js";
import { startWalMaintenance, stopWalMaintenance } from "./services/database/wal-maintenance.js";
import { authMiddleware } from "./middleware/auth.js";
import { compressResponses } from "./middleware/compress-responses.js";
import albumsRouter from "./routes/v1/album.js";
import appAuthRouter from "./routes/app-auth.js";
import artistsRouter from "./routes/v1/artist.js";
import authRouter from "./routes/auth.js";
import commandRouter from "./routes/v1/command.js";
import configRouter from "./routes/v1/config.js";
import eventsRouter from "./routes/events.js";
import historyRouter from "./routes/v1/history.js";
import discoverRouter from "./routes/v1/discover.js";
import playlistsRouter from "./routes/v1/playlists.js";
import wantedRouter from "./routes/v1/wanted.js";
import mediaFileRouter from "./routes/library-files.js";
import libraryBulkRouter from "./routes/library-bulk.js";
import logRouter from "./routes/log.js";
import mediaCoverRouter from "./routes/media-cover.js";
import mediaCoverProxyRouter from "./routes/media-cover-proxy.js";
import monitoringRouter from "./routes/monitoring.js";
import playbackRouter from "./routes/playback.js";
import providerRouter from "./routes/providers.js";
import queueRouter from "./routes/v1/queue.js";
import retagRouter from "./routes/retag.js";
import searchRouter from "./routes/search.js";
import statsRouter from "./routes/stats.js";
import statusRouter from "./routes/status.js";
import systemStatusRouter from "./routes/system-status.js";
import systemTaskRouter from "./routes/system-task.js";
import tracksRouter from "./routes/v1/track.js";
import trackFileRouter from "./routes/v1/trackfile.js";
import unmappedRouter from "./routes/unmapped.js";
import videosRouter from "./routes/v1/video.js";
import { closeAppLogging, initAppLogging } from "./services/config/app-logger.js";
import { getConfigSection, CONFIG_DIR, REPO_ROOT } from "./services/config/config.js";
import { downloadProcessor } from "./services/download/download-processor.js";
import { queueRescanFoldersPass, queueUpdateLibraryMetadata, startMonitoring } from "./services/commands/scheduler.js";
import {
  startRuntimeDiagnostics,
  trackRuntimeRequest,
} from "./services/commands/runtime-diagnostics.js";
import { runRuntimeMaintenance } from "./services/commands/runtime-maintenance.js";
import { getRecentHealthDiagnosticsSnapshot } from "./services/commands/health.js";
import { startPushMessages } from "./services/notifications/push-messages.js";
import { runRead } from "./services/database/read-workers.js";
import { CommandExecutor } from "./services/commands/command-executor.js";
import { CommandWorkerPool } from "./services/commands/worker/command-worker-pool.js";
import { readIntEnv } from "./utils/env.js";
import { ArtistTopTrackService } from "./services/music/artist-top-track-service.js";
import { CommandTrigger } from "./services/commands/command-trigger.js";
import { FileMutationJournal } from "./services/mediafiles/file-mutation-journal.js";
import { flushMediaServerNotifications } from "./services/media-servers/library-changes.js";

function initializeAuthEnvironment() {
  // DB-driven config, no local config.toml generation needed

  if (!process.env.ADMIN_PASSWORD) {
    const configuredPassword = String(getConfigSection("app").admin_password || "").trim();
    if (configuredPassword) {
      process.env.ADMIN_PASSWORD = configuredPassword;
      console.log("[AUTH] Loaded ADMIN_PASSWORD from database config.");
    }
  }

  // Playback URLs use the same HMAC key even when the optional dashboard
  // password is disabled. Never let an unauthenticated install fall back to a
  // public, hard-coded stream signing secret.
  if (!process.env.JWT_SECRET) {
    const secretFilePath = path.join(CONFIG_DIR, "jwt_secret");

    try {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });

      if (fs.existsSync(secretFilePath)) {
        const existingSecret = fs.readFileSync(secretFilePath, "utf-8").trim();
        if (existingSecret) {
          process.env.JWT_SECRET = existingSecret;
          console.log("[AUTH] Loaded JWT secret from runtime config.");
        }
      }

      if (!process.env.JWT_SECRET) {
        const newSecret = randomBytes(32).toString("hex");
        fs.writeFileSync(secretFilePath, `${newSecret}\n`, "utf-8");
        process.env.JWT_SECRET = newSecret;
        console.log("[AUTH] Generated JWT secret in runtime config.");
      }
    } catch (error) {
      process.env.JWT_SECRET = randomBytes(32).toString("hex");
      console.warn("[AUTH] Could not persist JWT secret to runtime config:", (error as Error).message);
      console.log("[AUTH] Using ephemeral JWT secret for this session.");
    }
  }

  if (!process.env.ADMIN_PASSWORD) {
    console.log("[AUTH] No admin password configured; API auth is disabled.");
  } else if (!process.env.JWT_SECRET) {
    console.warn("[AUTH] ADMIN_PASSWORD is configured, but no JWT secret is available.");
  }
}

initializeAuthEnvironment();

const DEFAULT_PORT = 3737;
const parsedPort = Number.parseInt(String(process.env.PORT || "").trim(), 10);
const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : DEFAULT_PORT;
const hostname = String(process.env.DISCOGENIUS_BIND_IP || "127.0.0.1").trim() || "127.0.0.1";

const app: Express = express();

let runtimeMaintenanceStarted = false;

async function runStartupMaintenance() {
  if (runtimeMaintenanceStarted) {
    return;
  }

  runtimeMaintenanceStarted = true;
  console.log("[Maintenance] Running deferred startup maintenance");

  try {
    await runRuntimeMaintenance();
    console.log("[Maintenance] Startup maintenance completed");
  } catch (error) {
    console.error("[Maintenance] Startup maintenance failed:", error);
  }
}

function scheduleStartupMaintenance() {
  if (process.env.DISCOGENIUS_STARTUP_MAINTENANCE !== "1") {
    console.log(
      "[Maintenance] Startup maintenance is disabled by default. " +
      "Set DISCOGENIUS_STARTUP_MAINTENANCE=1 to enable deferred startup maintenance.",
    );
    return;
  }

  const delayMs = readIntEnv("DISCOGENIUS_STARTUP_MAINTENANCE_DELAY_MS", 30000, 0);
  console.log(
    `[Maintenance] Startup maintenance scheduled in ${delayMs}ms ` +
    "(configure DISCOGENIUS_STARTUP_MAINTENANCE_DELAY_MS to change delay).",
  );

  const timer = setTimeout(() => {
    void runStartupMaintenance();
  }, delayMs);
  timer.unref();
}

app.use(compressResponses);
app.use(express.json());
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});
const configuredCorsOrigins = new Set(
  String(process.env.DISCOGENIUS_CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);
app.use(cors((req, callback) => {
  const origin = String(req.headers.origin || "").trim();
  let allowed = !origin || configuredCorsOrigins.has(origin);
  if (origin && !allowed) {
    try {
      const requestOrigin = `${req.protocol}://${req.get("host")}`;
      allowed = new URL(origin).origin === requestOrigin;
    } catch {
      allowed = false;
    }
  }
  callback(null, {
    origin: allowed ? origin || false : false,
    credentials: allowed,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  });
}));

initDatabase();

initAppLogging();
const fileRecoveryErrors = await FileMutationJournal.recoverPending();
for (const error of fileRecoveryErrors) console.error(`[FileRecovery] ${error}`);
const { recoverArtworkMaterializeFollowUps } = await import("./services/metadata/artwork-materialize-followup.js");
const artworkFollowUpErrors = await recoverArtworkMaterializeFollowUps();
for (const error of artworkFollowUpErrors) console.error(`[ArtworkFollowUp] ${error}`);
startRuntimeDiagnostics();
// Curation chaining (RefreshArtist → RescanFolders → CurateArtist) is driven
// from inside the command workers (see command-worker-entry) so its addJob
// enqueues run off the main thread. Initialising it here too would double-enqueue
// from the bridged events.

// WAL wrap/truncate runs on the dedicated maintenance thread. A PASSIVE
// checkpoint on this event loop still copies frames synchronously; with a
// large WAL that stalls /ping the same way a blocked writer does.
startWalMaintenance();
startReadWorkers();

app.use((req, res, next) => {
  const finishTracking = trackRuntimeRequest(req.method, req.originalUrl || req.path);

  res.on("finish", () => {
    finishTracking(res.statusCode);
  });

  res.on("close", () => {
    finishTracking(res.statusCode || 499);
  });

  next();
});

app.use("/app-auth", appAuthRouter);
app.use("/api/app-auth", appAuthRouter);
app.use("/media-cover", mediaCoverRouter);
app.use("/media-cover-proxy", mediaCoverProxyRouter);

// Auth is an infra endpoint, kept un-versioned (as in /login, /ping).
app.use("/api/auth", authMiddleware, authRouter);

// All business/resource routers live under a single /api/v1 namespace.
app.use("/api/v1/config", authMiddleware, configRouter);
app.use("/api/v1/artist", authMiddleware, artistsRouter);
app.use("/api/v1/album", authMiddleware, albumsRouter);
app.use("/api/v1/track", authMiddleware, tracksRouter);
app.use("/api/v1/trackfile", authMiddleware, trackFileRouter);
app.use("/api/v1/video", authMiddleware, videosRouter);
app.use("/api/v1/queue", authMiddleware, queueRouter);
app.use("/api/v1/command", authMiddleware, commandRouter);
app.use("/api/v1/history", authMiddleware, historyRouter);
app.use("/api/v1/discover", authMiddleware, discoverRouter);
app.use("/api/v1/playlists", authMiddleware, playlistsRouter);
app.use("/api/v1/wanted", authMiddleware, wantedRouter);
app.use("/api/v1/search", authMiddleware, searchRouter);
app.use("/api/v1/provider", authMiddleware, providerRouter);
app.use("/api/v1/retag", authMiddleware, retagRouter);
app.use("/api/v1/stats", authMiddleware, statsRouter);
app.use("/api/v1/system/task", authMiddleware, systemTaskRouter);
app.use("/api/v1/system/status", authMiddleware, systemStatusRouter);
app.use("/api/v1/mediaFile", authMiddleware, mediaFileRouter);
app.use("/api/v1/library-bulk", authMiddleware, libraryBulkRouter);
app.use("/api/v1/monitoring", authMiddleware, monitoringRouter);
app.use("/api/v1/status", authMiddleware, statusRouter);
app.use("/api/v1/log", authMiddleware, logRouter);
app.use("/api/v1/events", authMiddleware, eventsRouter);
app.use("/api/v1/unmapped", authMiddleware, unmappedRouter);

// Media streaming stays un-versioned: binary/stream endpoints whose URLs are
// generated by the backend and consumed directly by the player/browser.
app.use("/api/playback", playbackRouter);

// Docker / Compose liveness. Public health responses deliberately expose only
// aggregate status; authenticated diagnostics live on /api/health. A failed
// deep check or last week's import must not mark the container unhealthy and
// block the Apple Music wrapper's depends_on.
app.get("/ping", (_req, res) => {
  res.status(200).type("text/plain").send("pong");
});
app.get("/api/ping", (_req, res) => {
  res.status(200).type("text/plain").send("pong");
});

app.get("/health", async (_req, res) => {
  // Liveness only. Diagnostic snapshots (queue, WAL, imports) live on
  // /api/health so a stale command or last week's failed import cannot 503
  // a reverse-proxy probe and restart a busy process. providerAuth is a
  // read of the persisted login state. status stays "ok" even when a
  // provider needs a new login.
  res.setHeader("cache-control", "no-store");
  let providerAuth: Awaited<ReturnType<typeof runRead<"providerAuth">>> = [];
  try {
    providerAuth = await runRead("providerAuth");
  } catch {
    providerAuth = [];
  }
  res.status(200).json({ status: "ok", providerAuth });
});

app.get("/api/health", authMiddleware, async (_req, res, next) => {
  try {
    const preflight = await getRecentHealthDiagnosticsSnapshot();
    res.setHeader("cache-control", "no-store");
    res.status(preflight.status === "unhealthy" ? 503 : 200)
      .json({ status: preflight.status, runtime: preflight.runtime, preflight });
  } catch (error) {
    next(error);
  }
});

app.use((err: any, _req: any, res: any, _next: any) => {
  const status = err.status || err.statusCode || 500;
  const message = status < 500 ? (err.message || "Request failed") : "Internal server error";
  if (status >= 500) {
    console.error("[ERROR]", err);
  }
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  }
});

const frontendPath = path.join(REPO_ROOT, "app", "dist");
console.log(`[SERVER] Repo root: ${REPO_ROOT}`);
console.log(`[SERVER] Looking for frontend at: ${frontendPath}`);

if (fs.existsSync(frontendPath)) {
  console.log(`[SERVER] Serving frontend from: ${frontendPath}`);

  app.use(express.static(frontendPath, {
    setHeaders: (res, filePath) => {
      const normalizedPath = filePath.replace(/\\/g, "/");
      if (
        normalizedPath.endsWith("/index.html")
        || normalizedPath.endsWith("/sw.js")
        || normalizedPath.endsWith("/manifest.json")
      ) {
        res.setHeader("Cache-Control", "no-store");
      }
    },
  }));

  app.get("*", (req, res) => {
    if (
      req.path.startsWith("/api")
      || req.path.startsWith("/app-auth")
      || req.path.startsWith("/proxy")
      || req.path.startsWith("/services")
      || req.path.startsWith("/health")
      || req.path.startsWith("/ping")
    ) {
      return res.status(404).json({ error: "Not found" });
    }

    res.sendFile(path.join(frontendPath, "index.html"));
  });
} else {
  console.log(`[SERVER] Frontend not found at ${frontendPath} - run 'yarn --cwd app build' first`);
}

const server = app.listen(port, () => {
  console.log(`⚡️ [SERVER]: Server is running at http://${hostname}:${port}`);

  import("./services/providers/token-refresh.js").then(({ startTokenRefreshInterval }) => {
    startTokenRefreshInterval();
  }).catch((error) => {
    console.error("Failed to start token refresh:", error);
  });

  // Sync provider credentials into their downloader configs and provision the
  // Apple wrapper sidecar's supervisor script into the shared data dir. The
  // sidecar's bootstrap entrypoint waits for that script, so a returning (or
  // fresh) deploy self-heals even before the first login.
  import("./services/providers/index.js").then(({ streamingProviderManager }) =>
    streamingProviderManager.syncProviderCredentials(),
  ).catch((error) => {
    console.error("Failed to sync provider credentials at boot:", error);
  });

  startPushMessages();
  scheduleStartupMaintenance();

  // Local matcher replay. Stored automatic matches stay candidates until this
  // pass rewrites them; it must not block listen and it does not call providers.
  import("./services/music/matcher-replay-service.js").then(({ startStoredMatcherReplay }) => {
    startStoredMatcherReplay();
  }).catch((error) => {
    console.error("Failed to start stored matcher replay:", error);
  });

  // Always start the off-thread command worker pool at boot (no toggle). Both
  // the command executor and the download processor's import step dispatch
  // heavy work here so it never blocks the main HTTP/SSE thread.
  try {
    CommandWorkerPool.start();
  } catch (error) {
    console.error("Failed to start command worker pool:", error);
  }

  if (process.env.DISCOGENIUS_DISABLE_DOWNLOADS === "1") {
    console.log("[APP] Download processor disabled via DISCOGENIUS_DISABLE_DOWNLOADS=1");
  } else {
    console.log("[APP] Initializing download processor...");
    downloadProcessor.initialize().catch((error) => {
      console.error("Failed to initialize download processor:", error);
    });
  }

  setTimeout(() => {
    getRecentHealthDiagnosticsSnapshot().then((health) => {
      if (health.status === "healthy") return;
      console.warn("[HEALTH] Startup preflight found issues:");
      for (const issue of health.issues) {
        console.warn(`[HEALTH] ${issue.scope}: ${issue.message}`);
      }
    }).catch((error) => console.error("[HEALTH] Startup preflight failed:", error));
    void (async () => {
      if (process.env.DISCOGENIUS_DISABLE_MONITORING === "1") {
        console.log("[APP] Monitoring disabled via DISCOGENIUS_DISABLE_MONITORING=1");
      } else {
        try {
          await withSqliteWriteGate(() => startMonitoring(), "server:startup");
        } catch (error) {
          console.error("Failed to start monitoring:", error);
        }
      }

      if (process.env.DISCOGENIUS_DISABLE_SCHEDULER === "1") {
        console.log("[APP] Command executor disabled via DISCOGENIUS_DISABLE_SCHEDULER=1");
      } else {
        try {
          await CommandExecutor.start();
          if (startedFromBackup()) {
            await withSqliteWriteGate(() => queueRescanFoldersPass({ trigger: CommandTrigger.Scheduled, addNewArtists: true, filter: "none" }), "server:startup");
          }
          if (ArtistTopTrackService.countMissingMonitoredArtists() > 0) {
            await withSqliteWriteGate(() => queueUpdateLibraryMetadata({ trigger: CommandTrigger.Scheduled }), "server:startup");
          }
        } catch (error) {
          console.error("Failed to start command executor:", error);
        }
      }
    })();
  }, 1000);
});

let shuttingDown = false;

async function shutdown(signal: string) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  console.log(`[APP] ${signal} received, shutting down...`);
  CommandExecutor.stop();

  try {
    // Suspend, not pause: pausing would persist download_queue_paused and the
    // next start would come back paused with nothing to un-pause it.
    await downloadProcessor.suspend();
  } catch (error) {
    console.warn("[APP] Failed to suspend download processor during shutdown:", error);
  }

  try {
    await CommandWorkerPool.stop({ drain: true });
  } catch (error) {
    console.warn("[APP] Failed to stop command worker pool during shutdown:", error);
  }

  try {
    await flushMediaServerNotifications();
  } catch (error) {
    console.warn("[APP] Failed to flush media server notifications during shutdown:", error);
  }

  // After the writers are gone, so the final checkpoint on close has no one to
  // wait for.
  stopReadWorkers();
  await stopWalMaintenance();

  const forceExitTimer = setTimeout(() => {
    closeAppLogging();
    closeDatabase();
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  server.close(() => {
    closeAppLogging();
    closeDatabase();
    clearTimeout(forceExitTimer);
    process.exit(0);
  });
  // Activity/event streams can stay open indefinitely. Writers have drained;
  // these response connections must not force an otherwise clean shutdown to
  // hit the exit timeout.
  server.closeAllConnections();
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

// Last-resort guards: a failure escaping a
// background task must be logged, never abort the server. Node's default for an
// unhandled rejection is process death — under heavy write load that turned one
// SQLITE_BUSY into a crash-restart loop that lost hours of queued work.
process.on("unhandledRejection", (reason) => {
  console.error("[FATAL-GUARD] Unhandled promise rejection (continuing):", reason);
});

server.on("error", (error) => {
  console.error("[SERVER] Could not listen:", error);
  process.exit(1);
});

process.on("uncaughtException", (error) => {
  console.error("[FATAL-GUARD] Uncaught exception (continuing):", error);
});
