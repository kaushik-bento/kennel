import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  use: { baseURL: "http://127.0.0.1:8765", viewport: { width: 1440, height: 900 } },
  webServer: {
    command: "node server.mjs",
    cwd: "..",
    url: "http://127.0.0.1:8765/healthz",
    env: { PORT: "8765", KENNEL_FIXTURE_DIR: "fixtures", DASHBOARD_PASSWORD: "e2e-pw", SESSION_SECRET: "e2e-secret" },
  },
});
