import { setTimeout } from "node:timers/promises";
import { createDataAccess } from "@rip-dvd/data-access";
import {
  configuredTmdbCatalogLookup, createWebPushSender, dispatchNotifications,
  readNotificationConfiguration, runDiscIdentificationLookup,
} from "@rip-dvd/application";
import { runConfiguredAsyncWorker } from "@rip-dvd/worker-runtime";

await runConfiguredAsyncWorker({ workerName: "Notification", readyMessage: () => "Notification dispatcher started" }, async ({ config, signal, log }) => {
  const access = createDataAccess({ databasePath: config.databasePath });
  const interval = Math.min(config.workerPollIntervalMs, 5_000);

  async function poll(run: () => Promise<void>, failure: string) {
    while (!signal.aborted) {
      try { await run(); }
      catch { if (!signal.aborted) log(failure); }
      await setTimeout(interval, undefined, { signal }).catch(() => undefined);
    }
  }

  try {
    const notificationConfig = readNotificationConfiguration();
    const sender = notificationConfig.ready ? createWebPushSender(notificationConfig.configuration) : null;
    const provider = configuredTmdbCatalogLookup();
    if (!sender) log("Notification dispatcher is unavailable: check secure origin and persistent VAPID configuration");
    await Promise.all([
      poll(async () => {
        if (sender) await dispatchNotifications(access, sender, { signal });
        else access.notifications.maintain({ now: new Date(), limit: 100 });
      }, "Notification dispatch pass failed; queued work remains durable"),
      poll(async () => {
        await runDiscIdentificationLookup(access, provider, signal);
      }, "Disc Identification pass failed; queued work remains durable"),
    ]);
  } finally { access.close(); }
});
