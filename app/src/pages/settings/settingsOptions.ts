export const QUALITIES = [
    { value: "low", label: "Low", description: "Lossy, about 96 kbps. The smallest files." },
    { value: "normal", label: "Normal", description: "Lossy, about 160 kbps. Lossless downloads are converted to Opus." },
    { value: "high", label: "High", description: "Lossless, CD quality; hi-res is converted to it. Lossy only when nothing better exists." },
    { value: "max", label: "Max", description: "Hi-res when a service has it, otherwise lossless." },
] as const;

export const RELEASE_TYPES = [
    { key: "include_album", title: "Albums" },
    { key: "include_ep", title: "EPs" },
    { key: "include_single", title: "Singles" },
    { key: "include_broadcast", title: "Broadcasts" },
    { key: "include_other", title: "Other" },
] as const;

export const SPECIAL_TYPES = [
    { key: "include_compilation", title: "Compilations" },
    { key: "include_soundtrack", title: "Soundtracks" },
    { key: "include_live", title: "Live" },
    { key: "include_remix", title: "Remixes" },
    { key: "include_dj_mix", title: "DJ mixes" },
    { key: "include_mixtape_street", title: "Mixtapes" },
    { key: "include_demo", title: "Demos" },
    { key: "include_audiobook", title: "Audiobooks" },
    { key: "include_field_recording", title: "Field recordings" },
    { key: "include_spokenword", title: "Spoken word" },
    { key: "include_interview", title: "Interviews" },
    { key: "include_audio_drama", title: "Audio dramas" },
] as const;
