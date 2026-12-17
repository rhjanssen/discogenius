import { useState, type ReactNode } from "react";

/**
 * Small cover thumbnail that falls back to a placeholder when the image is
 * missing or fails to load, so list rows never show a broken-image icon.
 */
export function CoverThumb({ src, className, fallback }: { src: string | null | undefined; className?: string; fallback: ReactNode }) {
    const [failedSrc, setFailedSrc] = useState<string | null>(null);
    if (!src || failedSrc === src) return <>{fallback}</>;
    return (
        <img
            src={src}
            alt=""
            className={className}
            loading="lazy"
            decoding="async"
            onError={() => setFailedSrc(src)}
        />
    );
}
