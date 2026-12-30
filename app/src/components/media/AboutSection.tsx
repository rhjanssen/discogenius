import { isValidElement, useId, useState, type ReactNode } from "react";
import { Button, Text, Title2, makeStyles, tokens } from "@fluentui/react-components";

/** A longer text starts as a preview of about this many characters. */
const PREVIEW_LENGTH = 420;

const useStyles = makeStyles({
  root: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    rowGap: tokens.spacingVerticalM,
    marginTop: tokens.spacingVerticalXXL,
  },
  text: {
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase400,
    color: tokens.colorNeutralForeground2,
    whiteSpace: "pre-wrap",
    // As wide as the rest of the page, in lines of a comfortable length.
    alignSelf: "stretch",
    columns: "60ch 2",
    columnGap: tokens.spacingHorizontalXXXL,
  },
  attribution: { color: tokens.colorNeutralForeground2 },
  // Its words line up with the text above.
  toggle: { marginLeft: `calc(-1 * ${tokens.spacingHorizontalS})` },
});

function plainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? plainText(node.props.children) : "";
}

function preview(text: string): string {
  const candidate = text.slice(0, PREVIEW_LENGTH + 1);
  const lastBreak = candidate.lastIndexOf(" ");
  return `${candidate
    .slice(0, lastBreak > PREVIEW_LENGTH * 0.75 ? lastBreak : PREVIEW_LENGTH)
    .replace(/[\s.,;:!?\u2026\-–—]+$/, "")}…`;
}

/** The review of an album or the biography of an artist, below what the page is about. */
export function AboutSection({ children, attribution }: { children: ReactNode; attribution?: string | null }) {
  const styles = useStyles();
  const headingId = useId();
  const textId = useId();
  const [open, setOpen] = useState(false);
  const text = plainText(children).replace(/\s+/g, " ").trim();
  const long = text.length > PREVIEW_LENGTH;

  return (
    <section className={styles.root} aria-labelledby={headingId}>
      <Title2 as="h2" id={headingId}>About</Title2>
      <div id={textId} className={styles.text}>{long && !open ? preview(text) : children}</div>
      {attribution && (open || !long) ? <Text size={200} className={styles.attribution}>{attribution}</Text> : null}
      {long ? (
        <Button
          appearance="subtle"
          size="small"
          className={styles.toggle}
          aria-controls={textId}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Read more"}
        </Button>
      ) : null}
    </section>
  );
}
