import { useCallback, useEffect, useRef, useState } from "react";
// Audio playback only needs the standard HLS pipeline. The full hls.js build
// pulled subtitle, alternate-audio, EME, and interstitial controllers into a
// shared lazy route chunk, adding more than 500 kB of minified code to pages
// that never opened the player.
import Hls from "hls.js/dist/hls.light.mjs";

export interface AudioPlaybackOptions {
    src: string;
    /** Optional HLS playlist for the same source. Preferred when supported so
     *  segmented provider previews stream/seek without buffering the whole
     *  track; falls back to `src` on any fatal HLS error (including
     *  progressive-only sources, which report 409 on the playlist URL). */
    hlsSrc?: string;
    /** Known total duration in seconds (e.g. from DB metadata).
     *  Used as display fallback until the audio element reports its own duration. */
    knownDuration?: number;
    onEnded?: () => void;
    onPlaybackError?: () => void;
    autoPlay?: boolean;
}

const VOLUME_KEY = "discogenius-volume";
const MUTED_KEY = "discogenius-muted";
const DEFAULT_VOLUME = 1;

interface VolumeState {
    /** Last non-zero volume in (0, 1], restored on unmute. */
    lastVolume: number;
    muted: boolean;
}

function initialVolumeState(): VolumeState {
    const raw = localStorage.getItem(VOLUME_KEY);
    const parsed = raw === null ? DEFAULT_VOLUME : Number(raw);
    const stored = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : DEFAULT_VOLUME;
    const muted = stored === 0 || localStorage.getItem(MUTED_KEY) === "1";
    return {
        lastVolume: stored > 0 ? stored : DEFAULT_VOLUME,
        muted,
    };
}

