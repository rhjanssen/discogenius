import { ColorSwatch, SwatchPicker } from "@fluentui/react-components";
import { DesktopMac20Regular, WeatherMoon20Regular, WeatherSunny20Regular } from "@fluentui/react-icons";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsRow, SettingsSegments } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useTheme } from "@/providers/themeContext";
import { themeColors, type ThemeColor } from "@/theme/theme";

export function AppearanceSettingsSection() {
    const { theme, setTheme, themeColor, setThemeColor } = useTheme();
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
                <SettingsRow title="Colour" description="Buttons and the background. Artists and albums take the colours of their artwork.">
                    <SwatchPicker
                        aria-label="Colour"
                        shape="circular"
                        selectedValue={themeColor}
                        onSelectionChange={(_, data) => setThemeColor(data.selectedValue as ThemeColor)}
                    >
                        {Object.entries(themeColors).map(([key, { label, swatch }]) => (
                            <AppTooltip key={key} content={label} relationship="label">
                                <ColorSwatch value={key} color={swatch} aria-label={label} />
                            </AppTooltip>
                        ))}
                    </SwatchPicker>
                </SettingsRow>
            </SettingsCard>
        </SettingsSection>
    );
}
