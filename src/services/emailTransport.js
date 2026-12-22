// Transactional email goes through the SAME nodemailer transporter and SMTP_*
// settings that already deliver OTP emails (config/smtp.js). Nothing here
// creates a second transporter. Tests inject a stub with setTransportForTests.
const { transporter, isConfigured } = require("../config/smtp");
const { env } = require("../config/env");

// Messages sent through the test stub, for assertions. Nothing leaves the process.
const captured = [];

let override = null;
function setTransportForTests(transport) {
  override = transport;
}
function useCaptureForTests() {
  override = async ({ to, subject, html, text }) => {
    captured.push({ to, subject, html, text, at: new Date() });
    return { messageId: `test-${captured.length}`, provider: "test" };
  };
}

async function send({ to, subject, html, text }) {
  if (override) return override({ to, subject, html, text });
  if (!isConfigured || !transporter) {
    const error = new Error("Email delivery is not configured.");
    error.code = "EMAIL_NOT_CONFIGURED";
    throw error;
  }
  const info = await transporter.sendMail({ from: env.smtpFrom, to, subject, html, text });
  return { messageId: info.messageId || null, provider: "smtp" };
}

function status() {
  return {
    enabled: true,
    provider: override ? "test" : isConfigured ? "smtp" : "none",
    configured: Boolean(override) || isConfigured,
    admin_notification_email_set: Boolean(env.adminNotificationEmail || env.adminEmail),
  };
}

module.exports = { send, status, captured, setTransportForTests, useCaptureForTests };
