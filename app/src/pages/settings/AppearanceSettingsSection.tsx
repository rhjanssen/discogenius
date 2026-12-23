import { ColorSwatch, SwatchPicker } from "@fluentui/react-components";
import { DesktopMac20Regular, WeatherMoon20Regular, WeatherSunny20Regular } from "@fluentui/react-icons";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsRow, SettingsSegments } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useTheme } from "@/providers/themeContext";
import { accentColors, type AccentColor } from "@/theme/theme";

export function AppearanceSettingsSection() {
    const { theme, setTheme, accentColor, setAccentColor, artworkColors, setArtworkColors } = useTheme();
    return (
        <SettingsSection id="appearance" title="Appearance" description="How Discogenius looks on this device.">
            <SettingsCard>
                <SettingsSegments
                    title="Theme"
                    description="System follows your computer or phone."
                    value={theme}
                    onChange={setTheme}
                    options={[
                        { value: "system", label: "System", icon: <DesktopMac20Regular /> },
                        { value: "light", label: "Light", icon: <WeatherSunny20Regular /> },
                        { value: "dark", label: "Dark", icon: <WeatherMoon20Regular /> },
                    ]}
                />
                <SettingsRow title="Accent colour" description="For buttons, links and what is selected.">
                    <SwatchPicker
                        aria-label="Accent colour"
                        shape="circular"
                        selectedValue={accentColor}
                        onSelectionChange={(_, data) => setAccentColor(data.selectedValue as AccentColor)}
                    >
                        {Object.entries(accentColors).map(([key, { label, swatch }]) => (
                            <AppTooltip key={key} content={label} relationship="label">
                                <ColorSwatch value={key} color={swatch} aria-label={label} />
                            </AppTooltip>
                        ))}
                    </SwatchPicker>
                </SettingsRow>
                <SettingsSegments
                    title="Colours from artwork"
                    description="Background and accent follow the artist, album or video on the page. With the player, other pages take the background of what is playing."
                    value={artworkColors}
                    onChange={setArtworkColors}
                    options={[
                        { value: "off", label: "Off" },
                        { value: "pages", label: "Pages" },
                        { value: "player", label: "With player" },
                    ]}
                />
            </SettingsCard>
        </SettingsSection>
    );
}
