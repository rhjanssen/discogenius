import { useEffect, useState, type ReactNode } from "react";

/**
 * Small cover thumbnail that falls back to a placeholder when the image is
 * missing or fails to load, so list rows never show a broken-image icon.
 * A failure only applies to the current src: a new src (or a return to an
 * earlier one) is requested again.
 */
export function CoverThumb({ src, className, fallback }: { src: string | null | undefined; className?: string; fallback: ReactNode }) {
    const [failed, setFailed] = useState(false);
    useEffect(() => setFailed(false), [src]);
    if (!src || failed) return <>{fallback}</>;
    return (
        <img
            src={src}
            alt=""
            className={className}
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
        />
    );
}
