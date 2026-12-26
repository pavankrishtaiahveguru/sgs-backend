// Track Order: prove control of the email on an order with a one-time code, then
// read that one order. Reuses the OTP table and sender used for sign-in.
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { env } = require("../config/env");
const pool = require("../config/database");
const AppError = require("../utils/appError");
const generateOtp = require("../utils/generateOtp");
const otpRepository = require("../repositories/otpRepository");
const userRepository = require("../repositories/userRepository");
const trackOrderRepository = require("../repositories/trackOrderRepository");
const orderTrackingRepository = require("../repositories/orderTrackingRepository");
const orderRepository = require("../repositories/orderRepository");
const emailService = require("./emailService");
const guestOrderTokenHash = require("../utils/guestOrderTokenHash");

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const OTP_HOURLY_LIMIT = 5;
const OTP_MAX_ATTEMPTS = 5;
const ACCESS_TTL_SECONDS = 30 * 60;
// Marks an OTP row as a tracking code, so it can never be used to sign in.
const OTP_SCOPE = "order_tracking";
// Compared against when nothing matches, so a miss costs about as much as a hit.
const DUMMY_HASH = bcrypt.hashSync("no-such-order", 10);
const INVALID_CODE = "That code is incorrect or has expired. Request a new one and try again.";
const NO_ACCESS = "Verify your order to view its tracking details.";

const lastTenDigits = (value) => String(value || "").replace(/\D/g, "").slice(-10);

// The order this number + contact pair proves nothing about yet, plus the only
// address a code may be sent to: the one already on the order.
async function matchOrder(orderNumber, contact) {
  const order = await trackOrderRepository.findForLookup(orderNumber);
  if (!order) return null;
  if (order.user_id && order.account_status !== "active") return null;
  const email = String(order.user_id ? order.account_email || "" : order.guest_email || "").toLowerCase();
  if (!email) return null;
  const matches = contact.includes("@")
    ? contact.toLowerCase() === email
    : lastTenDigits(contact).length === 10 &&
      lastTenDigits(contact) === lastTenDigits(order.user_id ? order.account_mobile : order.guest_mobile);
  return matches ? { id: order.id, email } : null;
}

// Always resolves the same way whether or not anything matched.
async function requestCode({ orderNumber, contact }) {
  const rawOtp = generateOtp();
  const otpHash = await bcrypt.hash(rawOtp, 10);
  const match = await matchOrder(orderNumber, contact);
  if (!match) return;
  const issued = await otpRepository.issue({
    email: match.email,
    otpHash,
    purpose: "login",
    payload: { scope: OTP_SCOPE, order_id: match.id },
    expiresAt: new Date(Date.now() + OTP_TTL_MS),
    cooldownMs: OTP_RESEND_COOLDOWN_MS,
    hourlyLimit: OTP_HOURLY_LIMIT,
  });
  // Reporting a cooldown or hourly cap would reveal that the details matched.
  if (issued.limited) return;
  // Not awaited: waiting for the provider would make a match measurably slower.
  emailService.sendOtp(match.email, rawOtp).catch(async (error) => {
    console.error("Order tracking code could not be sent.", { errorCode: error.code || "EMAIL_FAILURE" });
    await otpRepository.discard(issued.record.id).catch(() => {});
  });
}

async function verifyCode({ orderNumber, contact, otp }) {
  const match = await matchOrder(orderNumber, contact);
  if (!match) {
    await bcrypt.compare(otp, DUMMY_HASH);
    throw new AppError(INVALID_CODE, 400);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const record = await otpRepository.findLatestPending(match.email, "login", client);
    const usable =
      record &&
      record.payload?.scope === OTP_SCOPE &&
      record.payload.order_id === match.id &&
      new Date(record.expires_at).getTime() > Date.now() &&
      record.attempt_count < OTP_MAX_ATTEMPTS;
    const correct = await bcrypt.compare(otp, usable ? record.otp_hash : DUMMY_HASH);
    if (!usable || !correct) {
      if (usable) await otpRepository.incrementAttempts(record.id, client);
      await client.query("COMMIT");
      throw new AppError(INVALID_CODE, 400);
    }
    await otpRepository.markVerified(record.id, client);
    await otpRepository.invalidatePending(match.email, "login", client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return { orderId: match.id, accessToken: createAccessToken(match.id) };
}

// A separate key, so this token can never be accepted as a sign-in session.
const accessKey = () => `${env.jwtSecret}:order-tracking`;

function createAccessToken(orderId) {
  if (!env.jwtSecret) throw new AppError("Order tracking is not configured.", 503);
  return jwt.sign({ sub: orderId }, accessKey(), { expiresIn: ACCESS_TTL_SECONDS });
}

function verifiedByCode(orderId, token) {
  if (!token) return false;
  try {
    return jwt.verify(token, accessKey()).sub === orderId;
  } catch {
    return false;
  }
}

async function ownedByCustomer(orderId, sessionToken) {
  if (!sessionToken) return false;
  let session;
  try {
    session = jwt.verify(sessionToken, env.jwtSecret);
  } catch {
    return false;
  }
  if (session.type !== "customer") return false;
  const [user, order] = await Promise.all([
    userRepository.findById(session.sub),
    trackOrderRepository.findOwner(orderId),
  ]);
  return user?.status === "active" && order?.user_id === user.id;
}

// The browser that placed a guest order, using the existing guest token.
async function ownedByGuestBrowser(orderId, guestToken) {
  if (!/^[a-f\d]{64}$/i.test(guestToken || "")) return false;
  return Boolean(await orderRepository.getGuestOrderById(orderId, guestOrderTokenHash(guestToken)));
}

// One refusal for unknown, foreign and unverified orders alike.
async function getTrackedOrder(orderId, { trackingToken, sessionToken, guestToken }) {
  const allowed =
    verifiedByCode(orderId, trackingToken) ||
    (await ownedByCustomer(orderId, sessionToken)) ||
    (await ownedByGuestBrowser(orderId, guestToken));
  if (!allowed) throw new AppError(NO_ACCESS, 401);
  const [summary, tracking] = await Promise.all([
    trackOrderRepository.findSummary(orderId),
    orderTrackingRepository.getTrackingDetails(orderId),
  ]);
  if (!summary) throw new AppError(NO_ACCESS, 401);
  const shipment = tracking.shipment && {
    provider: tracking.shipment.provider,
    service_name: tracking.shipment.service_name,
    awb: tracking.shipment.awb,
    tracking_url: tracking.shipment.tracking_url,
    creation_status: tracking.shipment.creation_status,
    shipment_created_at: tracking.shipment.shipment_created_at,
    latest_status: tracking.shipment.latest_status,
    latest_status_type: tracking.shipment.latest_status_type,
    latest_location: tracking.shipment.latest_location,
    latest_event_timestamp: tracking.shipment.latest_event_timestamp,
    latest_exception_message: tracking.shipment.latest_exception_message,
  };
  return {
    ...summary,
    shipment,
    timeline: tracking.timeline,
    tracking_events: tracking.tracking_events,
  };
}

module.exports = { OTP_SCOPE, ACCESS_TTL_SECONDS, requestCode, verifyCode, getTrackedOrder };
