import { useCallback, useRef, useState } from "react";
import { api } from "@/services/api";
import { useToast } from "@/hooks/useToast";
import type { LocalFileQualityProps } from "@/utils/localQualityTooltip";
import { isSpatialAudioQuality } from "@/utils/spatialAudio";
import { isLocalAudioLibraryFile, needsTranscode, rankLocalAudioFiles, selectTrackPlaybackSource } from "./trackPlaybackSource";

interface PlayableTrackFile extends LocalFileQualityProps {
  id: number;
  file_type: string;
  extension?: string | null;
}

export interface PlayableTrack {
  id: string;
  title?: string;
  artist_name?: string | null;
  preview_provider?: string | null;
  preview_provider_track_id?: string | null;
  album_id?: string | null;
  musicbrainz_track_id?: string | null;
  musicbrainz_recording_id?: string | null;
  quality?: string | null;
  files?: PlayableTrackFile[] | null;
  downloaded?: boolean;
  is_downloaded?: boolean;
}

const SPATIAL_PREVIEW_MIME_TYPES = [
  'audio/mp4; codecs="ec-3"',
  'audio/mp4; codecs="ac-4"',
  "audio/eac3",
];

function normalizePlaybackQuality(value: string | undefined | null) {
  return String(value ?? "").trim().toUpperCase();
}

function canPlayType(mimeType: string): string {
  return document.createElement("audio").canPlayType(mimeType);
}

