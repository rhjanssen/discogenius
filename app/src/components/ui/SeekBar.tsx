import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import type { AudioPlayback } from "@/hooks/useAudioPlayback";
import { ThemeProviderContext, type SeekBarShape } from "@/providers/themeContext";
import { forcedColorsMedia } from "@/theme/materials";
import { formatDurationSeconds } from "@/utils/format";

/** Foreground tint opacity for the unfilled waveform so dark and light modes both stay >= 3:1 on any wash/chrome. */
export const WAVEFORM_FOREGROUND_ALPHA = {
  dark: 0.5,
  light: 0.6,
} as const;

const useStyles = makeStyles({
  root: {
    flex: 1,
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    height: "28px",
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
  large: { height: "36px" },
  track: {
    width: "100%",
    height: "4px",
    backgroundColor: tokens.colorNeutralStroke2,
    borderRadius: tokens.borderRadiusCircular,
    overflow: "hidden",
  },
  waveform: {
    height: "100%",
    borderRadius: 0,
    backgroundColor: `color-mix(in srgb, ${tokens.colorNeutralForeground1} ${WAVEFORM_FOREGROUND_ALPHA.dark * 100}%, transparent)`,
    maskSize: "100% 100%",
    maskRepeat: "no-repeat",
    [forcedColorsMedia]: { forcedColorAdjust: "none", backgroundColor: "GrayText" },
  },
  waveformLight: {
    backgroundColor: `color-mix(in srgb, ${tokens.colorNeutralForeground1} ${WAVEFORM_FOREGROUND_ALPHA.light * 100}%, transparent)`,
  },
  fill: {
    height: "100%",
    backgroundColor: tokens.colorBrandBackground,
    transition: "width 0.1s linear",
    [forcedColorsMedia]: { backgroundColor: "Highlight" },
  },
  handle: {
    position: "absolute",
    top: "50%",
    width: "12px",
    height: "12px",
    borderRadius: tokens.borderRadiusCircular,
    backgroundColor: tokens.colorBrandBackground,
    transform: "translate(-50%, -50%)",
    boxShadow: tokens.shadow4,
  },
});

/** Bars and the points of a curve are this far apart, whatever the width of the seek bar. */
const PART_WIDTH = 5;
/** The line the shape stands on, and how much of its height is reflected below it. */
const BASELINE = 64;
const REFLECTION = 0.65;
const REFLECTION_OPACITY = 0.5;
/** Twice as loud to the ear takes about three times the amplitude (Stevens' power law). */
const LOUDNESS_EXPONENT = 0.6;

function inParts(levels: readonly number[], count: number): number[] {
  return Array.from({ length: count }, (_, index) => {
    const from = Math.floor((index * levels.length) / count);
    const part = levels.slice(from, Math.max(from + 1, Math.floor(((index + 1) * levels.length) / count)));
    return part.reduce((sum, level) => sum + level, 0) / part.length;
  });
}

function barsPath(heights: readonly number[]): string {
  return heights.map((height, index) => `M${index * PART_WIDTH} ${BASELINE}v${-height}h${PART_WIDTH - 1}v${height}z`).join("");
}

function curvePath(heights: readonly number[]): string {
  const y = (index: number) => BASELINE - heights[index];
  const x = (index: number) => (index + 0.5) * PART_WIDTH;
  const last = heights.length - 1;
  const curves = heights.slice(1).map((_, index) =>
    `Q${x(index)} ${y(index)} ${(x(index) + x(index + 1)) / 2} ${(y(index) + y(index + 1)) / 2}`).join("");
  return `M0 ${BASELINE}V${y(0)}${curves}Q${x(last)} ${y(last)} ${heights.length * PART_WIDTH} ${y(last)}V${BASELINE}z`;
}

function waveformMask(levels: readonly number[], width: number, shape: SeekBarShape): string {
  const heights = inParts(levels, Math.max(1, Math.min(levels.length, Math.round(width / PART_WIDTH))))
    .map((level) => Math.max(2, level ** LOUDNESS_EXPONENT * BASELINE));
  const path = shape === "bars" ? barsPath : curvePath;
  const reflected = `transform="matrix(1 0 0 ${-REFLECTION} 0 ${BASELINE * (1 + REFLECTION) + 1})" opacity="${REFLECTION_OPACITY}"`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${heights.length * PART_WIDTH} ${BASELINE * (1 + REFLECTION) + 1}" preserveAspectRatio="none">`
    + `<path d="${path(heights)}"/><path d="${path(heights)}" ${reflected}/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export interface SeekBarProps {
  playback: Pick<AudioPlayback, "currentTime" | "duration" | "seek" | "scrub">;
  /** What is playing: a drag belongs to the track it began on. */
  source: string;
  /** Loudness of equal parts, 0 to 1, drawn as bars or as a curve. A plain line without it. */
  waveform?: { levels: readonly number[]; shape: SeekBarShape };
  size?: "medium" | "large";
}

export function SeekBar({ playback: { currentTime, duration, seek, scrub }, source, waveform, size = "medium" }: SeekBarProps) {
  const styles = useStyles();
  const isDarkMode = useContext(ThemeProviderContext)?.isDarkMode ?? false;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<AbortController | null>(null);
  const [width, setWidth] = useState(300);
  const progress = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
  const levels = waveform?.levels;
  const shape = waveform?.shape;
  const mask = useMemo(() => (levels?.length && shape ? waveformMask(levels, width, shape) : undefined), [levels, shape, width]);

  useEffect(() => () => dragRef.current?.abort(), [source]);

  useEffect(() => {
    if (!rootRef.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(rootRef.current);
    return () => observer.disconnect();
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = Math.min(5, Math.max(1, Math.round(duration / 100)));
    const target: Record<string, number> = {
      ArrowLeft: currentTime - step,
      ArrowDown: currentTime - step,
      ArrowRight: currentTime + step,
      ArrowUp: currentTime + step,
      Home: 0,
      End: duration,
    };
    if (!(event.key in target)) return;
    event.preventDefault();
    seek(target[event.key]);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || duration <= 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    const timeAt = (clientX: number) => Math.max(0, Math.min(1, (clientX - box.left) / box.width)) * duration;
    const drag = new AbortController();
    dragRef.current = drag;
    scrub(timeAt(event.clientX));
    window.addEventListener("pointermove", (move) => scrub(timeAt(move.clientX)), { signal: drag.signal });
    window.addEventListener("pointerup", (up) => { drag.abort(); seek(timeAt(up.clientX)); }, { signal: drag.signal });
    window.addEventListener("pointercancel", () => { drag.abort(); scrub(null); }, { signal: drag.signal });
  };

  return (
    <div
      ref={rootRef}
      className={mergeClasses(styles.root, size === "large" && styles.large)}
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
      onKeyDown={handleKeyDown}
    >
      <div className={mergeClasses(styles.track, mask && styles.waveform, mask && !isDarkMode && styles.waveformLight)} style={mask ? { maskImage: mask } : undefined}>
        <div className={styles.fill} style={{ width: `${progress}%` }} />
      </div>
      {mask ? null : <div className={styles.handle} style={{ left: `${progress}%` }} aria-hidden="true" />}
    </div>
  );
}
