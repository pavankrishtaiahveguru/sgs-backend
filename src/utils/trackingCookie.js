const { env } = require("../config/env");

const PREFIX = "sgs_track_";

// One cookie per verified order. Path "/api" so signing out can clear them.
const trackingCookieOptions = {
  httpOnly: true,
  secure: env.cookieSecure || env.nodeEnv === "production",
  sameSite: env.nodeEnv === "production" ? "none" : "lax",
  path: "/api",
};

const trackingCookieName = (orderId) => `${PREFIX}${orderId}`;

function clearTrackingCookies(request, response) {
  for (const name of Object.keys(request.cookies || {})) {
    if (name.startsWith(PREFIX)) response.clearCookie(name, trackingCookieOptions);
  }
}

module.exports = { trackingCookieOptions, trackingCookieName, clearTrackingCookies };
