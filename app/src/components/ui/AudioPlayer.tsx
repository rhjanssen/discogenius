import React, { useRef, useState, useEffect, useCallback, useImperativeHandle, useMemo, type MutableRefObject } from "react";
import {
    Button,
    Text,
    makeStyles,
    mergeClasses,
    tokens,
} from "@fluentui/react-components";
import {
  Pause24Filled,
  Play24Regular,
  Play24Filled,
  Next24Filled,
  Next24Regular,
  Previous24Filled,
  Previous24Regular,
  bundleIcon
} from "@fluentui/react-icons";
// Audio playback only needs the standard HLS pipeline. The full hls.js build
// pulled subtitle, alternate-audio, EME, and interstitial controllers into a
// shared lazy route chunk, adding more than 500 kB of minified code to pages
// that never opened the player.
import Hls from "hls.js/dist/hls.light.mjs";
import { formatDurationSeconds } from "@/utils/format";

const Play24 = bundleIcon(Play24Filled, Play24Regular);
const Next24 = bundleIcon(Next24Filled, Next24Regular);
const Previous24 = bundleIcon(Previous24Filled, Previous24Regular);

interface AudioPlayerProps {
    src: string;
    /** Optional HLS playlist for the same source. Preferred when supported so
     *  segmented provider previews stream/seek without buffering the whole
     *  track; falls back to `src` on any fatal HLS error (including
     *  progressive-only sources, which report 409 on the playlist URL). */
    hlsSrc?: string;
    /** Known total duration in seconds (e.g. from DB metadata).
     *  Used as display fallback until the audio element reports its own duration. */
    knownDuration?: number;
    /** Loudness of equal parts, 0 to 1. The seek bar takes their shape. */
    waveform?: number[];
    onEnded?: () => void;
    onPlaybackError?: () => void;
    autoPlay?: boolean;
    /** Shows previous and next; a missing handler disables its button. */
    skip?: { onPrevious?: () => void; onNext?: () => void };
    /** Reports the position in seconds, also while the user drags. */
    onTimeChange?: (seconds: number) => void;
    /** Receives the function that moves playback to a position. */
    seekRef?: MutableRefObject<((seconds: number) => void) | null>;
}

const useStyles = makeStyles({
    container: {
        display: "flex",
        alignItems: "center",
        gap: tokens.spacingHorizontalS,
        width: "100%",
        minWidth: 0,
    },
    playButton: {
        flexShrink: 0,
        color: tokens.colorNeutralForeground1,
        ":hover": {
            color: tokens.colorNeutralForeground1,
        },
        ":active": {
            color: tokens.colorBrandForeground2,
        },
    },
    timeText: {
        fontSize: tokens.fontSizeBase200,
        color: tokens.colorNeutralForeground3,
        fontFamily: tokens.fontFamilyMonospace,
        minWidth: "36px",
        textAlign: "center",
        userSelect: "none",
        flexShrink: 0,
    },
    scrubberContainer: {
        flex: 1,
        display: "flex",
        alignItems: "center",
        height: "24px",
        cursor: "pointer",
        position: "relative",
        touchAction: "none",
        borderRadius: tokens.borderRadiusMedium,
        ":focus-visible": {
            outlineStyle: "solid",
            outlineWidth: tokens.strokeWidthThick,
            outlineColor: tokens.colorBrandStroke1,
            outlineOffset: tokens.strokeWidthThin,
        },
    },
    scrubberTrack: {
        width: "100%",
        height: "4px",
        backgroundColor: tokens.colorNeutralStroke2,
        borderRadius: tokens.borderRadiusCircular,
        position: "relative",
        overflow: "hidden",
    },
    scrubberWaveform: {
        height: "100%",
        borderRadius: 0,
        backgroundColor: tokens.colorNeutralStroke1,
        maskSize: "100% 100%",
        maskRepeat: "no-repeat",
    },
    scrubberFill: {
        height: "100%",
        backgroundColor: tokens.colorBrandBackground,
        borderRadius: tokens.borderRadiusCircular,
        transition: "width 0.1s linear",
    },
    scrubberHandle: {
        position: "absolute",
        top: "50%",
        width: "12px",
        height: "12px",
        borderRadius: tokens.borderRadiusCircular,
        backgroundColor: tokens.colorBrandBackground,
        transform: "translate(-50%, -50%)",
        boxShadow: tokens.shadow4,
        transition: "transform 0.1s ease",
        ":hover": {
            transform: "translate(-50%, -50%) scale(1.2)",
        },
    },
    audioElement: {
        display: "none",
    },
});

