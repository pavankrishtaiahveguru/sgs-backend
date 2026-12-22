const nodemailer = require("nodemailer");
const { env } = require("./env");

const isConfigured = Boolean(env.smtpHost && env.smtpPort && env.smtpFrom);

const transporter = isConfigured
  ? nodemailer.createTransport({
      host: env.smtpHost,
      port: env.smtpPort,
      secure: env.smtpPort === 465,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      auth:
        env.smtpUser && env.smtpPassword
          ? { user: env.smtpUser, pass: env.smtpPassword }
          : undefined,
    })
  : null;

module.exports = { transporter, isConfigured };