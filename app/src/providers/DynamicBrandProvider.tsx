import { useEffect, type ReactNode } from "react";
import { useTheme } from "@/providers/themeContext";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { hexToRgb } from "@/ultrablur/color";

interface DynamicBrandProviderProps {
    /** Hex color to use as the brand seed (e.g. "#A34FCC"). When falsy, children render with default brand. */
    keyColor?: string | null;
    children: ReactNode;
}

const MIN_CHROMA = 0.1;

/**
 * The most colourful of the four UltraBlur colours, or null when all are near
 * grey. HSL saturation would favour an almost black red over a bright one.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function dominantUltraBlurColor(colors: UltraBlurColors): string | null {
    const chroma = (hex: string) => {
        const { r, g, b } = hexToRgb(hex);
        return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    };
    const best = [colors.topLeft, colors.topRight, colors.bottomLeft, colors.bottomRight]
        .reduce((a, b) => (chroma(b) > chroma(a) ? b : a));
    return chroma(best) >= MIN_CHROMA ? best : null;
}

/**
 * Sets the global brand key color when mounted or when keyColor changes.
 * Always updates — sets null when no color is provided so the brand
 * resets properly when navigating between pages.
 */
export function DynamicBrandProvider({ keyColor, children }: DynamicBrandProviderProps) {
    const { setBrandKeyColor } = useTheme();

    useEffect(() => {
        setBrandKeyColor(keyColor || null);
    }, [keyColor, setBrandKeyColor]);

    return <>{children}</>;
}
