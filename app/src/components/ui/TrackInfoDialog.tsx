import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
    Dialog,
    DialogSurface,
    DialogBody,
    DialogTitle,
    DialogContent,
    DialogActions,
    Button,
    Text,
    Spinner,
    makeStyles,
    tokens,
} from "@fluentui/react-components";
import {
  Dismiss24Regular,
  Dismiss24Filled,
  bundleIcon
} from "@fluentui/react-icons";
import { formatDurationSeconds, formatFileSize } from "@/utils/format";
import { ProviderQualityRow, type ProviderQualityOffer } from "@/components/ui/ProviderQualityPill";
import { QualityBadge } from "@/components/ui/QualityBadge";
import { AudioPlayer } from "@/components/ui/AudioPlayer";
import { api } from "@/services/api";
import { useToast } from "@/hooks/useToast";
import {
    formatBitDepthLabel,
    formatBitrateKbps,
    formatChannelsLabel,
    formatCodecLabel,
    formatSampleRateLabel,
    localFileQualityTooltip,
} from "@/utils/localQualityTooltip";
import { isSpatialAudioQuality, normalizeQualityTag } from "@/utils/spatialAudio";
import {
    dispatchActivityRefresh,
    dispatchLibraryUpdated,
} from "@/utils/appEvents";
import { materialTokens } from "@/theme/theme";

const Dismiss24 = bundleIcon(Dismiss24Filled, Dismiss24Regular);

export interface TrackFileInfo {
    id: number;
    file_type: string;
    file_path: string;
    relative_path?: string;
    filename?: string;
    extension?: string;
    quality?: string | null;
    library_root?: string;
    library_slot?: string | null;
    file_size?: number;
    bitrate?: number;
    sample_rate?: number;
    bit_depth?: number;
    channels?: number;
    codec?: string;
    video_codec?: string | null;
    width?: number;
    height?: number;
    duration?: number;
}

interface TrackInfoDialogProps {
    open: boolean;
    onClose: () => void;
    trackTitle: string;
    artistName?: string;
    albumTitle?: string;
    trackNumber?: number;
    duration?: number;
    /** What the streaming services offer for this track. */
    offers?: ProviderQualityOffer[];
    files?: TrackFileInfo[];
    dialogTitle?: string;
    detailsTitle?: string;
    /** When set, show Manage → Delete files for this track. */
    trackId?: string;
    onFilesDeleted?: () => void;
}

type ImageMetadata = {
    width: number;
    height: number;
};

