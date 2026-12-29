import { CommandPriority, CommandTrigger } from "../../services/commands/command-trigger.js";
import { CommandQueueManager } from "../../services/commands/command-queue-manager.js";
import { CommandNames } from "../../services/commands/command-names.js";
import { Router, type Request, type Response } from "express";
import { getConfigSection, updateConfig, Config } from "../../services/config/config.js";
import { streamingProviderManager } from "../../services/providers/index.js";
import { getAppReleaseInfo } from "../../services/config/app-release.js";
import {
  parseAccountConfigUpdate,
  parseBackupConfigUpdate,
  parseCatalogConfigUpdate,
  parseFilteringConfigUpdate,
  parseMetadataConfigUpdate,
  parseNamingConfigUpdate,
  parsePathConfigUpdate,
  parsePublicAppConfigUpdate,
  parseQualityConfigUpdate,
} from "../../contracts/config-updates.js";
import { catalogProviderRegistry } from "../../services/catalog/index.js";
import { buildMbPostgresDsn, buildMbSearchWebUrl, normalizeMbHost } from "../../services/catalog/mb-connection.js";
import {
  getObjectBody,
  isRequestValidationError,
} from "../../utils/request-validation.js";
import pg from "pg";
import { db, isSqliteBusyError, type SyncWriteWork, withSqliteWriteGate } from "../../database.js";
import { applyCreditedScope, creditedAlbums } from "../../services/music/credited-scope.js";
import { syncLibrariesFromSettings } from "../../services/music/library-curation-repository.js";

const { Client: PgClient } = pg;
import { sendPushMessage } from "../../services/notifications/push-messages.js";
import { checkMediaServer, lastComparison, lastPlaylistSync } from "../../services/media-servers/media-server-check.js";
import { queueMediaServerPlaylistSync } from "../../services/media-servers/playlist-sync.js";
import { MEDIA_SERVERS } from "../../contracts/config.js";
import type { LibraryPathKey, MediaServersConfigContract, NotificationsConfigContract, PathSettingsContract, PublicAppConfigContract } from "../../contracts/config.js";
import { previewNamingConfig, validateNamingConfig } from "../../services/config/naming.js";

import {
  queueCheckUpgradesPass,
  queueConvertLossless,
  queueReconcileLyrics,
  queueConfigPrune,
  queueCurationPass,
  queueMetadataRefreshPass,
} from "../../services/commands/scheduler.js";

/** Same yield-and-retry budget as queue/album writes: settings persist in SQLite. */
function runConfigUserWrite<T>(operation: SyncWriteWork<T>): Promise<T> {
  return withSqliteWriteGate(operation, "route:v1:config");
}

function configMutationHttpStatus(error: unknown): number {
  if (isRequestValidationError(error)) return 400;
  if (isSqliteBusyError(error)) return 503;
  return 500;
}

const router = Router();

router.post("/artwork-cache/cleanup", async (req,res) => {
  try {
    if (req.body !== undefined && Object.keys(getObjectBody(req.body)).length) {
      res.status(400).json({detail:"Artwork cleanup does not accept client checkpoints"});return;
    }
    const commandId=await runConfigUserWrite(()=>CommandQueueManager.push(CommandNames.ConfigPrune,
      {cleanupArtworkCache:true},"artwork-cache-cleanup",0,CommandTrigger.Manual));
    res.status(202).json({commandId});
  } catch (error: unknown) {
    res.status(configMutationHttpStatus(error)).json({detail:error instanceof Error ? error.message : String(error)});
  }
});

/**
 * Re-resolve album artwork for the given artists and replace their cover
 * sidecars and embedded covers through the normal artwork reconciliation,
 * without revisiting the rest of the library.
 */
