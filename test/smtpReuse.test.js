// OTP and transactional email must share the one existing nodemailer transporter.
const assert = require("node:assert/strict");
const test = require("node:test");

process.env.SMTP_HOST = "smtp.invalid";
process.env.SMTP_PORT = "587";
process.env.SMTP_USER = "user";
process.env.SMTP_PASSWORD = "s3cret-pass";
process.env.SMTP_FROM = "Shringar <no-reply@example.test>";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "x".repeat(40);

const { transporter, isConfigured } = require("../src/config/smtp");
const emailService = require("../src/services/emailService");
const transport = require("../src/services/emailTransport");

test("OTP and transactional emails use the same transporter and SMTP_FROM", async () => {
  assert.ok(isConfigured && transporter);
  const sent = [];
  const original = transporter.sendMail;
  transporter.sendMail = async (message) => {
    sent.push(message);
    return { messageId: `<m${sent.length}@test>` };
  };
  try {
    await emailService.sendOtp("a@example.test", "123456");
    const result = await transport.send({ to: "b@example.test", subject: "S", html: "<p>h</p>", text: "t" });
    assert.equal(sent.length, 2);
    assert.equal(sent[0].from, process.env.SMTP_FROM);
    assert.equal(sent[1].from, process.env.SMTP_FROM);
    assert.match(sent[0].text, /123456/);
    assert.equal(sent[1].to, "b@example.test");
    assert.equal(result.provider, "smtp");
    assert.equal(transport.status().configured, true);
    assert.equal(JSON.stringify(transport.status()).includes("s3cret-pass"), false);
  } finally {
    transporter.sendMail = original;
  }
});

test("SMTP failures surface from the shared transporter without leaking credentials", async () => {
  const original = transporter.sendMail;
  transporter.sendMail = async () => {
    throw Object.assign(new Error("Invalid login"), { code: "EAUTH" });
  };
  try {
    await assert.rejects(transport.send({ to: "b@example.test", subject: "S", html: "h", text: "t" }), { code: "EAUTH" });
  } finally {
    transporter.sendMail = original;
  }
});
