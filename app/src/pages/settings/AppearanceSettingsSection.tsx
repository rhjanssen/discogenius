import { DesktopMac20Regular, WeatherMoon20Regular, WeatherSunny20Regular } from "@fluentui/react-icons";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsChoices } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useTheme } from "@/providers/themeContext";

export function AppearanceSettingsSection() {
    const { theme, setTheme } = useTheme();
    return (
        <SettingsSection id="appearance" title="Appearance" description="The theme on this device.">
            <SettingsCard>
                <SettingsChoices
                    label="Theme"
                    value={theme}
                    onChange={setTheme}
                    options={[
                        { value: "light", label: "Light", icon: <WeatherSunny20Regular /> },
                        { value: "dark", label: "Dark", icon: <WeatherMoon20Regular /> },
                        { value: "system", label: "System", description: "Follows your computer or phone.", icon: <DesktopMac20Regular /> },
                    ]}
                />
            </SettingsCard>
        </SettingsSection>
    );
}
