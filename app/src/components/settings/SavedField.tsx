import { useState } from "react";
import { Field, Input } from "@fluentui/react-components";

/** Saves when the user leaves the field, and only when it changed. */
export function SavedField({ label, hint, value, placeholder, secret, onSave }: {
    label: string;
    hint?: string;
    value: string;
    placeholder?: string;
    secret?: boolean;
    onSave: (value: string) => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    return (
        <Field label={label} hint={hint}>
            <Input
                type={secret ? "password" : "text"}
                autoComplete="off"
                value={draft ?? value}
                placeholder={placeholder}
                onChange={(_, data) => setDraft(data.value)}
                onBlur={() => {
                    if (draft !== null && draft.trim() !== value) onSave(draft.trim());
                    setDraft(null);
                }}
            />
        </Field>
    );
}
