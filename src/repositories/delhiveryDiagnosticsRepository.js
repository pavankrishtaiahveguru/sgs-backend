const pool = require("../config/database");
const { env } = require("../config/env");
const {
  sanitizePayload,
  sanitizeErrorText,
} = require("../utils/delhiveryDiagnosticsSanitizer");

async function deleteExpiredOperations() {
  await pool.query(
    `DELETE FROM delhivery_api_operations
     WHERE created_at < NOW() - ($1::INTEGER * INTERVAL '1 day')`,
    [env.delhiveryDiagnosticsRetentionDays],
  );
}

async function createOperation(entry) {
  await deleteExpiredOperations();
  const { rows } = await pool.query(
    `INSERT INTO delhivery_api_operations (
       operation_name, request_id, request_timestamp, order_id, order_number,
       http_method, endpoint_path, environment, request_payload_sanitized,
       response_payload_sanitized, http_status, success, error_code,
       error_message, duration_ms
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING id, created_at`,
    [
      entry.operationName,
      entry.requestId,
      entry.requestTimestamp || new Date(),
      entry.orderId || null,
      entry.orderNumber || null,
      entry.httpMethod || null,
      entry.endpointPath || null,
      entry.environment || "unknown",
      JSON.stringify(sanitizePayload(entry.requestPayload, entry.sensitiveValues)),
      JSON.stringify(sanitizePayload(entry.responsePayload, entry.sensitiveValues)),
      Number.isInteger(entry.httpStatus) ? entry.httpStatus : null,
      Boolean(entry.success),
      sanitizeErrorText(entry.errorCode, entry.sensitiveValues)?.slice(0, 120) || null,
      sanitizeErrorText(entry.errorMessage, entry.sensitiveValues),
      Math.max(0, Math.round(Number(entry.durationMs) || 0)),
    ],
  );
  return rows[0] || null;
}

function buildOperationFilters(filters) {
  const conditions = [];
  const values = [];
  const add = (condition, value) => {
    values.push(value);
    conditions.push(condition.replace("?", `$${values.length}`));
  };
  if (filters.orderNumber) {
    add("order_number ILIKE ?", `%${filters.orderNumber}%`);
  }
  if (filters.operation) {
    add("operation_name = ?", filters.operation);
  }
  if (filters.success !== undefined) {
    add("success = ?", filters.success);
  }
  return {
    where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
    values,
  };
}

async function listOperations(filters = {}) {
  await deleteExpiredOperations();
  const { where, values } = buildOperationFilters(filters);
  const limit = Math.min(100, Math.max(1, Number(filters.limit) || 25));
  const page = Math.max(1, Number(filters.page) || 1);
  const offset = (page - 1) * limit;
  const countResult = await pool.query(
    `SELECT COUNT(*)::INTEGER AS total
     FROM delhivery_api_operations ${where}`,
    values,
  );
  const result = await pool.query(
    `SELECT id, operation_name, request_id, order_id, order_number,
            request_timestamp, http_method, endpoint_path, environment,
            http_status, success,
            error_code, error_message, duration_ms, created_at
     FROM delhivery_api_operations
     ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, offset],
  );
  return {
    operations: result.rows,
    pagination: { page, limit, total: countResult.rows[0]?.total || 0 },
  };
}

async function getOperationById(id) {
  await deleteExpiredOperations();
  const { rows } = await pool.query(
    `SELECT id, operation_name, request_id, order_id, order_number,
            request_timestamp, http_method, endpoint_path, environment,
            request_payload_sanitized, response_payload_sanitized,
            http_status, success, error_code, error_message,
            duration_ms, created_at
     FROM delhivery_api_operations
     WHERE id = $1
     LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

module.exports = { createOperation, listOperations, getOperationById };
