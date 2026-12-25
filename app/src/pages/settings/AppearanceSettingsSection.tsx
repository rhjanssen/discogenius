import { ColorSwatch, SwatchPicker } from "@fluentui/react-components";
import { DesktopMac20Regular, WeatherMoon20Regular, WeatherSunny20Regular } from "@fluentui/react-icons";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsRow, SettingsSegments, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useTheme } from "@/providers/themeContext";
import { accentColors, type AccentColor } from "@/theme/theme";

export function AppearanceSettingsSection() {
    const { theme, setTheme, accentColor, setAccentColor, artworkColors, setArtworkColors, seekBarShape, setSeekBarShape } = useTheme();
    const fromPage = artworkColors === "both" || artworkColors === "page";
    const fromPlaying = artworkColors === "both" || artworkColors === "playing";
    const setColours = (page: boolean, playing: boolean) =>
        setArtworkColors(page ? (playing ? "both" : "page") : (playing ? "playing" : "off"));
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
                <SettingsToggle
                    title="Colours of the page"
                    description="Background and accent follow the artist, album, video or playlist you are looking at."
                    checked={fromPage}
                    onChange={(checked) => setColours(checked, fromPlaying)}
                />
                <SettingsToggle
                    title="Colours of what is playing"
                    description="The background follows the player, on pages without colours of their own."
                    checked={fromPlaying}
                    onChange={(checked) => setColours(fromPage, checked)}
                />
                <SettingsSegments
                    title="Seek bar"
                    description="How the player draws the loudness of a song."
                    value={seekBarShape}
                    onChange={setSeekBarShape}
                    options={[{ value: "bars", label: "Bars" }, { value: "curve", label: "Curve" }]}
                />
            </SettingsCard>
        </SettingsSection>
    );
}
