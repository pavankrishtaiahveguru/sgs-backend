const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseDtdcTimestamp,
  classifyTrackingResponse,
  mapTrackingEvent,
} = require("../src/integrations/dtdc/dtdcMapper");
const {
  DEFAULT_BASE_URLS,
  getTrackingRequestPath,
  SUPPORTED_LABEL_CODES,
} = require("../src/integrations/dtdc/dtdcConfig");

test("parseDtdcTimestamp reads DDMMYYYY/HHMM as IST and rejects invalid dates", () => {
  assert.equal(parseDtdcTimestamp("28052025", "1943").toISOString(), "2025-05-28T14:13:00.000Z");
  assert.equal(parseDtdcTimestamp("31022025", "1000"), null);
  assert.equal(parseDtdcTimestamp("", ""), null);
});

test("classifyTrackingResponse rejects statusFlag false, FAILED and NO DATA FOUND", () => {
  assert.equal(classifyTrackingResponse({ statusFlag: false, status: "FAILED" }).ok, false);
  const nf = classifyTrackingResponse({ statusFlag: false, status: "FAILED", errorDetails: [{ value: "NO DATA FOUND" }] });
  assert.equal(nf.ok, false);
  assert.equal(
    classifyTrackingResponse({ statusFlag: true, status: "SUCCESS", trackHeader: { strShipmentNo: "X" } }).ok,
    true,
  );
});

test("tracking codes: Out For Delivery / Not Delivered are never DELIVERED", () => {
  const m = (code, action) => mapTrackingEvent({ strCode: code, strAction: action, strActionDate: "28052025", strActionTime: "1000" });
  assert.equal(m("OUTDLV", "Out For Delivery").normalizedStatus ?? m("OUTDLV", "Out For Delivery").normalized_status, "OUT_FOR_DELIVERY");
  assert.notEqual(m("NONDLV", "Not Delivered").normalizedStatus ?? m("NONDLV", "Not Delivered").normalized_status, "DELIVERED");
});

test("config defaults derive from the environment; tracking path differs; label codes", () => {
  assert.equal(DEFAULT_BASE_URLS.production.api, "https://pxapi.dtdc.in");
  assert.equal(DEFAULT_BASE_URLS.staging.api, "https://alphademodashboardapi.shipsy.io");
  assert.match(getTrackingRequestPath({ environment: "production" }), /^dtdc-api\/rest/);
  assert.match(getTrackingRequestPath({ environment: "staging" }), /^dtdc-tracking-api\//);
  assert.equal(SUPPORTED_LABEL_CODES.length, 9);
});
