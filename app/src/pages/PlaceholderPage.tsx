import { useEffect } from "react";
import {
  Badge,
  Body1,
  Card,
  Title1,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { glassSurfaceStyles } from "@/components/ui/glassSurfaceStyles";
import { compactPageTopOffset } from "@/components/ui/sharedLayoutStyles";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { useTheme } from "@/providers/themeContext";

const useStyles = makeStyles({
  container: {
    ...compactPageTopOffset,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    width: "100%",
    maxWidth: "100%",
    minWidth: 0,
    boxSizing: "border-box",
  },
  header: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
  },
  card: {
    ...glassSurfaceStyles,
    padding: tokens.spacingHorizontalL,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalS,
  },
  description: {
    color: tokens.colorNeutralForeground2,
  },
});

export interface PlaceholderPageProps {
  title: string;
  description: string;
  badgeText?: string;
}

export default function PlaceholderPage({
  title,
  description,
  badgeText = "Coming soon",
}: PlaceholderPageProps) {
  const styles = useStyles();
  const { setArtwork } = useUltraBlurContext();
  const { setBrandKeyColor } = useTheme();

  useEffect(() => {
    setArtwork(undefined);
    setBrandKeyColor(null);
  }, [setArtwork, setBrandKeyColor]);

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <Title1 as="h1">{title}</Title1>
        <Badge appearance="tint" color="informative" shape="rounded">
          {badgeText}
        </Badge>
      </div>
      <Card className={styles.card}>
        <Body1 className={styles.description}>{description}</Body1>
      </Card>
    </div>
  );
}
