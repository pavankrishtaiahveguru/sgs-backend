const { randomUUID } = require("node:crypto");
const env = require("../config/env").env;
const diagnosticsRepository = require("../repositories/delhiveryDiagnosticsRepository");

async function recordOperation(entry) {
  try {
    return await diagnosticsRepository.createOperation({
      ...entry,
      requestId: entry.requestId || randomUUID(),
      requestTimestamp: entry.requestTimestamp || new Date(),
      environment: entry.environment || env.delhiveryEnvironment || "unknown",
      sensitiveValues: entry.sensitiveValues || [],
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "delhivery_diagnostics_persistence_failed",
      operation: entry.operationName,
      errorCode: error.code || error.name || "DIAGNOSTICS_PERSISTENCE_ERROR",
    }));
    return null;
  }
}

module.exports = { recordOperation };