/** One bar per part, mirrored around the middle. */
function waveformMask(levels: number[]): string {
    const bars = levels.map((level, index) => {
        const height = Math.max(8, level * 100);
        return `M${index * 3} ${(100 - height) / 2}h2v${height}h-2z`;
    }).join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${levels.length * 3 - 1} 100" preserveAspectRatio="none"><path d="${bars}"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export const AudioPlayer: React.FC<AudioPlayerProps> = ({
    src,
    hlsSrc,
    knownDuration,
    waveform,
    onEnded,
    onPlaybackError,
    autoPlay = true,
    skip,
    onTimeChange,
    seekRef,
}) => {
    const styles = useStyles();
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const [currentTime, setCurrentTime] = useState(0);
    const [audioDuration, setAudioDuration] = useState(0);
    const [isDragging, setIsDragging] = useState(false);
    const [isPlaying, setIsPlaying] = useState(false);
    const [hlsFailed, setHlsFailed] = useState(false);
    // Where a converted stream was started, because its own clock begins at zero.
    const streamStartRef = useRef(0);
    const playbackErrorHandledRef = useRef(false);
    const isDraggingRef = useRef(false);
    const dragRef = useRef<AbortController | null>(null);
    const onEndedRef = useRef(onEnded);
    const onPlaybackErrorRef = useRef(onPlaybackError);

    useEffect(() => {
        setHlsFailed(false);
    }, [src, hlsSrc]);

    useEffect(() => {
        isDraggingRef.current = isDragging;
    }, [isDragging]);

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

    const mask = useMemo(() => (waveform?.length ? waveformMask(waveform) : undefined), [waveform]);
    const progress = duration > 0
        ? Math.max(0, Math.min(100, (currentTime / duration) * 100))
        : 0;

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
        setCurrentTime(0);
        setAudioDuration(0);
        setIsPlaying(false);
        let isFallingBackFromHls = false;

        const onTimeUpdate = () => {
            if (!isDraggingRef.current) setCurrentTime(streamStartRef.current + audio.currentTime);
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
            setCurrentTime(0);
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
            // A drag belongs to the track it began on.
            dragRef.current?.abort();
            setIsDragging(false);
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

    const handleTogglePlayback = useCallback(() => {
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

    const seekToTime = useCallback((requestedTime: number) => {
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
        setCurrentTime(nextTime);
    }, [duration, isConvertedStream, src]);

    useImperativeHandle(seekRef, () => seekToTime, [seekToTime]);
    useEffect(() => { onTimeChange?.(currentTime); }, [currentTime, onTimeChange]);

    const handleSeekKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        const seekStepSeconds = Math.min(5, Math.max(1, Math.round(duration / 100)));
        let nextTime: number | undefined;

        switch (event.key) {
            case "ArrowLeft":
            case "ArrowDown":
                nextTime = currentTime - seekStepSeconds;
                break;
            case "ArrowRight":
            case "ArrowUp":
                nextTime = currentTime + seekStepSeconds;
                break;
            case "Home":
                nextTime = 0;
                break;
            case "End":
                nextTime = duration;
                break;
            default:
                return;
        }

        event.preventDefault();
        seekToTime(nextTime);
    }, [currentTime, duration, seekToTime]);

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || duration <= 0) return;
        const { left, width } = event.currentTarget.getBoundingClientRect();
        const timeAt = (clientX: number) => Math.max(0, Math.min(1, (clientX - left) / width)) * duration;
        const drag = new AbortController();
        dragRef.current = drag;
        const finish = () => {
            drag.abort();
            setIsDragging(false);
        };

        isDraggingRef.current = true;
        setIsDragging(true);
        setCurrentTime(timeAt(event.clientX));
        window.addEventListener("pointermove", (move) => setCurrentTime(timeAt(move.clientX)), { signal: drag.signal });
        window.addEventListener("pointerup", (up) => { finish(); seekToTime(timeAt(up.clientX)); }, { signal: drag.signal });
        window.addEventListener("pointercancel", () => {
            finish();
            setCurrentTime(streamStartRef.current + (audioRef.current?.currentTime ?? 0));
        }, { signal: drag.signal });
    };

    return (
        <div className={styles.container} data-testid="audio-player">
            {/* eslint-disable-next-line jsx-a11y/media-has-caption -- The player bar shows the lyrics. */}
            <audio
                ref={audioRef}
                className={styles.audioElement}
                preload="metadata"
                playsInline
                aria-hidden="true"
                tabIndex={-1}
            />
            {skip ? (
                <Button
                    appearance="subtle"
                    aria-label="Previous track"
                    icon={<Previous24 />}
                    disabled={!skip.onPrevious}
                    onClick={skip.onPrevious}
                />
            ) : null}
            <Button
                appearance="subtle"
                aria-label={isPlaying ? "Pause playback" : "Resume playback"}
                data-testid={isPlaying ? "playback-pause" : "playback-resume"}
                className={styles.playButton}
                icon={isPlaying ? <Pause24Filled /> : <Play24 />}
                onClick={handleTogglePlayback}
            />
            {skip ? (
                <Button
                    appearance="subtle"
                    aria-label="Next track"
                    icon={<Next24 />}
                    disabled={!skip.onNext}
                    onClick={skip.onNext}
                />
            ) : null}
            <Text className={styles.timeText}>{formatDurationSeconds(currentTime)}</Text>
            <div
                className={styles.scrubberContainer}
                data-testid="audio-player-scrubber"
                role="slider"
                tabIndex={duration > 0 ? 0 : -1}
                aria-label="Seek audio"
                aria-orientation="horizontal"
                aria-disabled={duration <= 0}
                aria-valuemin={0}
                aria-valuemax={duration}
                aria-valuenow={Math.max(0, Math.min(duration, currentTime))}
                aria-valuetext={`${formatDurationSeconds(currentTime)} of ${formatDurationSeconds(duration)}`}
                onPointerDown={handlePointerDown}
                onKeyDown={handleSeekKeyDown}
            >
                <div
                    className={mergeClasses(styles.scrubberTrack, mask && styles.scrubberWaveform)}
                    style={mask ? { maskImage: mask } : undefined}
                >
                    <div className={styles.scrubberFill} style={{ width: `${progress}%` }} />
                </div>
                {mask ? null : (
                    <div
                        className={styles.scrubberHandle}
                        style={{ left: `${progress}%` }}
                        aria-hidden="true"
                    />
                )}
            </div>
            <Text className={styles.timeText}>{formatDurationSeconds(duration)}</Text>
        </div>
    );
};
