import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Button,
  Card,
  Input,
  Text,
  Title2,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { useToast } from "@/hooks/useToast";
import { useTheme } from "@/providers/themeContext";
import { restingUltraBlurColors } from "@/ultrablur/colors";
import { UltraBlurBackground } from "@/ultrablur/UltraBlurBackground";
import { useUltraBlurLayers } from "@/ultrablur/useUltraBlurLayers";
import {
  LOCALSTORAGE_APP_AUTH_REDIRECT_KEY,
  useAppAuth,
} from "@/providers/appAuthContext";

const useStyles = makeStyles({
  container: {
    minHeight: "100vh",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: tokens.spacingVerticalL,
  },
  card: {
    position: "relative",
    width: "100%",
    maxWidth: "420px",
    padding: tokens.spacingVerticalXXL,
    borderRadius: tokens.borderRadiusLarge,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
  logo: { height: "72px" },
  header: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: tokens.spacingVerticalXS,
    textAlign: "center",
  },
  inputRow: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalS,
  },
  hint: {
    color: tokens.colorNeutralForeground2,
    textAlign: "center",
  },
});

export default function AdminLogin() {
  const styles = useStyles();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { isAuthActive, isAccessGranted, login } = useAppAuth();
  const { isDarkMode } = useTheme();
  const backdrop = useUltraBlurLayers(restingUltraBlurColors, isDarkMode);

  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const redirectUrl = useMemo(() => {
    try {
      return localStorage.getItem(LOCALSTORAGE_APP_AUTH_REDIRECT_KEY);
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (isAuthActive === false) {
      navigate("/", { replace: true });
    }
  }, [isAuthActive, navigate]);

  useEffect(() => {
    if (isAuthActive !== true) return;
    if (!isAccessGranted) return;

    try {
      localStorage.removeItem(LOCALSTORAGE_APP_AUTH_REDIRECT_KEY);
    } catch {
      // ignore
    }

    navigate(redirectUrl || "/", { replace: true });
  }, [isAuthActive, isAccessGranted, navigate, redirectUrl]);

  const submit = async () => {
    if (!password.trim()) {
      toast({ title: "Password required", variant: "destructive" });
      return;
    }

    setSubmitting(true);
    try {
      await login(password);
      navigate(redirectUrl || "/", { replace: true });
    } catch (error: any) {
      toast({
        title: "Login failed",
        description: error?.message || "Invalid credentials",
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  if (isAuthActive === false) return null;

  return (
    <div className={styles.container}>
      <UltraBlurBackground layers={backdrop} />
      <Card className={styles.card}>
        <div className={styles.header}>
          <img src="/assets/images/logo.png" alt="" className={styles.logo} />
          <Title2 as="h1">Discogenius</Title2>
          <Text className={styles.hint}>Enter the admin password to continue.</Text>
        </div>

        <div className={styles.inputRow}>
          <Input
            type="password"
            aria-label="Admin password"
            placeholder="Admin password"
            value={password}
            onChange={(_, data) => setPassword(data.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
            disabled={submitting}
          />
          <Button appearance="primary" onClick={submit} disabled={submitting}>
            {submitting ? "Signing in…" : "Sign in"}
          </Button>
        </div>
      </Card>
    </div>
  );
}
