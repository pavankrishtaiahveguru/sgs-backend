// Vercel serverless entrypoint. Exports the Express app as the request handler.
// If the application fails to load (bad import, missing module, config error),
// the function still answers with a structured 503 instead of crashing with
// FUNCTION_INVOCATION_FAILED. The full error goes to the Vercel function logs
// only; the public response carries just a non-sensitive error code.
let handler;

try {
  require("../src/config/env").validateDelhiveryEnvironment();
  handler = require("../src/app");
} catch (error) {
  console.error("SGS API failed to load.", error && error.stack ? error.stack : error);
  const errorCode = (error && error.code) || (error && error.name) || "STARTUP_ERROR";
  handler = (request, response) => {
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end(
      JSON.stringify({
        success: false,
        status: "startup_failed",
        message: "The API failed to start. Check the Vercel function logs.",
        errorCode: String(errorCode).slice(0, 64),
      }),
    );
  };
}

module.exports = handler;
