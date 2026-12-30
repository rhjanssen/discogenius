import type { MouseEvent } from "react";
import { createFocusOutlineStyle, makeStyles, tokens } from "@fluentui/react-components";
import { useNavigate } from "react-router-dom";
import { api } from "@/services/api";
import type { TrackListItem } from "@/types/track-list";

const useStyles = makeStyles({
  artist: {
    padding: 0,
    border: 0,
    backgroundColor: "transparent",
    color: "inherit",
    font: "inherit",
    cursor: "pointer",
    borderRadius: tokens.borderRadiusSmall,
    ...createFocusOutlineStyle(),
    ":hover": { opacity: 0.8 },
  },
  join: { whiteSpace: "pre-wrap" },
});

/** Everybody credited for a track, each a link to their page. */
export function ArtistCredits({ track }: { track: Pick<TrackListItem, "artist_credits" | "artist_id" | "artist_name"> }) {
  const styles = useStyles();
  const navigate = useNavigate();
  const credits = track.artist_credits?.length
    ? track.artist_credits
    : track.artist_name ? [{ id: track.artist_id, name: track.artist_name, join_phrase: "" }] : [];

  const open = async (event: MouseEvent, id: string | null | undefined, name: string) => {
    event.stopPropagation();
    const found = id ?? (await api.search(name, ["artists"], 1).catch(() => null))?.results?.artists?.[0]?.id;
    navigate(found ? `/artist/${found}` : `/search?q=${encodeURIComponent(name)}`);
  };

  return credits.map(({ id, name, join_phrase }, index) => (
    <span key={`${id}-${index}`}>
      <button type="button" className={styles.artist} onClick={(event) => void open(event, id, name)}>{name}</button>
      {join_phrase ? <span className={styles.join}>{join_phrase}</span> : null}
    </span>
  ));
}
