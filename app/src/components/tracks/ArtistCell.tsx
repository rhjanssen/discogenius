import type { ReactNode } from "react";
import { Avatar, makeStyles, tokens } from "@fluentui/react-components";

const useStyles = makeStyles({
  root: { display: "flex", alignItems: "center", gap: tokens.spacingHorizontalS, minWidth: 0 },
  // Some pictures are cut out and have no background of their own.
  avatar: { flexShrink: 0, borderRadius: tokens.borderRadiusCircular, backgroundColor: tokens.colorNeutralBackground6 },
});

/** The artist column of a track list: the artist's picture beside the name, which is the content. */
export function ArtistCell({ artistMbid, name, children }: { artistMbid: string | null | undefined; name?: string | null; children: ReactNode }) {
  const styles = useStyles();
  return (
    <span className={styles.root}>
      <Avatar
        className={styles.avatar}
        size={28}
        name={name ?? undefined}
        aria-hidden
        image={artistMbid ? { src: `/media-cover/${artistMbid}/poster-250.jpg`, loading: "lazy" } : undefined}
      />
      {children}
    </span>
  );
}