export function useTrackPlayback<T extends PlayableTrack>() {
  const { toast } = useToast();
  const [playingTrack, setPlayingTrack] = useState<T | null>(null);
  const [signedStreamUrls, setSignedStreamUrls] = useState<Map<string, { url: string; hlsUrl?: string }>>(new Map());
  const [trackFilesById, setTrackFilesById] = useState<Record<string, PlayableTrackFile[]>>({});
  const [failedFileIds, setFailedFileIds] = useState<ReadonlySet<number>>(new Set());
  const signingRef = useRef<Map<string, { quality: string | null; done: Promise<void> }>>(new Map());
  const loadingTrackFileIdsRef = useRef<Set<string>>(new Set());
  const previewQualityOverridesRef = useRef<Map<string, string | null>>(new Map());
  const fallbackRetryTrackIdsRef = useRef<Set<string>>(new Set());
  const preferSignedStreamTrackIdsRef = useRef<Set<string>>(new Set());
  // Counts starts and stops, so work still waiting for an older one can tell it is stale.
  const sessionRef = useRef(0);
  const startingSessionRef = useRef<number | null>(null);
  const recoveringSessionRef = useRef<number | null>(null);

  const isDownloadedTrack = useCallback((track: PlayableTrack) => {
    return Boolean(track.is_downloaded ?? track.downloaded);
  }, []);

  const getTrackFiles = useCallback((track: PlayableTrack) => {
    if (Array.isArray(track.files) && track.files.length > 0) {
      return track.files;
    }

    return trackFilesById[track.id] ?? [];
  }, [trackFilesById]);

  const rankAudioFiles = useCallback((files: readonly PlayableTrackFile[]) => (
    rankLocalAudioFiles(files, { canPlayType, failedFileIds })
  ), [failedFileIds]);

  const getTrackAudioFile = useCallback((track: PlayableTrack) => (
    rankAudioFiles(getTrackFiles(track))[0] ?? null
  ), [getTrackFiles, rankAudioFiles]);

  const loadTrackFilesIfNeeded = useCallback(async (track: PlayableTrack) => {
    const existingFiles = getTrackFiles(track);
    if (existingFiles.length > 0 || !isDownloadedTrack(track)) {
      return existingFiles;
    }

    if (loadingTrackFileIdsRef.current.has(track.id)) {
      return [];
    }

    loadingTrackFileIdsRef.current.add(track.id);
    try {
      const response = await api.getTrackFiles(track.id) as { items?: PlayableTrackFile[] };
      const files = Array.isArray(response?.items) ? response.items : [];
      setTrackFilesById((previous) => ({ ...previous, [track.id]: files }));
      return files;
    } finally {
      loadingTrackFileIdsRef.current.delete(track.id);
    }
  }, [getTrackFiles, isDownloadedTrack]);

  const shouldUseSignedPreview = useCallback((track: PlayableTrack, audioFileOverride?: PlayableTrackFile | null) => {
    const audioFile = audioFileOverride ?? getTrackAudioFile(track);
    return selectTrackPlaybackSource({
      hasLocalAudioFile: Boolean(audioFile),
      forceProviderPreview: preferSignedStreamTrackIdsRef.current.has(track.id),
    }) === "provider";
  }, [getTrackAudioFile]);

  const getPreviewPreferredQuality = useCallback((track: PlayableTrack) => {
    if (previewQualityOverridesRef.current.has(track.id)) {
      return previewQualityOverridesRef.current.get(track.id) ?? null;
    }

    const normalizedQuality = normalizePlaybackQuality(track.quality);
    if (!isSpatialAudioQuality(normalizedQuality)) {
      return track.quality ?? null;
    }

    return SPATIAL_PREVIEW_MIME_TYPES.some(canPlayType) ? track.quality ?? null : null;
  }, []);

  const looksLikeMusicBrainzMbid = useCallback((value: string | null | undefined) => (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || "").trim())
  ), []);

  const getPreviewTrackId = useCallback((track: PlayableTrack) => {
    const providerTrackId = String(track.preview_provider_track_id || "").trim();
    if (providerTrackId.length > 0) {
      return providerTrackId;
    }

    if (!looksLikeMusicBrainzMbid(track.album_id)) {
      return null;
    }

    const canonicalTrackId = String(track.musicbrainz_track_id || "").trim();
    if (looksLikeMusicBrainzMbid(canonicalTrackId)) {
      return canonicalTrackId;
    }

    const trackId = String(track.id || "").trim();
    return looksLikeMusicBrainzMbid(trackId) ? trackId : null;
  }, [looksLikeMusicBrainzMbid]);

  const getPreviewProviderId = useCallback((track: PlayableTrack) => {
    return track.preview_provider || undefined;
  }, []);

  /** The library file that plays, or null for a provider preview. */
  const getPlaybackFile = useCallback((track: PlayableTrack) => (
    shouldUseSignedPreview(track) ? null : getTrackAudioFile(track)
  ), [getTrackAudioFile, shouldUseSignedPreview]);

  const getPlaybackSrc = useCallback((track: PlayableTrack) => {
    const audioFile = getPlaybackFile(track);
    return audioFile
      ? api.getStreamUrl(audioFile.id, { compatible: needsTranscode(audioFile, canPlayType) })
      : signedStreamUrls.get(track.id)?.url || "";
  }, [getPlaybackFile, signedStreamUrls]);

  /** HLS playlist URL for provider previews (undefined for local file playback). */
  const getPlaybackHlsSrc = useCallback((track: PlayableTrack) => (
    getPlaybackFile(track) ? undefined : signedStreamUrls.get(track.id)?.hlsUrl
  ), [getPlaybackFile, signedStreamUrls]);

  const ensureSignedStreamUrl = useCallback((track: PlayableTrack, quality: string | null) => {
    const pending = signingRef.current.get(track.id);
    if (pending?.quality === quality) {
      return pending.done;
    }

    const request = { quality, done: Promise.resolve() };
    const sign = async () => {
      const providerTrackId = getPreviewTrackId(track);
      if (!providerTrackId) {
        throw new Error("This track was not found on a connected service yet.");
      }

      const signed = await api.signTrackPreviewStream(providerTrackId, {
        provider: getPreviewProviderId(track),
        quality: quality ?? undefined,
        releaseGroupMbid: looksLikeMusicBrainzMbid(track.album_id) ? track.album_id : undefined,
        canonicalTrackMbid: track.musicbrainz_track_id ?? (looksLikeMusicBrainzMbid(track.id) ? track.id : undefined),
        canonicalRecordingMbid: track.musicbrainz_recording_id ?? undefined,
        title: track.title,
        artistName: track.artist_name,
      });
      // A later request for another quality replaces this one.
      if (signingRef.current.get(track.id) === request) {
        setSignedStreamUrls((previous) => new Map(previous).set(track.id, signed));
      }
    };
    signingRef.current.set(track.id, request);
    request.done = sign().finally(() => {
      if (signingRef.current.get(track.id) === request) signingRef.current.delete(track.id);
    });
    return request.done;
  }, [getPreviewProviderId, getPreviewTrackId, looksLikeMusicBrainzMbid]);

  const stopPlayback = useCallback(() => {
    sessionRef.current += 1;
    setPlayingTrack(null);
  }, []);

  const toggleTrackPlayback = useCallback(async (track: T) => {
    fallbackRetryTrackIdsRef.current.delete(track.id);

    if (playingTrack?.id === track.id) {
      stopPlayback();
      return;
    }
    const session = ++sessionRef.current;
    setFailedFileIds(new Set());
    preferSignedStreamTrackIdsRef.current.delete(track.id);

    startingSessionRef.current = session;
    try {
      let audioFile = getTrackAudioFile(track);
      if (!audioFile && isDownloadedTrack(track)) {
        const loadedFiles = await loadTrackFilesIfNeeded(track);
        audioFile = rankAudioFiles(loadedFiles)[0] ?? null;
        if (session !== sessionRef.current) return;
      }

      const needsSignedPreview = shouldUseSignedPreview(track, audioFile);
      const hasSignedUrl = signedStreamUrls.has(track.id);

      if (needsSignedPreview && !hasSignedUrl) {
        try {
          await ensureSignedStreamUrl(track, getPreviewPreferredQuality(track));
        } catch (error) {
          if (session !== sessionRef.current) return;
          console.error("Failed to get provider stream URL:", error);
          if (audioFile) {
            preferSignedStreamTrackIdsRef.current.delete(track.id);
            setPlayingTrack(track);
            toast({
              title: "Playback compatibility fallback",
              description: "Switched to the local library stream",
            });
            return;
          }

          toast({
            title: "Playback failed",
            description: "Could not get a preview from the service",
            variant: "destructive",
          });
          return;
        }
        if (session !== sessionRef.current) return;
      }

      setPlayingTrack(track);
    } catch (error) {
      if (session !== sessionRef.current) return;
      console.error("Failed to load the files of a track:", error);
      toast({
        title: "Playback failed",
        description: "The files of this track could not be loaded",
        variant: "destructive",
      });
    } finally {
      if (startingSessionRef.current === session) startingSessionRef.current = null;
    }
  }, [
    ensureSignedStreamUrl,
    getPreviewPreferredQuality,
    getTrackAudioFile,
    isDownloadedTrack,
    loadTrackFilesIfNeeded,
    rankAudioFiles,
    playingTrack,
    shouldUseSignedPreview,
    signedStreamUrls,
    stopPlayback,
    toast,
  ]);

  /** What to do when the playing track ends: a track that is still being started goes first. */
  const continuePlayback = useCallback((next: T | undefined) => {
    if (startingSessionRef.current !== null) setPlayingTrack(null);
    else if (next) void toggleTrackPlayback(next);
    else stopPlayback();
  }, [stopPlayback, toggleTrackPlayback]);

  const handleTrackPlaybackError = useCallback(async (track: T) => {
    const session = sessionRef.current;
    // Resume on the failed file while its preview is being prepared.
    if (recoveringSessionRef.current === session) return;
    if (fallbackRetryTrackIdsRef.current.has(track.id)) {
      fallbackRetryTrackIdsRef.current.delete(track.id);
      setPlayingTrack(null);
      toast({
        title: "Playback failed",
        description: "This track could not be played in the browser",
        variant: "destructive",
      });
      return;
    }

    let audioFile = getTrackAudioFile(track);
    if (!audioFile && isDownloadedTrack(track)) {
      const loadedFiles = await loadTrackFilesIfNeeded(track);
      audioFile = rankAudioFiles(loadedFiles)[0] ?? null;
      if (session !== sessionRef.current) return;
    }

    const usingSignedPreview = shouldUseSignedPreview(track, audioFile);
    const failed = new Set(failedFileIds);
    if (!usingSignedPreview && audioFile) {
      failed.add(audioFile.id);
      if (getTrackFiles(track).some((file) => isLocalAudioLibraryFile(file) && !failed.has(file.id))) {
        setFailedFileIds(failed);
        return;
      }
    }

    const canFallbackToSignedPreview = !usingSignedPreview;
    const canFallbackToLocalFile = usingSignedPreview && Boolean(audioFile);

    if (!canFallbackToSignedPreview && !canFallbackToLocalFile) {
      setPlayingTrack(null);
      toast({
        title: "Playback failed",
        description: "This track could not be played in the browser",
        variant: "destructive",
      });
      return;
    }

    fallbackRetryTrackIdsRef.current.add(track.id);

    try {
      if (canFallbackToLocalFile) {
        preferSignedStreamTrackIdsRef.current.delete(track.id);
      } else {
        recoveringSessionRef.current = session;
        previewQualityOverridesRef.current.set(track.id, null);
        // Switch once the URL is there. An empty source would count as a second failure.
        await ensureSignedStreamUrl(track, null);
        if (session !== sessionRef.current) return;
        preferSignedStreamTrackIdsRef.current.add(track.id);
        setFailedFileIds(failed);
      }

      setPlayingTrack(track);
      toast({
        title: "Playback compatibility fallback",
        description: canFallbackToLocalFile
          ? "Switched to the local library stream"
          : "Switched to a browser-compatible preview stream",
      });
    } catch (error) {
      if (session !== sessionRef.current) return;
      console.error("Failed to recover playback after playback error:", error);
      fallbackRetryTrackIdsRef.current.delete(track.id);
      setPlayingTrack(null);
      toast({
        title: "Playback failed",
        description: "Could not switch to a compatible stream",
        variant: "destructive",
      });
    } finally {
      if (recoveringSessionRef.current === session) recoveringSessionRef.current = null;
    }
  }, [
    ensureSignedStreamUrl,
    failedFileIds,
    getTrackAudioFile,
    getTrackFiles,
    isDownloadedTrack,
    loadTrackFilesIfNeeded,
    rankAudioFiles,
    shouldUseSignedPreview,
    toast,
  ]);

  return {
    continuePlayback,
    getPlaybackFile,
    getPlaybackSrc,
    getPlaybackHlsSrc,
    handleTrackPlaybackError,
    playingTrack,
    stopPlayback,
    toggleTrackPlayback,
  };
}
