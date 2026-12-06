import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";

const browserDataRoot = resolve("test-results/catalog-review-browser-data");
// Loopback origins are secure contexts even over HTTP. Use a reserved test
// hostname so Chromium exercises the same API restrictions as an HTTP host.
const baseURL = "http://rip-dvd.test:3100";
const identificationBaseURL = "http://rip-dvd.test:3103";
const fixtureEnvironment = {
  HOSTNAME: "127.0.0.1",
  RIP_DVD_DATABASE_PATH: resolve(browserDataRoot, "rip-dvd.sqlite"),
  RIP_DVD_MEDIA_LIBRARY_PATH: resolve(browserDataRoot, "media"),
  RIP_DVD_ORIGINALS_LIBRARY_PATH: resolve(browserDataRoot, "originals"),
  TMDB_API_KEY: "",
  TMDB_API_TOKEN: "",
  TMDB_ARTWORK_PERMISSION: "",
  TMDB_ARTWORK_COMPOSITION_PERMISSION: "",
};
const secureNotificationTests = ["notifications.e2e.ts", "notification-updates.e2e.ts"];

export default defineConfig({
  testDir: "./test/browser",
  testMatch: "*.e2e.ts",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  reporter: "line",
  metadata: { identificationBaseURL },
  outputDir: "test-results/playwright",
  use: {
    baseURL,
    launchOptions: {
      args: ["--host-resolver-rules=MAP rip-dvd.test 127.0.0.1", "--no-proxy-server"],
    },
    locale: "en-CA",
    timezoneId: "America/Edmonton",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  webServer: [{
    command: "pnpm test:browser:serve",
    url: "http://127.0.0.1:3100/api/health",
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...fixtureEnvironment,
      PORT: "3100",
      RIP_DVD_WEB_TRUSTED_ORIGIN: baseURL,
    },
  }, {
    command: "node test/browser/start-notification-server.mjs",
    url: "http://localhost:3101/api/health",
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...fixtureEnvironment,
      PORT: "3101",
      RIP_DVD_WEB_TRUSTED_ORIGIN: "http://localhost:3101",
    },
  }, {
    command: "node test/browser/start-catalog-review-server.mjs",
    url: "http://127.0.0.1:3103/api/health",
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...fixtureEnvironment,
      PORT: "3103",
      RIP_DVD_WEB_TRUSTED_ORIGIN: identificationBaseURL,
      RIP_DVD_TEST_IDENTIFICATION_PROVIDER: "true",
    },
  }],
  projects: [
    {
      name: "secure-notifications", testMatch: secureNotificationTests,
      // Keep real browser notifications observable without depending on the OS bridge.
      use: { launchOptions: { args: ["--disable-features=SystemNotifications", "--no-proxy-server"] },
        browserName: "chromium", channel: "chromium", baseURL: "http://localhost:3101", viewport: { width: 390, height: 844 }, permissions: ["notifications"] },
    },
    {
      name: "desktop",
      testIgnore: secureNotificationTests,
      use: { browserName: "chromium", viewport: { width: 1_440, height: 1_000 } },
    },
    {
      name: "narrow-mobile",
      testIgnore: secureNotificationTests,
      use: { browserName: "chromium", viewport: { width: 390, height: 844 } },
    },
  ],
});
