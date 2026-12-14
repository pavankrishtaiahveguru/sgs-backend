const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const nodemailer = require("nodemailer");
const { env } = require("../src/config/env");

const originalSmtpSettings = {
  host: env.smtpHost,
  port: env.smtpPort,
  from: env.smtpFrom,
};
const sentMessages = [];
const originalCreateTransport = nodemailer.createTransport;
nodemailer.createTransport = () => ({
  sendMail: async (message) => {
    sentMessages.push(message);
  },
});
env.smtpHost = "smtp.test.invalid";
env.smtpPort = 587;
env.smtpFrom = "no-reply@test.invalid";
const emailService = require("../src/services/emailService");
nodemailer.createTransport = originalCreateTransport;

const authService = require("../src/services/authService");
const authController = require("../src/controllers/authController");
const pool = require("../src/config/database");
const otpRepository = require("../src/repositories/otpRepository");
const userRepository = require("../src/repositories/userRepository");

test("development OTP flow logs only on the backend and preserves verification security", async (t) => {
  const originalEnvironment = {
    nodeEnv: env.nodeEnv,
    devOtpEnabled: env.devOtpEnabled,
    jwtSecret: env.jwtSecret,
    jwtExpiresIn: env.jwtExpiresIn,
    smtpHost: env.smtpHost,
    smtpPort: env.smtpPort,
    smtpFrom: env.smtpFrom,
  };
  const originalConsoleInfo = console.info;
  const logs = [];

  try {
    await t.test("logs and skips SMTP only in enabled development mode", async () => {
      console.info = (message) => logs.push(message);
      env.nodeEnv = "development";
      env.devOtpEnabled = true;
      sentMessages.length = 0;

      await emailService.sendOtp("customer@test.invalid", "123456");

      assert.deepEqual(logs, ["[DEV OTP] SGS CUSTOMER EMAIL OTP: 123456"]);
      assert.equal(sentMessages.length, 0);

      env.devOtpEnabled = false;
      await emailService.sendOtp("customer@test.invalid", "234567");
      assert.equal(sentMessages.length, 1);
      assert.match(sentMessages[0].text, /234567/);
      assert.equal(logs.length, 1);

      env.nodeEnv = "production";
      env.devOtpEnabled = true;
      await emailService.sendOtp("customer@test.invalid", "345678");
      assert.equal(sentMessages.length, 2);
      assert.match(sentMessages[1].text, /345678/);
      assert.equal(logs.length, 1);
    });

    await t.test("persists a hash and never returns the generated OTP", async () => {
      const originalFindByEmail = userRepository.findByEmail;
      const originalCreate = otpRepository.create;
      const originalSendOtp = emailService.sendOtp;
      let savedRecord;
      let deliveredOtp;
      const startedAt = Date.now();

      userRepository.findByEmail = async () => ({ id: "customer-1", status: "active" });
      otpRepository.create = async (record) => {
        savedRecord = record;
      };
      emailService.sendOtp = async (_email, otp) => {
        deliveredOtp = otp;
      };

      try {
        env.nodeEnv = "development";
        env.devOtpEnabled = true;
        const result = await authService.requestOtp({
          email: "customer@test.invalid",
          purpose: "login",
        });

        assert.equal(result, undefined);
        assert.match(deliveredOtp, /^\d{6}$/);
        assert.equal(await bcrypt.compare(deliveredOtp, savedRecord.otpHash), true);
        assert.notEqual(savedRecord.otpHash, deliveredOtp);
        assert.ok(savedRecord.expiresAt.getTime() >= startedAt + 9 * 60 * 1000);
        assert.ok(savedRecord.expiresAt.getTime() <= Date.now() + 10 * 60 * 1000);
      } finally {
        userRepository.findByEmail = originalFindByEmail;
        otpRepository.create = originalCreate;
        emailService.sendOtp = originalSendOtp;
      }
    });

    await t.test("OTP endpoints never include a generated code in their response", async () => {
      const originalSignup = authService.signup;
      const originalRequestOtp = authService.requestOtp;
      authService.signup = async () => "456789";
      authService.requestOtp = async () => "567890";

      const invoke = (handler) =>
        new Promise((resolve, reject) => {
          let statusCode;
          const response = {
            status(code) {
              statusCode = code;
              return this;
            },
            json(body) {
              resolve({ statusCode, body });
              return this;
            },
          };
          handler({ body: {} }, response, reject);
        });

      try {
        for (const handler of [authController.signup, authController.sendOtp]) {
          const result = await invoke(handler);
          assert.equal(result.statusCode, 202);
          assert.deepEqual(result.body.data, {});
          assert.doesNotMatch(JSON.stringify(result.body), /\d{6}/);
        }
      } finally {
        authService.signup = originalSignup;
        authService.requestOtp = originalRequestOtp;
      }
    });

    await t.test("verification accepts the correct OTP and rejects invalid, expired, and exhausted codes", async (t) => {
      const originalConnect = pool.connect;
      const originalFindLatestPending = otpRepository.findLatestPending;
      const originalIncrementAttempts = otpRepository.incrementAttempts;
      const originalMarkVerified = otpRepository.markVerified;
      const originalFindByEmail = userRepository.findByEmail;
      const originalUpdateLastLogin = userRepository.updateLastLogin;
      const originalSecret = env.jwtSecret;
      const originalExpiresIn = env.jwtExpiresIn;
      const transactions = [];
      let record;
      let attemptsIncremented = 0;
      let recordMarkedVerified = false;
      const customer = { id: "customer-2", status: "active" };
      const client = {
        async query(query) {
          transactions.push(query);
          return { rows: [] };
        },
        release() {},
      };

      env.jwtSecret = "unit-test-only-jwt-secret-not-for-production";
      env.jwtExpiresIn = "1h";
      pool.connect = async () => client;
      otpRepository.findLatestPending = async () => record;
      otpRepository.incrementAttempts = async () => {
        attemptsIncremented += 1;
      };
      otpRepository.markVerified = async () => {
        recordMarkedVerified = true;
      };
      userRepository.findByEmail = async () => customer;
      userRepository.updateLastLogin = async () => customer;

      const setRecord = async ({ expiresAt, attemptCount = 0 } = {}) => {
        transactions.length = 0;
        attemptsIncremented = 0;
        recordMarkedVerified = false;
        record = {
          id: "otp-1",
          otp_hash: await bcrypt.hash("123456", 4),
          expires_at: expiresAt || new Date(Date.now() + 60_000),
          attempt_count: attemptCount,
        };
      };

      try {
        await t.test("accepts a correct code and commits verification", async () => {
          await setRecord();
          const result = await authService.verifyOtp({
            email: "customer@test.invalid",
            otp: "123456",
            purpose: "login",
          });

          assert.equal(result.user.id, customer.id);
          assert.equal(jwt.verify(result.token, env.jwtSecret).sub, customer.id);
          assert.deepEqual(transactions, ["BEGIN", "COMMIT"]);
          assert.equal(recordMarkedVerified, true);
        });

        await t.test("rejects an incorrect code and increments attempts", async () => {
          await setRecord();
          await assert.rejects(
            authService.verifyOtp({
              email: "customer@test.invalid",
              otp: "000000",
              purpose: "login",
            }),
            (error) => error.statusCode === 400,
          );
          assert.equal(attemptsIncremented, 1);
          assert.deepEqual(transactions, ["BEGIN", "COMMIT"]);
          assert.equal(recordMarkedVerified, false);
        });

        await t.test("rejects expired codes", async () => {
          await setRecord({ expiresAt: new Date(Date.now() - 1_000) });
          await assert.rejects(
            authService.verifyOtp({
              email: "customer@test.invalid",
              otp: "123456",
              purpose: "login",
            }),
            (error) => error.statusCode === 400,
          );
          assert.deepEqual(transactions, ["BEGIN", "ROLLBACK"]);
        });

        await t.test("rejects codes after the attempt limit", async () => {
          await setRecord({ attemptCount: 5 });
          await assert.rejects(
            authService.verifyOtp({
              email: "customer@test.invalid",
              otp: "123456",
              purpose: "login",
            }),
            (error) => error.statusCode === 429,
          );
          assert.deepEqual(transactions, ["BEGIN", "ROLLBACK"]);
        });
      } finally {
        pool.connect = originalConnect;
        otpRepository.findLatestPending = originalFindLatestPending;
        otpRepository.incrementAttempts = originalIncrementAttempts;
        otpRepository.markVerified = originalMarkVerified;
        userRepository.findByEmail = originalFindByEmail;
        userRepository.updateLastLogin = originalUpdateLastLogin;
        env.jwtSecret = originalSecret;
        env.jwtExpiresIn = originalExpiresIn;
      }
    });
  } finally {
    console.info = originalConsoleInfo;
    env.nodeEnv = originalEnvironment.nodeEnv;
    env.devOtpEnabled = originalEnvironment.devOtpEnabled;
    env.jwtSecret = originalEnvironment.jwtSecret;
    env.jwtExpiresIn = originalEnvironment.jwtExpiresIn;
    env.smtpHost = originalEnvironment.smtpHost;
    env.smtpPort = originalEnvironment.smtpPort;
    env.smtpFrom = originalEnvironment.smtpFrom;
  }
});
