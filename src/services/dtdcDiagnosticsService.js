const { randomUUID } = require("node:crypto");
const repository = require("../repositories/dtdcDiagnosticsRepository");
const { env } = require("../config/env");

async function recordOperation(entry) {
  try {
    return await repository.createOperation({
      ...entry,
      requestId: entry.requestId || randomUUID(),
      environment: entry.environment || env.dtdcEnvironment || "unknown",
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "dtdc_diagnostics_persistence_failed",
      operation: entry.operationName,
      errorCode: error.code || error.name || "DIAGNOSTICS_PERSISTENCE_ERROR",
    }));
    return null;
  }
}

module.exports = { recordOperation };
