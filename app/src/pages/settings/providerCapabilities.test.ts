import { describe, expect, it } from "vitest";
import type { StreamingProviderStatus } from "@/services/api";
import { stereoQualityTier } from "@/utils/qualityTier";
import { getProviderCapabilitySummary } from "./providerCapabilities";

const youTubeStereoTier = (premium: boolean) => {
    const provider = { id: "youtube-music", premium, capabilities: { lossyStereo: true } } as StreamingProviderStatus;
    const stereo = getProviderCapabilitySummary(provider).find(({ label }) => label === "Stereo");
    return stereoQualityTier(stereo?.badgeQuality);
};

describe("the stereo label of YouTube Music", () => {
    it("is NORMAL with a Premium account (256 kbps) and LOW without (128 kbps)", () => {
        expect(youTubeStereoTier(true)).toBe("NORMAL");
        expect(youTubeStereoTier(false)).toBe("LOW");
    });
});
