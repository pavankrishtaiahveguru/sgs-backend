const AppError = require("../utils/appError");
const { env } = require("../config/env");
const { sanitizeErrorText } = require("../utils/delhiveryDiagnosticsSanitizer");
const maintenanceRepository = require("../repositories/maintenanceRepository");

const DEFAULTS = Object.freeze({
  is_enabled: false,
  heading: "We'll be right back",
  message: "Our website is undergoing scheduled maintenance. Thank you for your patience.",
  reopening_message: null,
});

const MIGRATION_MISSING = "MAINTENANCE_MIGRATION_MISSING";
const MIGRATION_FILES = {
  "054": "054_maintenance_mode.sql",
  "055": "055_maintenance_audit_previous_values.sql",
};

// Which migration is missing, judged from the PostgreSQL error:
//   42P01 undefined_table  on a maintenance_* table -> 054
//   42703 undefined_column on a previous_* column   -> 055
function missingMigration(error) {
  const message = String(error?.message || "");
  if (error?.code === "42P01" && /maintenance_/.test(message)) return "054";
  if (error?.code === "42703" && /previous_(heading|message|reopening_message)/.test(message)) return "055";
  return null;
}

function logDatabaseProblem(event, error, extra = {}) {
  console.error(JSON.stringify({
    event,
    code: error?.code || error?.name || "ERROR",
    // Sanitised: the connection string and secrets can never reach the log.
    detail: sanitizeErrorText(error?.message, [env.databaseUrl, env.jwtSecret])?.slice(0, 300) || null,
    ...extra,
  }));
}

function migrationError(migration) {
  return new AppError(
    `Maintenance Mode migration not applied. Run migration ${migration} before using this feature.`,
    503,
    [{ code: MIGRATION_MISSING, migration, file: MIGRATION_FILES[migration] }],
  );
}

// The log line for a missing migration is throttled: the storefront guard calls
// this on every request and must not flood the log while the migration is pending.
let lastMissingLogAt = 0;
function logMissingMigration(error, migration) {
  const now = Date.now();
  if (now - lastMissingLogAt < 60_000) return;
  lastMissingLogAt = now;
  logDatabaseProblem("maintenance_migration_missing", error, { migration });
}
function resetMissingMigrationLogThrottle() {
  lastMissingLogAt = 0;
}

// STRICT read, used by the admin screens: a missing migration is an error, never
// "maintenance is OFF". Other database errors propagate (and are logged by the
// API error handler).
async function readSettingsStrict() {
  try {
    const row = await maintenanceRepository.getSettings();
    return row ? { ...row } : { ...DEFAULTS, updated_at: null, updated_by: null };
  } catch (error) {
    const migration = missingMigration(error);
    if (migration) {
      logMissingMigration(error, migration);
      throw migrationError(migration);
    }
    throw error;
  }
}

// LENIENT read, used by the public endpoint and the storefront guard. Until 054 is
// applied the storefront must keep working, so a missing table reads as OFF there
// (and is logged). This is a storefront safety net only: admins never see it as a
// setting (see readSettingsStrict).
async function readSettings() {
  try {
    return await readSettingsStrict();
  } catch (error) {
    if (error?.errors?.[0]?.code === MIGRATION_MISSING) {
      return { ...DEFAULTS, updated_at: null, updated_by: null, migration_missing: true };
    }
    throw error;
  }
}

// What customers may see: no admin identity, no audit data.
function publicView(settings) {
  return {
    enabled: Boolean(settings.is_enabled),
    heading: settings.heading,
    message: settings.message,
    reopening_message: settings.reopening_message || null,
  };
}

async function getPublic() {
  return publicView(await readSettings());
}

async function getAdmin() {
  const settings = await readSettingsStrict();
  let history = [];
  let historyError = false;
  try {
    history = await maintenanceRepository.listAudit(10);
  } catch (error) {
    const migration = missingMigration(error);
    if (migration) {
      logMissingMigration(error, migration);
      throw migrationError(migration);
    }
    logDatabaseProblem("maintenance_audit_read_failed", error);
    historyError = true;
  }
  return {
    is_enabled: Boolean(settings.is_enabled),
    heading: settings.heading,
    message: settings.message,
    reopening_message: settings.reopening_message || null,
    updated_at: settings.updated_at,
    history,
    history_error: historyError,
  };
}

async function save(input, admin) {
  // Refuse to save until both migrations exist (never half-write).
  await readSettingsStrict();
  let result;
  try {
    result = await maintenanceRepository.saveSettings(
      {
        is_enabled: input.is_enabled,
        heading: input.heading,
        message: input.message,
        reopening_message: input.reopening_message || null,
      },
      admin,
    );
  } catch (error) {
    const migration = missingMigration(error);
    if (migration) {
      logMissingMigration(error, migration);
      throw migrationError(migration);
    }
    throw error;
  }
  return { ...(await getAdmin()), changed: result.changed };
}

module.exports = {
  DEFAULTS,
  MIGRATION_MISSING,
  readSettings,
  readSettingsStrict,
  getPublic,
  getPublicView: publicView,
  getAdmin,
  save,
  resetMissingMigrationLogThrottle,
};