const useStyles = makeStyles({
    surface: {
        maxWidth: "640px",
        width: "calc(100vw - 32px)",
        maxHeight: "80vh",
        overflow: "auto",
    },
    dismiss: {
        cursor: "pointer",
        color: tokens.colorNeutralForeground3,
        flexShrink: 0,
        "&:hover": {
            color: tokens.colorNeutralForeground1,
        },
    },
    section: {
        marginTop: tokens.spacingVerticalM,
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXS,
    },
    sectionTitle: {
        fontWeight: tokens.fontWeightSemibold,
        color: tokens.colorNeutralForeground1,
        fontSize: tokens.fontSizeBase300,
        marginBottom: tokens.spacingVerticalXXS,
    },
    row: {
        display: "flex",
        alignItems: "baseline",
        gap: tokens.spacingHorizontalS,
    },
    label: {
        color: tokens.colorNeutralForeground3,
        fontSize: tokens.fontSizeBase200,
        minWidth: "92px",
        flexShrink: 0,
    },
    value: {
        color: tokens.colorNeutralForeground1,
        fontSize: tokens.fontSizeBase200,
        wordBreak: "break-word",
    },
    fileSeparator: {
        height: "1px",
        backgroundColor: tokens.colorNeutralStroke2,
        marginTop: tokens.spacingVerticalS,
        marginBottom: tokens.spacingVerticalXS,
    },
    playerSection: {
        marginTop: tokens.spacingVerticalS,
    },
    textContainer: {
        marginTop: tokens.spacingVerticalS,
        maxHeight: "300px",
        overflowY: "auto",
        padding: tokens.spacingHorizontalM,
        backgroundColor: materialTokens.fillCard,
        borderRadius: tokens.borderRadiusMedium,
        border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStrokeAlpha2}`,
    },
    textContent: {
        whiteSpace: "pre-wrap",
        fontSize: tokens.fontSizeBase200,
        color: tokens.colorNeutralForeground2,
        lineHeight: tokens.lineHeightBase300,
    },
    missing: { color: tokens.colorNeutralForeground3 },
    loadingRow: {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: tokens.spacingVerticalL,
    },
    imagePreview: {
        maxWidth: "100%",
        maxHeight: "280px",
        objectFit: "contain",
        borderRadius: tokens.borderRadiusMedium,
        backgroundColor: materialTokens.fillCardSecondary,
        border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    },
    videoPreview: {
        width: "100%",
        maxHeight: "320px",
        borderRadius: tokens.borderRadiusMedium,
        backgroundColor: materialTokens.fillCardSecondary,
    },
    previewFrame: {
        marginTop: tokens.spacingVerticalS,
    },
});

function formatResolution(metadata?: ImageMetadata): string {
    if (!metadata) return "—";
    return `${metadata.width} × ${metadata.height}`;
}

function formatSlotLabel(slot?: string | null): string | null {
    const normalized = String(slot || "").trim().toLowerCase();
    if (normalized === "stereo") return "Stereo";
    if (normalized === "spatial") return "Spatial";
    if (normalized === "video") return "Video";
    return null;
}

function formatFileTypeLabel(fileType: string): string {
    switch (fileType) {
        case "track":
            return "Audio File";
        case "video":
            return "Video File";
        case "cover":
            return "Cover Image";
        case "video_cover":
            return "Video Cover";
        case "video_thumbnail":
            return "Video Thumbnail";
        case "lyrics":
            return "Lyrics";
        case "bio":
            return "Biography";
        case "review":
            return "Review";
        default:
            return fileType.replace(/_/g, " ");
    }
}

function isImageFile(file: TrackFileInfo) {
    return ["cover", "image", "video_thumbnail"].includes(file.file_type);
}

function isTextFile(file: TrackFileInfo) {
    return ["lyrics", "bio", "review"].includes(file.file_type);
}

function isVideoFile(file: TrackFileInfo) {
    return file.file_type === "video" || file.file_type === "video_cover";
}

function isAudioFile(file: TrackFileInfo) {
    return file.file_type === "track";
}

function renderBasicFileRows(
    styles: ReturnType<typeof useStyles>,
    file: TrackFileInfo,
    imageMetadata?: ImageMetadata,
) {
    const codecLabel = formatCodecLabel(file.codec);
    const bitrateLabel = formatBitrateKbps(file.bitrate);
    const sampleRateLabel = formatSampleRateLabel(file.sample_rate);
    const bitDepthLabel = formatBitDepthLabel(file.bit_depth);
    const channelsLabel = formatChannelsLabel(file.channels);
    const slotLabel = formatSlotLabel(file.library_slot);
    const isSpatial = isSpatialAudioQuality(normalizeQualityTag(file.quality))
        || (Number(file.channels) > 2);
    const atmosLabel = isSpatial ? "Yes" : null;

    return (
        <>
            <div className={styles.row}>
                <Text className={styles.label}>Type</Text>
                <Text className={styles.value}>{formatFileTypeLabel(file.file_type)}</Text>
            </div>
            {slotLabel && (
                <div className={styles.row}>
                    <Text className={styles.label}>Library</Text>
                    <Text className={styles.value}>{slotLabel}</Text>
                </div>
            )}
            {file.filename && (
                <div className={styles.row}>
                    <Text className={styles.label}>Filename</Text>
                    <Text className={styles.value}>{file.filename}</Text>
                </div>
            )}
            {file.relative_path && (
                <div className={styles.row}>
                    <Text className={styles.label}>Path</Text>
                    <Text className={styles.value}>{file.relative_path}</Text>
                </div>
            )}
            {file.extension && (
                <div className={styles.row}>
                    <Text className={styles.label}>Format</Text>
                    <Text className={styles.value}>{file.extension.toUpperCase()}</Text>
                </div>
            )}
            <div className={styles.row}>
                <Text className={styles.label}>Size</Text>
                <Text className={styles.value}>{formatFileSize(file.file_size)}</Text>
            </div>
            {imageMetadata && (
                <div className={styles.row}>
                    <Text className={styles.label}>Resolution</Text>
                    <Text className={styles.value}>{formatResolution(imageMetadata)}</Text>
                </div>
            )}
            {codecLabel && (
                <div className={styles.row}>
                    <Text className={styles.label}>Codec</Text>
                    <Text className={styles.value}>{codecLabel}</Text>
                </div>
            )}
            {bitDepthLabel && (
                <div className={styles.row}>
                    <Text className={styles.label}>Bit Depth</Text>
                    <Text className={styles.value}>{bitDepthLabel}</Text>
                </div>
            )}
            {sampleRateLabel && (
                <div className={styles.row}>
                    <Text className={styles.label}>Sample Rate</Text>
                    <Text className={styles.value}>{sampleRateLabel}</Text>
                </div>
            )}
            {bitrateLabel && (
                <div className={styles.row}>
                    <Text className={styles.label}>Bitrate</Text>
                    <Text className={styles.value}>{bitrateLabel}</Text>
                </div>
            )}
            {channelsLabel && (
                <div className={styles.row}>
                    <Text className={styles.label}>Channels</Text>
                    <Text className={styles.value}>{channelsLabel}</Text>
                </div>
            )}
            {atmosLabel && (
                <div className={styles.row}>
                    <Text className={styles.label}>Atmos</Text>
                    <Text className={styles.value}>{atmosLabel}</Text>
                </div>
            )}
            {file.duration && (
                <div className={styles.row}>
                    <Text className={styles.label}>Duration</Text>
                    <Text className={styles.value}>{formatDurationSeconds(file.duration)}</Text>
                </div>
            )}
            {file.quality && (
                <div className={styles.row}>
                    <Text className={styles.label}>Quality</Text>
                    <QualityBadge
                        quality={file.quality as string}
                        size="small"
                        tooltip={localFileQualityTooltip(file)}
                    />
                </div>
            )}
        </>
    );
}

function TextFileContent({ path }: { path: string }) {
    const styles = useStyles();
    const { data, isPending } = useQuery({
        queryKey: ["fileContent", path],
        queryFn: () => api.getFileContent(path),
        retry: false,
    });
    if (isPending) return <div className={styles.loadingRow}><Spinner size="small" /></div>;
    return data
        ? <div className={styles.textContainer}><Text className={styles.textContent}>{data}</Text></div>
        : <Text size={200} className={styles.missing}>Could not load this file.</Text>;
}

export const TrackInfoDialog: React.FC<TrackInfoDialogProps> = ({
    open,
    onClose,
    trackTitle,
    artistName,
    albumTitle,
    trackNumber,
    duration,
    offers = [],
    files = [],
    dialogTitle = "Track Info",
    detailsTitle = "Details",
    trackId,
    onFilesDeleted,
}) => {
    const styles = useStyles();
    const { toast } = useToast();
    const [imageMetadata, setImageMetadata] = useState<Record<number, ImageMetadata>>({});
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [deleteApplying, setDeleteApplying] = useState(false);

    const audioFiles = files.filter(isAudioFile);
    const videoFiles = files.filter(isVideoFile);
    const imageFiles = files.filter(isImageFile);
    const textFiles = files.filter(isTextFile);
    const hasDeletableFiles = Boolean(trackId) && files.length > 0;

    const handleDeleteFiles = async () => {
        if (!trackId) return;
        setDeleteApplying(true);
        try {
            const result: any = await api.deleteTrackFiles(trackId, { allLibraries: true });
            toast({
                title: "Track files deleted",
                description: `Removed ${result?.deleted ?? 0} file(s) from disk and tracking.`,
            });
            setDeleteConfirmOpen(false);
            onFilesDeleted?.();
            onClose();
            dispatchLibraryUpdated();
            dispatchActivityRefresh();
        } catch (error) {
            toast({
                title: "Failed to delete track files",
                description: error instanceof Error ? error.message : "Could not delete track files.",
                variant: "destructive",
            });
        } finally {
            setDeleteApplying(false);
        }
    };

    return (
        <>
        <Dialog open={open} onOpenChange={(_, data) => { if (!data.open) onClose(); }}>
            <DialogSurface className={styles.surface}>
                <DialogBody>
                    <DialogTitle
                        action={
                            <Button
                                appearance="transparent"
                                aria-label="Close track info"
                                icon={<Dismiss24 />}
                                className={styles.dismiss}
                                onClick={onClose}
                            />
                        }
                    >
                        {dialogTitle}
                    </DialogTitle>
                    <DialogContent>
                        <div className={styles.section}>
                            <Text className={styles.sectionTitle}>{detailsTitle}</Text>
                            <div className={styles.row}>
                                <Text className={styles.label}>Title</Text>
                                <Text className={styles.value} weight="semibold">{trackTitle}</Text>
                            </div>
                            {artistName && (
                                <div className={styles.row}>
                                    <Text className={styles.label}>Artist</Text>
                                    <Text className={styles.value}>{artistName}</Text>
                                </div>
                            )}
                            {albumTitle && (
                                <div className={styles.row}>
                                    <Text className={styles.label}>Album</Text>
                                    <Text className={styles.value}>{albumTitle}</Text>
                                </div>
                            )}
                            {trackNumber !== undefined && (
                                <div className={styles.row}>
                                    <Text className={styles.label}>Track #</Text>
                                    <Text className={styles.value}>{trackNumber}</Text>
                                </div>
                            )}
                            {duration !== undefined && (
                                <div className={styles.row}>
                                    <Text className={styles.label}>Duration</Text>
                                    <Text className={styles.value}>{formatDurationSeconds(duration)}</Text>
                                </div>
                            )}
                            {offers.length > 0 && (
                                <div className={styles.row}>
                                    <Text className={styles.label}>Available from</Text>
                                    <ProviderQualityRow size="small" offers={offers} />
                                </div>
                            )}
                        </div>

                        {[...audioFiles, ...videoFiles, ...imageFiles].map((file, index) => (
                            <React.Fragment key={file.id}>
                                {index > 0 && <div className={styles.fileSeparator} />}
                                <div className={styles.section}>
                                    <Text className={styles.sectionTitle}>
                                        {formatFileTypeLabel(file.file_type)}
                                    </Text>
                                    {renderBasicFileRows(styles, file, imageMetadata[file.id])}

                                    {isAudioFile(file) && (
                                        <div className={styles.playerSection}>
                                            <AudioPlayer
                                                src={api.getStreamUrl(file.id)}
                                                autoPlay={false}
                                            />
                                        </div>
                                    )}

                                    {isVideoFile(file) && (
                                        <div className={styles.previewFrame}>
                                            {/* eslint-disable-next-line jsx-a11y/media-has-caption -- Local library previews have no caption sidecar contract. */}
                                            <video
                                                controls
                                                preload="metadata"
                                                className={styles.videoPreview}
                                                src={api.getStreamUrl(file.id)}
                                                aria-label={`${trackTitle} video preview`}
                                            >
                                                Your browser does not support the video element.
                                            </video>
                                        </div>
                                    )}

                                    {isImageFile(file) && (
                                        <div className={styles.previewFrame}>
                                            <img
                                                src={api.getStreamUrl(file.id)}
                                                alt={trackTitle}
                                                className={styles.imagePreview}
                                                onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) =>
                                                    setImageMetadata((current) => ({ ...current, [file.id]: { width, height } }))}
                                            />
                                        </div>
                                    )}
                                </div>
                            </React.Fragment>
                        ))}

                        {textFiles.map((file, index) => (
                            <React.Fragment key={file.id}>
                                {(audioFiles.length > 0 || videoFiles.length > 0 || imageFiles.length > 0 || index > 0) && (
                                    <div className={styles.fileSeparator} />
                                )}
                                <div className={styles.section}>
                                    <Text className={styles.sectionTitle}>{formatFileTypeLabel(file.file_type)}</Text>
                                    {renderBasicFileRows(styles, file)}
                                    <TextFileContent path={file.file_path} />
                                </div>
                            </React.Fragment>
                        ))}
                    </DialogContent>
                    {hasDeletableFiles ? (
                        <DialogActions>
                            <Button
                                appearance="secondary"
                                disabled={deleteApplying}
                                onClick={() => setDeleteConfirmOpen(true)}
                            >
                                Delete files…
                            </Button>
                        </DialogActions>
                    ) : null}
                </DialogBody>
            </DialogSurface>
        </Dialog>
        <Dialog
            open={deleteConfirmOpen}
            onOpenChange={(_, data) => {
                if (!data.open && !deleteApplying) setDeleteConfirmOpen(false);
            }}
        >
            <DialogSurface>
                <DialogBody>
                    <DialogTitle>Delete track files</DialogTitle>
                    <DialogContent>
                        Delete imported library files for <strong>{trackTitle}</strong> from disk and remove
                        them from Discogenius tracking. Catalog metadata is kept.
                    </DialogContent>
                    <DialogActions>
                        <Button appearance="secondary" disabled={deleteApplying} onClick={() => setDeleteConfirmOpen(false)}>
                            Cancel
                        </Button>
                        <Button appearance="primary" disabled={deleteApplying} onClick={() => void handleDeleteFiles()}>
                            {deleteApplying ? "Deleting…" : "Delete files"}
                        </Button>
                    </DialogActions>
                </DialogBody>
            </DialogSurface>
        </Dialog>
        </>
    );
};
