import { defineConfig } from "@playwright/test";

const channel = process.env.PLAYWRIGHT_CHANNEL?.trim() || undefined;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  use: {
    baseURL: process.env.APP_ORIGIN ?? "http://127.0.0.1:3000",
    ...(channel ? { channel } : {}),
    trace: "on-first-retry",
  },
});