router.post("/artwork/reapply", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    const rawArtistIds = body.artistIds;
    if (
      !Array.isArray(rawArtistIds)
      || rawArtistIds.length === 0
      || rawArtistIds.length > 5000
      || rawArtistIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      res.status(400).json({ detail: "artistIds must contain 1 to 5000 non-empty identifiers" });
      return;
    }
    const artistIds = [...new Set(rawArtistIds.map((id) => String(id).trim()))].sort();
    const commandId = await runConfigUserWrite(() => CommandQueueManager.push(
      CommandNames.ConfigPrune,
      { refreshArtworkPreference: true, artistIds },
      `artwork-reapply:${artistIds.join(",").slice(0, 200)}:${artistIds.length}`,
      0,
      CommandTrigger.Manual,
    ));
    res.status(202).json({ commandId, artists: artistIds.length });
  } catch (error: unknown) {
    res.status(configMutationHttpStatus(error)).json({ detail: error instanceof Error ? error.message : String(error) });
  }
});

async function syncDownloadBackends(): Promise<void> {
  await streamingProviderManager.syncProviderSettings();
}

router.get("/account", (_, res) => {
  try {
    const config = Config.getAccountConfig();
    res.json(config);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/account", async (req, res) => {
  try {
    const updates = parseAccountConfigUpdate(getObjectBody(req.body), Config.getAccountConfig());
    await runConfigUserWrite(() => updateConfig("account", updates));
    res.json({ success: true });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/app", (_, res) => {
  try {
    const config = getConfigSection("app");
    const response: PublicAppConfigContract = {
      acoustid_api_key: config.acoustid_api_key,
    };
    res.json(response);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/app", async (req, res) => {
  try {
    const updates = parsePublicAppConfigUpdate(getObjectBody(req.body), {
      acoustid_api_key: getConfigSection("app").acoustid_api_key,
    });
    await runConfigUserWrite(() => updateConfig("app", updates));
    res.json({ success: true });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/backup", (_, res) => {
  try {
    res.json(getConfigSection("backup"));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/backup", async (req, res) => {
  try {
    const updates = parseBackupConfigUpdate(getObjectBody(req.body), getConfigSection("backup"));
    await runConfigUserWrite(() => updateConfig("backup", updates));
    res.json({ success: true });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/about", async (_, res) => {
  try {
    res.json(await getAppReleaseInfo());
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/quality", (_, res) => {
  try {
    const config = getConfigSection("quality");
    res.json(config);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/quality", async (req, res) => {
  try {
    const previous = getConfigSection("quality");
    const updates = parseQualityConfigUpdate(getObjectBody(req.body), previous);
    await runConfigUserWrite(() => {
      updateConfig("quality", updates);
      // Stereo library profile follows audio_quality (max/high/normal/low).
      syncLibrariesFromSettings(db);
    });
    await syncDownloadBackends();

    // Changing a quality target is applied to existing files through the
    // queued CheckUpgrades command (upgrade below target, conform above it),
    // never as inline work on the request.
    const finalConfig = getConfigSection("quality");
    if (finalConfig.audio_quality !== previous.audio_quality || finalConfig.video_quality !== previous.video_quality) {
      await runConfigUserWrite(() => queueCheckUpgradesPass({ trigger: CommandTrigger.Manual, mode: "settings" }));
    }
    const losslessTurnedOn = finalConfig.lossless_storage !== "off" && previous.lossless_storage === "off";
    const recompressTurnedOn = finalConfig.recompress_flac_level8 === true && previous.recompress_flac_level8 !== true;
    if (finalConfig.embed_lyrics !== previous.embed_lyrics) {
      await runConfigUserWrite(() => queueReconcileLyrics({ trigger: CommandTrigger.Manual }));
    }
    if (losslessTurnedOn || recompressTurnedOn) {
      await runConfigUserWrite(() => queueConvertLossless({ trigger: CommandTrigger.Manual }));
    }

    res.json({ success: true });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/catalog", (_, res) => {
  try {
    res.json(getConfigSection("catalog"));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/catalog", async (req, res) => {
  try {
    const updates = parseCatalogConfigUpdate(getObjectBody(req.body), getConfigSection("catalog"));
    await runConfigUserWrite(() => updateConfig("catalog", updates));
    // Re-resolve the active catalog source so the change takes effect immediately.
    catalogProviderRegistry.refreshFromConfig();
    res.json({ success: true, activeSource: catalogProviderRegistry.getActiveId() });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

/**
 * Probe the MusicBrainz-docker Postgres connection: connect and resolve a
 * universally-present MBID (The Beatles) so it validates both reachability and
 * that the catalog schema/data is loaded. Also reports whether a co-located
 * Solr web server (full-stack mirror) is reachable for search.
 */
router.post("/catalog/test", async (req, res) => {
  const body = getObjectBody(req.body);
  const requestedHost = typeof body.musicbrainz_host === "string" ? body.musicbrainz_host.trim() : "";
  const host = normalizeMbHost(requestedHost || getConfigSection("catalog").musicbrainz_host);
  const dsn = buildMbPostgresDsn(host);
  const searchWebUrl = buildMbSearchWebUrl(host);

  const client = new PgClient({ connectionString: dsn, statement_timeout: 8000, query_timeout: 8000 });
  try {
    await client.connect();
    const result = await client.query(
      "SELECT name FROM musicbrainz.artist WHERE gid = $1",
      ["b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d"],
    );
    const name = result.rows[0]?.name as string | undefined;
    let searchNote = "";
    try {
      if (!searchWebUrl) {
        throw new Error("No MusicBrainz web URL");
      }
      const solr = await fetch(`${searchWebUrl}/artist?query=test&limit=1&fmt=json`, {
        signal: AbortSignal.timeout(4000),
      });
      searchNote = solr.ok ? " · Solr search available" : " · Postgres search (no Solr)";
    } catch {
      searchNote = " · Postgres search (no Solr)";
    }
    return res.json({
      ok: Boolean(name),
      message: name ? `Connected — resolved "${name}"${searchNote}` : "Connected, but catalog data not loaded",
    });
  } catch (error: any) {
    return res.json({ ok: false, message: error?.message || "Connection failed" });
  } finally {
    await client.end().catch(() => { /* ignore */ });
  }
});

const getFilteringConfig = (_: any, res: any) => {
  try {
    const config = getConfigSection("filtering");
    res.json(config);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
};

const updateFilteringConfig = async (req: any, res: any) => {
  try {
    const updates = parseFilteringConfigUpdate(getObjectBody(req.body), getConfigSection("filtering"));
    const current = getConfigSection("filtering");
    const videosAdded = updates.include_videos === true && !current.include_videos;
    const commandId = await runConfigUserWrite(() => {
      updateConfig("filtering", updates);
      // Spatial and Video library enabled flags follow their Settings toggles.
      syncLibrariesFromSettings(db);
      if (updates.credited_scope) applyCreditedScope(db, updates.credited_scope);
      // A refresh asks for videos only when they are on. Dolby Atmos editions come with the albums, so those are known.
      // Not a manual refresh: that would look up the albums again too.
      return videosAdded
        ? queueMetadataRefreshPass({ trigger: CommandTrigger.Unspecified, monitoringCycle: "curation-cycle" })
        : queueCurationPass({ trigger: CommandTrigger.Manual });
    });
    res.json({ success: true, commandId });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
};

// Preferred UI term: Curation.
router.get("/curation", getFilteringConfig);
router.post("/curation", updateFilteringConfig);

router.get("/curation/credited-albums", (_, res) => {
  res.json(creditedAlbums(db));
});

router.get("/metadata", (_, res) => {
  try {
    const config = getConfigSection("metadata");
    res.json(config);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/metadata", async (req, res) => {
  try {
    const previousPreference = getConfigSection("metadata")?.artwork_preference;
    const previousSaveLyrics = getConfigSection("metadata").save_lyrics === true;
    const updates = parseMetadataConfigUpdate(getObjectBody(req.body), getConfigSection("metadata"));
    await runConfigUserWrite(() => updateConfig("metadata", updates));
    if ((getConfigSection("metadata").save_lyrics === true) !== previousSaveLyrics) {
      await runConfigUserWrite(() => queueReconcileLyrics({ trigger: CommandTrigger.Manual }));
    }
    await syncDownloadBackends();

    const artworkPreferenceChanged = Boolean(
      updates.artwork_preference
      && updates.artwork_preference !== previousPreference,
    );
    let artworkRefreshCommandId: number | null = null;
    if (artworkPreferenceChanged) {
      // A preference flip can revisit hundreds of catalog entities and perform
      // provider I/O. Run the normal durable refresh/match workflow so canonical
      // artwork is considered first and provider-preferred artwork can replace it
      // during matching, instead of doing untracked network work in this route.
      artworkRefreshCommandId = await runConfigUserWrite(() => queueMetadataRefreshPass({
        trigger: CommandTrigger.Manual,
      }));
    }

    // RefreshMetadata fans out monitored artists at -1 and each subsequent
    // workflow phase gets a higher priority. Keep an artwork reconciliation
    // below both monitored (-1) and credited (-10) workflows so cache
    // acquisition finishes before sidecars and embedded covers are updated.
    await runConfigUserWrite(() => queueConfigPrune({
      trigger: CommandTrigger.Manual,
      priority: artworkPreferenceChanged ? -100 : 0,
      refId: artworkPreferenceChanged
        ? `artwork-preference-backfill:${artworkRefreshCommandId}`
        : "config-prune",
      refreshArtworkPreference: artworkPreferenceChanged,
    }));

    res.json({
      success: true,
      ...(artworkRefreshCommandId != null ? { artworkRefreshCommandId } : {}),
    });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/naming", (_, res) => {
  try {
    const config = getConfigSection("naming");
    res.json(config);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/naming/validate", (req, res) => {
  try {
    const current = getConfigSection("naming");
    const updates = parseNamingConfigUpdate(getObjectBody(req.body), current);
    const next = { ...current, ...updates };
    res.json(validateNamingConfig(next));
  } catch (error: any) {
    if (isRequestValidationError(error)) {
      return res.status(400).json({ detail: error.message });
    }
    res.status(500).json({ detail: error.message });
  }
});

router.post("/naming/preview", (req, res) => {
  try {
    const current = getConfigSection("naming");
    const updates = parseNamingConfigUpdate(getObjectBody(req.body), current);
    const next = { ...current, ...updates };
    const validation = validateNamingConfig(next);
    const valid = Object.values(validation).every((result) => result.valid);
    res.json({
      valid,
      validation,
      preview: valid ? previewNamingConfig(next) : null,
    });
  } catch (error: any) {
    if (isRequestValidationError(error)) {
      return res.status(400).json({ detail: error.message });
    }
    res.status(500).json({ detail: error.message });
  }
});

router.post("/naming", async (req, res) => {
  try {
    const updates = parseNamingConfigUpdate(getObjectBody(req.body), getConfigSection("naming"));
    const next = { ...getConfigSection("naming"), ...updates };
    const validation = validateNamingConfig(next);
    const invalid = Object.values(validation).filter((result) => !result.valid);
    if (invalid.length > 0) {
      return res.status(400).json({
        detail: invalid.flatMap((result) => result.errors).join(" "),
        validation,
      });
    }
    await runConfigUserWrite(() => updateConfig("naming", updates));
    res.json({ success: true });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/path", (_, res) => {
  try {
    const response: PathSettingsContract = {
      ...getConfigSection("path"),
      env_overrides: Config.getLibraryPathEnvOverrides(),
    };
    res.json(response);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/path", async (req, res) => {
  try {
    const previousLayout = getConfigSection("path").video_folder_layout;
    const updates = parsePathConfigUpdate(
      getObjectBody(req.body),
      getConfigSection("path"),
      Object.keys(Config.getLibraryPathEnvOverrides()) as LibraryPathKey[],
    );
    const commandId = await runConfigUserWrite(() => {
      updateConfig("path", updates);
      syncLibrariesFromSettings(db);
      if (
        updates.video_folder_layout
        && updates.video_folder_layout !== previousLayout
      ) {
        return queueCurationPass({ trigger: CommandTrigger.Manual });
      }
      return null;
    });
    res.json(commandId ? { success: true, commandId } : { success: true });
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/media-servers", (_, res) => {
  try {
    const { plex_token, jellyfin_api_key, ...config } = getConfigSection("media_servers")!;
    const response: MediaServersConfigContract = {
      ...config,
      plex_token_configured: Boolean(plex_token),
      jellyfin_api_key_configured: Boolean(jellyfin_api_key),
    };
    res.json(response);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

/** Saves the known fields that arrive with the right type. */
function saveConfigSection(section: "media_servers" | "notifications") {
  return async (req: Request, res: Response) => {
    try {
      const body = getObjectBody(req.body);
      const updates = Object.fromEntries(Object.entries(getConfigSection(section)!)
        .filter(([key, current]) => typeof body[key] === typeof current)
        .map(([key]) => [key, body[key]]));
      await runConfigUserWrite(() => updateConfig(section, updates));
      res.json({ success: true });
    } catch (error: any) {
      res.status(configMutationHttpStatus(error)).json({ detail: error.message });
    }
  };
}

router.post("/media-servers", saveConfigSection("media_servers"));

router.post("/media-servers/:server/test", async (req, res) => {
  const server = MEDIA_SERVERS.find((name) => name === req.params.server);
  if (!server) return res.status(404).json({ detail: "Unknown media server" });
  res.json(await checkMediaServer(server));
});

router.get("/media-servers/:server/comparison", (req, res) => {
  const server = MEDIA_SERVERS.find((name) => name === req.params.server);
  if (!server) return res.status(404).json({ detail: "Unknown media server" });
  res.json(lastComparison(server));
});

router.post("/media-servers/:server/comparison", async (req, res) => {
  const server = MEDIA_SERVERS.find((name) => name === req.params.server);
  if (!server) return res.status(404).json({ detail: "Unknown media server" });
  try {
    const fix = getObjectBody(req.body).fix === true;
    await runConfigUserWrite(() => CommandQueueManager.push(
      CommandNames.ReconcileMediaServers, { server, fix }, server, CommandPriority.Interactive, CommandTrigger.Manual,
    ));
    res.status(202).json(lastComparison(server));
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/media-servers/:server/playlists-sync", (req, res) => {
  const server = MEDIA_SERVERS.find((name) => name === req.params.server);
  if (!server) return res.status(404).json({ detail: "Unknown media server" });
  res.json(lastPlaylistSync(server));
});

router.post("/media-servers/:server/playlists-sync", async (req, res) => {
  const server = MEDIA_SERVERS.find((name) => name === req.params.server);
  if (!server) return res.status(404).json({ detail: "Unknown media server" });
  try {
    await queueMediaServerPlaylistSync(server);
    res.status(202).json(lastPlaylistSync(server));
  } catch (error: any) {
    res.status(configMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/notifications", (_, res) => {
  const { token, ...config } = getConfigSection("notifications");
  const response: NotificationsConfigContract = { ...config, token_configured: Boolean(token) };
  res.json(response);
});

router.post("/notifications", saveConfigSection("notifications"));

router.post("/notifications/test", async (_, res) => {
  try {
    await sendPushMessage({ title: "Discogenius", message: "Messages from Discogenius arrive here." });
    res.json({ error: null });
  } catch (error: any) {
    res.json({ error: error.message });
  }
});

export default router;
