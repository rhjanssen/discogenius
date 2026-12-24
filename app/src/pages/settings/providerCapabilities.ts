import type { StreamingProviderStatus } from "@/services/api";
import { videoCapabilityLabel, videoTierFromMaxHeight } from "@/utils/qualityTier";

type ProviderCapability = { label: string; badgeQuality: string | null; caption: string };

export const getProviderCapabilitySummary = (provider: StreamingProviderStatus): ProviderCapability[] => {
    const caps = provider.capabilities;

    const stereoBadge = caps.hiResStereo
        ? "HIRES_LOSSLESS"
        : caps.losslessStereo
            ? "LOSSLESS"
            : caps.lossyStereo
                ? (provider.id === "youtube-music"
                    ? (provider.premium ? "YOUTUBE_PREMIUM" : "YOUTUBE_LOSSY")
                    : provider.id === "soundcloud"
                        ? "SOUNDCLOUD_LOSSY"
                        : "MP3_320")
                : null;
    const spatialBadge = caps.spatialAudio
        ? (caps.spatialFormats?.includes("DOLBY_ATMOS") ? "DOLBY_ATMOS" : "SPATIAL")
        : null;
    const videoTier = videoTierFromMaxHeight(caps.maxVideoResolution);
    const videoBadge = videoTier === "UHD"
        ? "MP4_2160P"
        : videoTier === "FHD"
            ? "MP4_1080P"
            : videoTier === "HD"
                ? "MP4_720P"
                : videoTier === "SD"
                    ? "MP4_480P"
                    : null;

    return [
        { label: "Stereo", badgeQuality: stereoBadge, caption: caps.stereoQuality ?? (stereoBadge ? "" : "Not available") },
        { label: "Spatial", badgeQuality: spatialBadge, caption: caps.spatialQuality ?? (spatialBadge ? "Dolby Atmos" : "Not available") },
        { label: "Video", badgeQuality: videoBadge, caption: caps.videoQuality ?? videoCapabilityLabel(caps.maxVideoResolution) },
    ];
};
