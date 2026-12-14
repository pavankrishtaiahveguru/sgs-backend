const { createHash } = require("node:crypto");
const AppError = require("./appError");

function guestOrderTokenHash(accessToken) {
  if (typeof accessToken !== "string" || !/^[a-f\d]{64}$/i.test(accessToken)) {
    throw new AppError("A valid guest order access token is required.", 401);
  }
  return createHash("sha256").update(accessToken).digest("hex");
}

module.exports = guestOrderTokenHash;
