const app = require("./app");
const { env, validateEnvironment } = require("./config/env");
const pool = require("./config/database");
const orderService = require("./services/orderService");
const storageService = require("./services/storageService");
const notificationService = require("./services/notificationService");

validateEnvironment();

let expirationJobRunning = false;
let reservationCleanupTimer;
let notificationTimer;
let notificationJobRunning = false;
let server;

async function startServer() {
  await storageService.ensureUploadRoot();
  server = app.listen(env.port, () => {
    console.info(`Shringar General Store API listening on port ${env.port}.`);
  });
  reservationCleanupTimer = setInterval(async () => {
    if (expirationJobRunning) return;
    expirationJobRunning = true;
    try {
      await orderService.expirePendingOrders();
    } catch (error) {
      console.error("Pending payment reservation cleanup failed.", {
        errorCode: error.code || "DATABASE_FAILURE",
      });
    } finally {
      expirationJobRunning = false;
    }
  }, 60_000);
  reservationCleanupTimer.unref();
  notificationTimer = setInterval(async () => {
    if (notificationJobRunning) return;
    notificationJobRunning = true;
    try {
      await notificationService.processDue();
    } catch (error) {
      console.error("Email notification queue run failed.", { errorCode: error.code || "QUEUE_FAILURE" });
    } finally {
      notificationJobRunning = false;
    }
  }, 30_000);
  notificationTimer.unref();
}

startServer().catch((error) => {
  console.error("Unable to initialize the configured image storage directory.", {
    errorCode: error.code || "FILESYSTEM_FAILURE",
  });
  process.exitCode = 1;
});

function shutdown(signal) {
  console.info(`${signal} received; shutting down API.`);
  clearInterval(reservationCleanupTimer);
  clearInterval(notificationTimer);
  if (!server) return;
  server.close(async (error) => {
    try {
      await pool.end();
    } catch (poolError) {
      console.error("Failed to close PostgreSQL pool.", poolError.message);
      process.exitCode = 1;
    }

    if (error) {
      console.error("Failed to close HTTP server.", error.message);
      process.exitCode = 1;
    }
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));