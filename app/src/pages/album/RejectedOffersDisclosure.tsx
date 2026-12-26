import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Badge,
  Link,
  MessageBar,
  MessageBarBody,
  Text,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import type { CurationOutcomeContract, RejectedOfferContract } from "@contracts/catalog";
import { formatSourceProviderLabel } from "@/utils/sourceProvider";

export interface RejectedOffersDisclosureProps {
  rejectedOffers?: RejectedOfferContract[];
  curationOutcomes?: CurationOutcomeContract[];
  decisionLabel?: string | null;
}

const useStyles = makeStyles({
  root: {
    width: "100%",
    maxWidth: "720px",
  },
  headerText: {
    color: tokens.colorNeutralForeground2,
  },
  panel: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
    paddingTop: tokens.spacingVerticalXXS,
  },
  list: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  item: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXXS,
    paddingTop: tokens.spacingVerticalXS,
    paddingBottom: tokens.spacingVerticalXS,
    borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  itemHeader: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: tokens.spacingHorizontalS,
    rowGap: tokens.spacingVerticalXXS,
  },
  muted: {
    color: tokens.colorNeutralForeground3,
  },
  reason: {
    color: tokens.colorNeutralForeground2,
    overflowWrap: "anywhere",
  },
});

function formatCurationOutcome(outcome: CurationOutcomeContract): string {
  if (outcome.outcome === "waiting") {
    if (outcome.total != null && outcome.total > 0) {
      return `${outcome.libraryName}: waiting for replacement (${outcome.covered ?? 0} of ${outcome.total} tracks covered)`;
    }
    return `${outcome.libraryName}: waiting for replacement`;
  }
  return outcome.replacementTitle
    ? `${outcome.libraryName}: unmonitored by curation — its songs are on ${outcome.replacementTitle}`
    : `${outcome.libraryName}: unmonitored by curation`;
}

export function RejectedOffersDisclosure({
  rejectedOffers = [],
  curationOutcomes = [],
  decisionLabel,
}: RejectedOffersDisclosureProps) {
  const styles = useStyles();
  // EditionSummary already prints the single curation decision sentence when present.
  const showOutcomes = curationOutcomes.length > 1 || (curationOutcomes.length === 1 && !decisionLabel);
  if (rejectedOffers.length === 0 && !showOutcomes) {
    return null;
  }

  const label = rejectedOffers.length > 0
    ? `Why other services weren't chosen (${rejectedOffers.length})`
    : "Why this album was unmonitored";

  return (
    <div className={styles.root} data-testid="rejected-offers-disclosure">
      <Accordion collapsible>
        <AccordionItem value="rejected-offers">
          <AccordionHeader size="small">
            <Text size={200} className={styles.headerText}>{label}</Text>
          </AccordionHeader>
          <AccordionPanel>
            <div className={styles.panel}>
              {showOutcomes ? (
                curationOutcomes.map((outcome) => (
                  <MessageBar key={`${outcome.libraryId}-${outcome.outcome}`} intent="info" layout="multiline">
                    <MessageBarBody>{formatCurationOutcome(outcome)}</MessageBarBody>
                  </MessageBar>
                ))
              ) : null}
              {rejectedOffers.length > 0 ? (
                <ul className={styles.list}>
                  {rejectedOffers.map((offer) => {
                    const providerName = formatSourceProviderLabel(offer.provider);
                    const title = [offer.providerTitle, offer.providerVersion].filter(Boolean).join(" · ");
                    return (
                      <li key={offer.id} className={styles.item}>
                        <div className={styles.itemHeader}>
                          <Badge appearance="outline" size="small">{providerName}</Badge>
                          {offer.providerUrl ? (
                            <Link href={offer.providerUrl} target="_blank" rel="noreferrer">
                              {title || providerName}
                            </Link>
                          ) : title ? (
                            <Text size={200} weight="semibold">{title}</Text>
                          ) : null}
                          {offer.editionTitle ? (
                            <Text size={200} className={styles.muted}>for {offer.editionTitle}</Text>
                          ) : null}
                        </div>
                        <Text size={200} className={styles.reason}>{offer.reason}</Text>
                        {offer.targetTrackCount > 0 ? (
                          <Text size={100} className={styles.muted}>
                            Matched {offer.matchedTrackCount} of {offer.targetTrackCount} tracks
                            {offer.sourceTrackCount > 0 ? ` (${offer.sourceTrackCount} on service)` : ""}
                          </Text>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </div>
  );
}
