import { useEffect, useState, type ReactNode } from "react";
import { makeStyles, mergeClasses } from "@fluentui/react-components";
import { mediaCoverProxySrc } from "@/utils/artwork";

const useStyles = makeStyles({
  collage: {
    display: "grid",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    gridTemplateRows: "repeat(2, minmax(0, 1fr))",
    width: "100%",
    height: "100%",
    overflow: "hidden",
  },
  tile: {
    width: "100%",
    height: "100%",
    objectFit: "cover",
    display: "block",
  },
});

function isMediaCoverUrl(url: string): boolean {
  if (url.startsWith("/media-cover/")) return true;
  try {
    return new URL(url).pathname.startsWith("/media-cover/");
  } catch {
    return false;
  }
}

export interface PlaylistCoverCollageProps {
  covers: readonly string[];
  fallback: ReactNode;
  className?: string;
}

/** 2x2 cover collage for playlists that have no artwork of their own. */
export function PlaylistCoverCollage({ covers, fallback, className }: PlaylistCoverCollageProps) {
  const styles = useStyles();
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const key = covers.join("\n");

  useEffect(() => {
    setFailed(new Set());
  }, [key]);

  const tiles = covers
    .slice(0, 4)
    .map((cover) => mediaCoverProxySrc({ cover }, 500) ?? cover)
    .filter((url) => !failed.has(url));

  if (tiles.length < 4) return <>{fallback}</>;

  return (
    <div className={mergeClasses(styles.collage, className)} aria-hidden="true">
      {tiles.map((src) => (
        <img
          key={src}
          src={src}
          alt=""
          className={styles.tile}
          loading="lazy"
          decoding="async"
          crossOrigin={isMediaCoverUrl(src) ? "anonymous" : undefined}
          onError={() => setFailed((current) => new Set(current).add(src))}
        />
      ))}
    </div>
  );
}
