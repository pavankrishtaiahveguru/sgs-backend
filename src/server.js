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
  // Production never creates the upload directory itself: it must already be
  // provisioned on persistent disk (see deploy/DEPLOYMENT.md).
  await storageService.verifyUploadStorage({
    requireExisting: env.nodeEnv === "production",
  });
  // HOST is optional. Set HOST=127.0.0.1 behind a local reverse proxy so the
  // API port is not reachable from the network.
  server = app.listen(env.port, process.env.HOST || undefined, () => {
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
  process.exit(1);
});

// Graceful shutdown: stop the timers, stop accepting connections, let running
// requests and the current background job finish, then close PostgreSQL. A
// deadline (below PM2's kill_timeout) guarantees the process exits.
const SHUTDOWN_DEADLINE_MS = 10_000;
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`${signal} received; shutting down API.`);
  clearInterval(reservationCleanupTimer);
  clearInterval(notificationTimer);
  const deadline = setTimeout(() => {
    console.error("Graceful shutdown timed out; exiting.");
    process.exit(1);
  }, SHUTDOWN_DEADLINE_MS);
  deadline.unref();

  const finish = async (serverError) => {
    // Wait (bounded by the deadline) for a queue or cleanup run already in flight.
    while (expirationJobRunning || notificationJobRunning) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    let failed = Boolean(serverError);
    if (serverError) console.error("Failed to close HTTP server.", serverError.message);
    try {
      await pool.end();
    } catch (poolError) {
      failed = true;
      console.error("Failed to close PostgreSQL pool.", poolError.message);
    }
    process.exit(failed ? 1 : 0);
  };

  if (!server) {
    finish();
    return;
  }
  server.close((error) => {
    finish(error);
  });
  server.closeIdleConnections?.();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
