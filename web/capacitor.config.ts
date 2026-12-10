import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.fitpilot.app",
  appName: "FitPilot",
  webDir: "dist",
  plugins: {
    SystemBars: { insetsHandling: "native", style: "DARK" },
  },
};

export default config;