/** Plays one source. The caller renders `<audio ref={audioRef}>` and the controls. */
export function useAudioPlayback({ src, hlsSrc, knownDuration, onEnded, onPlaybackError, autoPlay = true }: AudioPlaybackOptions) {
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const [position, setPosition] = useState(0);
    /** Where the user holds the seek bar; playback goes on until they let go. */
    const [scrubbedTo, setScrubbedTo] = useState<number | null>(null);
    const [audioDuration, setAudioDuration] = useState(0);
    const [isPlaying, setIsPlaying] = useState(false);
    const [volumeState, setVolumeState] = useState<VolumeState>(initialVolumeState);
    const volume = volumeState.muted ? 0 : volumeState.lastVolume;
    const muted = volumeState.muted;
    const [hlsFailed, setHlsFailed] = useState(false);
    // Where a converted stream was started, because its own clock begins at zero.
    const streamStartRef = useRef(0);
    const playbackErrorHandledRef = useRef(false);
    const onEndedRef = useRef(onEnded);
    const onPlaybackErrorRef = useRef(onPlaybackError);

    useEffect(() => {
        setHlsFailed(false);
    }, [src, hlsSrc]);

    useEffect(() => {
        onEndedRef.current = onEnded;
    }, [onEnded]);

    useEffect(() => {
        onPlaybackErrorRef.current = onPlaybackError;
    }, [onPlaybackError]);

    const duration = (() => {
        const hasKnownDuration = Boolean(knownDuration && Number.isFinite(knownDuration) && knownDuration > 0);
        const hasReportedDuration = Boolean(audioDuration && Number.isFinite(audioDuration) && audioDuration > 0);

        if (!hasKnownDuration) {
            return hasReportedDuration ? audioDuration : 0;
        }

        if (!hasReportedDuration) {
            return knownDuration ?? 0;
        }

        const drift = Math.abs(audioDuration - (knownDuration ?? 0));
        const acceptableDrift = Math.max(2, (knownDuration ?? 0) * 0.05);

        return drift <= acceptableDrift ? audioDuration : (knownDuration ?? 0);
    })();

    const isLocalLibraryStream = /\/mediaFile\/stream\//i.test(src);
    const isConvertedStream = /[?&]compatible=1/.test(src);
    const useHlsSource = Boolean(hlsSrc) && !hlsFailed && Hls.isSupported() && !isLocalLibraryStream;

    useEffect(() => {
        const audio = audioRef.current;
        if (!audio) {
            return;
        }

        playbackErrorHandledRef.current = false;
        streamStartRef.current = 0;
        setPosition(0);
        setScrubbedTo(null);
        setAudioDuration(0);
        setIsPlaying(false);
        let isFallingBackFromHls = false;

        const onTimeUpdate = () => {
            setPosition(streamStartRef.current + audio.currentTime);
        };
        const onDurationChange = () => setAudioDuration(streamStartRef.current + audio.duration);
        const onPlay = () => setIsPlaying(true);
        const onPause = () => setIsPlaying(false);
        const onError = () => {
            // Destroying a failed MediaSource can emit an <audio> error. That
            // belongs to the internal HLS -> progressive fallback, not to the
            // track-level source fallback handled by the parent.
            if (isFallingBackFromHls) {
                return;
            }

            if (playbackErrorHandledRef.current) {
                return;
            }

            playbackErrorHandledRef.current = true;
            setIsPlaying(false);
            onPlaybackErrorRef.current?.();
        };
        const onEndedHandler = () => {
            setPosition(0);
            setIsPlaying(false);
            onEndedRef.current?.();
        };

        audio.addEventListener("timeupdate", onTimeUpdate);
        audio.addEventListener("loadedmetadata", onDurationChange);
        audio.addEventListener("ended", onEndedHandler);
        audio.addEventListener("durationchange", onDurationChange);
        audio.addEventListener("play", onPlay);
        audio.addEventListener("pause", onPause);
        audio.addEventListener("error", onError);

        let hls: Hls | null = null;
        if (useHlsSource && hlsSrc) {
            hls = new Hls({
                enableWorker: true,
                // Provider segments can be cold on the first play while a
                // catalog refresh is contending for resources. Hls.js's
                // shorter defaults turned that temporary delay into a fatal
                // error, even though the same preview worked moments later on
                // the album page after its segments had warmed the cache.
                manifestLoadingTimeOut: 60_000,
                levelLoadingTimeOut: 60_000,
                fragLoadingTimeOut: 60_000,
                manifestLoadingMaxRetry: 2,
                levelLoadingMaxRetry: 2,
                fragLoadingMaxRetry: 2,
            });
            hls.on(Hls.Events.ERROR, (_event, data) => {
                if (!data.fatal) {
                    return;
                }
                // Progressive-only sources answer the playlist with 409; any
                // other fatal error also drops us back to the proxied stream.
                isFallingBackFromHls = true;
                hls?.destroy();
                setHlsFailed(true);
            });
            hls.loadSource(hlsSrc);
            hls.attachMedia(audio);
        } else {
            audio.src = src;
            audio.load();
        }

        if (autoPlay) {
            void audio.play().catch(() => {
                setIsPlaying(false);
            });
        }

        return () => {
            audio.pause();
            hls?.destroy();
            audio.removeAttribute("src");
            audio.removeEventListener("timeupdate", onTimeUpdate);
            audio.removeEventListener("loadedmetadata", onDurationChange);
            audio.removeEventListener("ended", onEndedHandler);
            audio.removeEventListener("durationchange", onDurationChange);
            audio.removeEventListener("play", onPlay);
            audio.removeEventListener("pause", onPause);
            audio.removeEventListener("error", onError);
        };
    }, [autoPlay, src, hlsSrc, useHlsSource]);

    const toggle = useCallback(() => {
        const audio = audioRef.current;
        if (!audio) {
            return;
        }

        if (audio.paused) {
            void audio.play().catch(() => {
                setIsPlaying(false);
                onPlaybackErrorRef.current?.();
            });
            return;
        }

        audio.pause();
    }, []);

    const seek = useCallback((requestedTime: number) => {
        const audio = audioRef.current;
        if (!audio || duration <= 0) {
            return;
        }

        // A conversion started at the very end has nothing to send, which the browser reports as an error.
        const latest = isConvertedStream ? duration - 1 : duration;
        const nextTime = Math.max(0, Math.min(latest, requestedTime));
        if (isConvertedStream) {
            const wasPlaying = !audio.paused;
            streamStartRef.current = nextTime;
            audio.src = `${src}&start=${nextTime.toFixed(2)}`;
            if (wasPlaying) void audio.play().catch(() => setIsPlaying(false));
        } else {
            audio.currentTime = nextTime;
        }
        setPosition(nextTime);
        setScrubbedTo(null);
    }, [duration, isConvertedStream, src]);

    useEffect(() => {
        const audio = audioRef.current;
        if (!audio) return;
        audio.volume = volume;
        audio.muted = muted;
    }, [muted, volume]);

    const setVolume = useCallback((requested: number) => {
        const next = Math.max(0, Math.min(1, requested));
        if (next <= 0) {
            localStorage.setItem(MUTED_KEY, "1");
            setVolumeState((prev) => (prev.muted ? prev : { ...prev, muted: true }));
            return;
        }
        localStorage.setItem(VOLUME_KEY, String(next));
        localStorage.removeItem(MUTED_KEY);
        setVolumeState({ lastVolume: next, muted: false });
    }, []);

    const toggleMute = useCallback(() => {
        setVolumeState((prev) => {
            const nextMuted = !prev.muted;
            if (nextMuted) {
                localStorage.setItem(MUTED_KEY, "1");
            } else {
                localStorage.removeItem(MUTED_KEY);
                localStorage.setItem(VOLUME_KEY, String(prev.lastVolume));
            }
            return { ...prev, muted: nextMuted };
        });
    }, []);

    return { audioRef, currentTime: scrubbedTo ?? position, duration, isPlaying, toggle, seek, scrub: setScrubbedTo, volume, muted, setVolume, toggleMute };
}

export type AudioPlayback = ReturnType<typeof useAudioPlayback>;
