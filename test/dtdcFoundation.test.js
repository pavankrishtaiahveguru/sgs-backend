const assert = require("node:assert/strict");
const test = require("node:test");
const AppError = require("../src/utils/appError");
const {
  sanitizePayload,
} = require("../src/utils/delhiveryDiagnosticsSanitizer");
const {
  gramsToKilograms,
  validateProductWeight,
  calculateShipmentWeightGrams,
} = require("../src/services/dtdcWeightService");
const {
  parsePincodeResponse,
  normalizeBookingResponse,
  normalizeTrackingResponse,
  mapTrackingEvent,
  classifyBookingResponse,
  classifyCancellationResponse,
  canAttemptDtdcBooking,
  canAttemptDtdcCancellation,
  identifyUnknownBooking,
  normalizeTrackingMode,
} = require("../src/integrations/dtdc/dtdcMapper");
const {
  createDtdcClient,
  resetTrackingAuthCacheForTests,
} = require("../src/integrations/dtdc/dtdcClient");

test("converts grams to kilograms without inventing package weight", () => {
  assert.equal(gramsToKilograms(250), "0.25");
  assert.equal(gramsToKilograms(500), "0.5");
  assert.equal(gramsToKilograms(1000), "1");
  assert.equal(gramsToKilograms(1300), "1.3");
  assert.equal(gramsToKilograms(1500), "1.5");
  assert.throws(
    () => gramsToKilograms(null),
    (error) => error instanceof AppError && error.statusCode === 400,
  );
});

test("calculates multiple products and quantities from stored weights", () => {
  assert.equal(validateProductWeight("0.5", "kg"), 500);
  assert.equal(validateProductWeight(250, "g"), 250);
  assert.equal(validateProductWeight(null, null), null);
  assert.equal(
    calculateShipmentWeightGrams([
      { product_name: "A", weight: 500, weight_unit: "g", quantity: 2 },
      { product_name: "B", weight: 250, weight_unit: "g", quantity: 1 },
    ]),
    1250,
  );
});

test("rejects missing weight or invalid quantities", () => {
  assert.throws(
    () =>
      calculateShipmentWeightGrams([
        { product_name: "Missing", weight: null, weight_unit: null, quantity: 1 },
      ]),
    (error) => error instanceof AppError && error.statusCode === 400,
  );
  assert.throws(
    () =>
      calculateShipmentWeightGrams([
        { product_name: "Invalid", weight: 500, weight_unit: "g", quantity: 0 },
      ]),
    (error) => error instanceof AppError && error.statusCode === 400,
  );
});

test("does not infer pincode serviceability from HTTP structure alone", () => {
  assert.deepEqual(
    parsePincodeResponse({ ZIPCODE_RESP: { serviceable: true } }, "400001").serviceable,
    true,
  );
  assert.equal(
    parsePincodeResponse({ status: "ok" }, "400001").serviceable,
    false,
  );
});

test("requires success true and validates individual booking consignment results", () => {
  const accepted = normalizeBookingResponse({
    status: "success",
    success: true,
    consignments: [
      {
        success: true,
        reference_number: "REF-1",
        awb: "AWB-1",
        chargeable_weight: "1.25",
      },
    ],
  });
  assert.equal(accepted.consignments.length, 1);
  assert.equal(accepted.consignments[0].success, true);
  assert.equal(accepted.consignments[0].awb, "AWB-1");
  assert.equal(accepted.consignments[0].chargeable_weight, "1.25");

  const rejected = normalizeBookingResponse({
    consignments: [{ success: false, reference_number: null }],
  });
  assert.equal(rejected.consignments[0].success, false);
});

test("normalizes tracking data and maps provider events without fabricating timestamps", () => {
  const normalized = normalizeTrackingResponse({
    statusCode: "200",
    statusFlag: "S",
    status: "Success",
    trackHeader: {
      strShipmentNo: "AWB-1",
      strStatus: "Delivered",
    },
    trackDetails: [
      {
        strCode: "DL",
        strAction: "Delivered",
        strActionDate: "2026-12-14",
        strActionTime: "10:30:00",
        strRemarks: "Delivered to customer",
        strDestination: "Hyderabad",
      },
    ],
  });
  assert.equal(normalized.trackHeader.strShipmentNo, "AWB-1");
  const event = mapTrackingEvent(normalized.trackDetails[0], normalized.trackHeader);
  assert.equal(event.normalizedStatus, "DELIVERED");
  assert.equal(event.isException, false);
  assert.equal(event.location, "Hyderabad");
  assert.ok(event.fingerprint);
});

test("classifies HTTP 200 empty booking response as UNKNOWN", () => {
  const classification = classifyBookingResponse({});
  assert.equal(classification.outcome, "UNKNOWN");
});

test("classifies explicit booking rejection as FAILED", () => {
  const classification = classifyBookingResponse({
    success: false,
    status: "FAILED",
    consignments: [{ success: false, reference_number: null }],
  });
  assert.equal(classification.outcome, "FAILED");
});

test("DTDC's reference_number is the AWB; responses without it do not become booked", () => {
  // Documented response: the consignment number is `reference_number`.
  const documented = classifyBookingResponse({
    status: "OK",
    data: [{
      success: true,
      reference_number: "100008518801",
      customer_reference_number: "#100001",
      pieces: [{ reference_number: "100008518801001", product_code: "" }],
      barCodeData: "",
    }],
  });
  assert.equal(documented.outcome, "BOOKED");
  assert.equal(documented.normalized.consignments[0].awb, "100008518801");

  const missingReference = classifyBookingResponse({
    success: true,
    consignments: [{ success: true }],
  });
  assert.equal(missingReference.outcome, "UNKNOWN");

  const barcodeOnly = classifyBookingResponse({
    success: true,
    consignments: [{ success: true, barCodeData: "123456789" }],
  });
  assert.equal(barcodeOnly.outcome, "UNKNOWN");
  assert.equal(barcodeOnly.normalized.consignments[0].awb, null);
});

test("malformed booking JSON is marked provider-outcome-unknown", async () => {
  const client = createDtdcClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      arrayBuffer: async () => Buffer.from("{broken"),
    }),
  });
  await assert.rejects(
    () =>
      client.request({
        operationName: "SHIPMENT_BOOKING",
        url: new URL("https://example.test/booking"),
        jsonBody: {},
      }),
    (error) =>
      error instanceof AppError && error.providerOutcomeUnknown === true,
  );
});

test("booking timeout and network failure are unknown outcomes", async () => {
  const timeoutClient = createDtdcClient({
    fetchImpl: async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    },
  });
  await assert.rejects(
    () =>
      timeoutClient.request({
        operationName: "SHIPMENT_BOOKING",
        url: new URL("https://example.test/booking"),
      }),
    (error) =>
      error instanceof AppError &&
      error.providerOutcomeUnknown === true &&
      error.statusCode === 504,
  );

  const networkClient = createDtdcClient({
    fetchImpl: async () => {
      const error = new Error("reset");
      error.code = "ECONNRESET";
      throw error;
    },
  });
  await assert.rejects(
    () =>
      networkClient.request({
        operationName: "SHIPMENT_BOOKING",
        url: new URL("https://example.test/booking"),
      }),
    (error) =>
      error instanceof AppError &&
      error.providerOutcomeUnknown === true &&
      error.statusCode === 502,
  );
});

test("duplicate booking attempts are blocked unless a previous result is FAILED", () => {
  assert.equal(canAttemptDtdcBooking("FAILED"), true);
  assert.equal(canAttemptDtdcBooking("IN_PROGRESS"), false);
  assert.equal(canAttemptDtdcBooking("UNKNOWN"), false);
  assert.equal(canAttemptDtdcBooking("CREATED"), false);
});

test("process restart cannot retry a persisted UNKNOWN booking", () => {
  const statusAfterRestart = "UNKNOWN";
  assert.equal(canAttemptDtdcBooking(statusAfterRestart), false);
});

test("unknown booking reconciliation identifies only positive reference/AWB matches", () => {
  assert.deepEqual(
    identifyUnknownBooking(
      { strShipmentNo: "AWB-123456", strRefNo: "SGS-1" },
      "SGS-1",
    ),
    { awb: "AWB-123456", referenceNumber: "SGS-1" },
  );
  assert.equal(
    identifyUnknownBooking(
      { strShipmentNo: "AWB-123456", strRefNo: "OTHER-ORDER" },
      "SGS-1",
    ),
    null,
  );
  assert.equal(
    identifyUnknownBooking({ strRefNo: "SGS-1" }, "SGS-1"),
    null,
  );
});

test("cancellation classification distinguishes cancelled, rejected, partial, and unknown", () => {
  assert.equal(
    classifyCancellationResponse({
      success: true,
      successConsignments: [{ success: true, reference_number: "REF-1" }],
    }).outcome,
    "CANCELLED",
  );
  assert.equal(
    classifyCancellationResponse({
      success: false,
      successConsignments: [{ success: false, reference_number: "REF-1" }],
    }).outcome,
    "REJECTED",
  );
  assert.equal(
    classifyCancellationResponse({
      success: false,
      successConsignments: [
        { success: true, reference_number: "REF-1" },
        { success: false, reference_number: "REF-2" },
      ],
    }).outcome,
    "PARTIAL",
  );
  assert.equal(
    classifyCancellationResponse({ status: "pending" }).outcome,
    "UNKNOWN",
  );
});

test("duplicate cancellation attempts are blocked during unresolved states", () => {
  assert.equal(canAttemptDtdcCancellation("NOT_REQUESTED"), true);
  assert.equal(canAttemptDtdcCancellation("REQUESTED"), false);
  assert.equal(canAttemptDtdcCancellation("UNKNOWN"), false);
  assert.equal(canAttemptDtdcCancellation("PARTIAL"), false);
  assert.equal(canAttemptDtdcCancellation("CANCELLED"), false);
});

test("cancellation timeout is provider-outcome-unknown", async () => {
  const client = createDtdcClient({
    fetchImpl: async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    },
  });
  await assert.rejects(
    () =>
      client.request({
        operationName: "SHIPMENT_CANCELLATION",
        url: new URL("https://example.test/cancel"),
        jsonBody: { AWBNo: ["AWB-123456"] },
      }),
    (error) =>
      error instanceof AppError &&
      error.providerOutcomeUnknown === true &&
      error.statusCode === 504,
  );
});

test("tracking tokens are reused across separate client instances", async () => {
  resetTrackingAuthCacheForTests();
  let authCalls = 0;
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    username: "test-user",
    password: "test-password",
  };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    arrayBuffer: async () => {
      authCalls += 1;
      return Buffer.from(JSON.stringify({ token: "shared-token" }));
    },
  });
  const first = createDtdcClient({ fetchImpl, config });
  const second = createDtdcClient({ fetchImpl, config });
  const firstToken = await first.authenticateTracking();
  const secondToken = await second.authenticateTracking();
  assert.equal(firstToken, "shared-token");
  assert.equal(secondToken, "shared-token");
  assert.equal(authCalls, 1);
});

test("concurrent tracking authentication is performed once", async () => {
  resetTrackingAuthCacheForTests();
  let authCalls = 0;
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    username: "test-user",
    password: "test-password",
  };
  const fetchImpl = async () => {
    authCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      arrayBuffer: async () =>
        Buffer.from(JSON.stringify({ token: "concurrent-token" })),
    };
  };
  const first = createDtdcClient({ fetchImpl, config });
  const second = createDtdcClient({ fetchImpl, config });
  const [one, two] = await Promise.all([
    first.authenticateTracking(),
    second.authenticateTracking(),
  ]);
  assert.equal(one, "concurrent-token");
  assert.equal(two, "concurrent-token");
  assert.equal(authCalls, 1);
});

test("configured tracking token refresh expiry expires cached tokens", async () => {
  resetTrackingAuthCacheForTests();
  let authCalls = 0;
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    username: "test-user",
    password: "test-password",
    trackingTokenRefreshSeconds: 60,
  };
  const fetchImpl = async () => {
    authCalls += 1;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      arrayBuffer: async () =>
        Buffer.from(JSON.stringify({ token: `token-${authCalls}` })),
    };
  };
  const client = createDtdcClient({ fetchImpl, config });
  assert.equal(await client.authenticateTracking(), "token-1");
  const originalNow = Date.now;
  Date.now = () => originalNow() + 61_000;
  try {
    assert.equal(await client.authenticateTracking(), "token-2");
  } finally {
    Date.now = originalNow;
  }
});

test("tracking 401 is classified for reauthentication", async () => {
  const client = createDtdcClient({
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: new Headers({ "content-type": "application/json" }),
      arrayBuffer: async () =>
        Buffer.from(JSON.stringify({ message: "Unauthorized" })),
    }),
  });
  await assert.rejects(
    () =>
      client.request({
        operationName: "TRACKING_REFRESH",
        url: new URL("https://tracking.example.test/track"),
      }),
    (error) =>
      error instanceof AppError && error.authenticationFailure === true,
  );
});

test("static tracking token works without username/password credentials", async () => {
  resetTrackingAuthCacheForTests();
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    trackingToken: "static-only-token",
  };
  const client = createDtdcClient({
    config,
    fetchImpl: async () => {
      throw new Error("authentication endpoint should not be used");
    },
  });
  assert.equal(await client.authenticateTracking(), "static-only-token");
});

test("static token 401 without credentials returns clear configuration error", async () => {
  resetTrackingAuthCacheForTests();
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    trackingToken: "static-token",
  };
  const client = createDtdcClient({ config, fetchImpl: async () => ({}) });
  assert.equal(await client.authenticateTracking(), "static-token");
  client.invalidateTrackingToken();
  await assert.rejects(
    () => client.authenticateTracking({}, { forceCredentials: true }),
    (error) =>
      error instanceof AppError &&
      /username\/password reauthentication is not configured/i.test(error.message),
  );
});

test("static tracking token works initially and 401 falls back to credentials", async () => {
  resetTrackingAuthCacheForTests();
  let authCalls = 0;
  let trackingCalls = 0;
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    username: "test-user",
    password: "test-password",
    trackingToken: "static-token",
  };
  const client = createDtdcClient({
    config,
    fetchImpl: async (url) => {
      if (String(url).includes("/authenticate")) {
        authCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          arrayBuffer: async () =>
            Buffer.from(JSON.stringify({ token: "replacement-token" })),
        };
      }
      trackingCalls += 1;
      if (trackingCalls === 1) {
        return {
          ok: false,
          status: 401,
          headers: new Headers({ "content-type": "application/json" }),
          arrayBuffer: async () =>
            Buffer.from(JSON.stringify({ message: "Unauthorized" })),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        arrayBuffer: async () =>
          Buffer.from(JSON.stringify({ status: "Success", trackDetails: [] })),
      };
    },
  });

  assert.equal(await client.authenticateTracking(), "static-token");
  await assert.rejects(
    () =>
      client.request({
        operationName: "TRACKING_REFRESH",
        url: new URL("https://tracking.example.test/track"),
      }),
    (error) =>
      error instanceof AppError && error.authenticationFailure === true,
  );
  client.invalidateTrackingToken();
  const replacement = await client.authenticateTracking({}, { forceCredentials: true });
  assert.equal(replacement, "replacement-token");
  assert.equal(authCalls, 1);
  const response = await client.request({
    operationName: "TRACKING_REFRESH",
    url: new URL("https://tracking.example.test/track"),
  });
  assert.equal(response.status, 200);
  assert.equal(trackingCalls, 2);
});

test("static token reauthentication failure is an authentication error", async () => {
  resetTrackingAuthCacheForTests();
  let authCalls = 0;
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    username: "test-user",
    password: "test-password",
    trackingToken: "static-token",
  };
  const client = createDtdcClient({
    config,
    fetchImpl: async (url) => {
      if (String(url).includes("/authenticate")) {
        authCalls += 1;
        return {
          ok: false,
          status: 401,
          headers: new Headers({ "content-type": "application/json" }),
          arrayBuffer: async () =>
            Buffer.from(JSON.stringify({ message: "Invalid credentials" })),
        };
      }
      throw new Error("tracking endpoint should not be reached");
    },
  });

  assert.equal(await client.authenticateTracking(), "static-token");
  client.invalidateTrackingToken();
  await assert.rejects(
    () =>
      client.authenticateTracking({}, { forceCredentials: true }),
    (error) =>
      error instanceof AppError &&
      error.authenticationFailure === true &&
      authCalls === 1,
  );
});

test("second 401 cannot trigger another authentication retry", async () => {
  resetTrackingAuthCacheForTests();
  let authCalls = 0;
  let trackingCalls = 0;
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    username: "test-user",
    password: "test-password",
    trackingToken: "static-token",
  };
  const client = createDtdcClient({
    config,
    fetchImpl: async (url) => {
      if (String(url).includes("/authenticate")) {
        authCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          arrayBuffer: async () =>
            Buffer.from(JSON.stringify({ token: "replacement-token" })),
        };
      }
      trackingCalls += 1;
      return {
        ok: false,
        status: 401,
        headers: new Headers({ "content-type": "application/json" }),
        arrayBuffer: async () =>
          Buffer.from(JSON.stringify({ message: "Unauthorized" })),
      };
    },
  });

  assert.equal(await client.authenticateTracking(), "static-token");
  client.invalidateTrackingToken();
  const replacement = await client.authenticateTracking({}, { forceCredentials: true });
  assert.equal(replacement, "replacement-token");
  await assert.rejects(
    () =>
      client.request({
        operationName: "TRACKING_REFRESH",
        url: new URL("https://tracking.example.test/track"),
      }),
    (error) =>
      error instanceof AppError && error.authenticationFailure === true,
  );
  assert.equal(authCalls, 1);
  assert.equal(trackingCalls, 1);
});

test("concurrent 401 reauthentication shares credential authentication", async () => {
  resetTrackingAuthCacheForTests();
  let authCalls = 0;
  const config = {
    environment: "staging",
    trackingApiBaseUrl: "https://tracking.example.test",
    username: "test-user",
    password: "test-password",
    trackingToken: "static-token",
  };
  const fetchImpl = async (url) => {
    if (String(url).includes("/authenticate")) {
      authCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        arrayBuffer: async () =>
          Buffer.from(JSON.stringify({ token: "shared-replacement" })),
      };
    }
    throw new Error("unexpected");
  };
  const first = createDtdcClient({ fetchImpl, config });
  const second = createDtdcClient({ fetchImpl, config });
  first.invalidateTrackingToken();
  second.invalidateTrackingToken();
  const [one, two] = await Promise.all([
    first.authenticateTracking({}, { forceCredentials: true }),
    second.authenticateTracking({}, { forceCredentials: true }),
  ]);
  assert.equal(one, "shared-replacement");
  assert.equal(two, "shared-replacement");
  assert.equal(authCalls, 1);
});

test("normalizes AWB and reference tracking modes", () => {
  assert.deepEqual(
    normalizeTrackingMode("cnno", "AWB-123456"),
    { trkType: "cnno", strcnno: "AWB-123456" },
  );
  assert.deepEqual(
    normalizeTrackingMode("reference", "SGS-123"),
    { trkType: "reference", strcnno: "SGS-123" },
  );
  assert.throws(
    () => normalizeTrackingMode("reference", ""),
    /identifier/i,
  );
});

test("diagnostic payload masking redacts DTDC secrets and personal fields", () => {
  const sanitized = sanitizePayload(
    {
      api_key: "booking-secret",
      x_access_token: "tracking-secret",
      password: "login-secret",
      destination_details: {
        phone: "+919876543210",
        address_line_1: "12 Carrier Road",
      },
      awb: "AWB-123456",
    },
    ["booking-secret", "tracking-secret", "login-secret"],
  );
  const serialized = JSON.stringify(sanitized);
  assert.doesNotMatch(serialized, /booking-secret|tracking-secret|login-secret|9876543210|Carrier Road/);
});

test("DTDC booked/manifest scans do not advance to Shipped; pickup, transit and delivery do", () => {
  const map = (code, action) =>
    mapTrackingEvent({ strCode: code, strAction: action, strActionDate: "14122026", strActionTime: "1030" }, null);
  assert.equal(map("BKD", "Booked").normalizedStatus, null);
  assert.equal(map("", "Consignment Booked").normalizedStatus, null);
  assert.equal(map("", "Manifested").normalizedStatus, null);
  assert.equal(map("PCUP", "Picked Up").normalizedStatus, "SHIPPED");
  assert.equal(map("", "In Transit").normalizedStatus, "SHIPPED");
  assert.equal(map("OUTDLV", "Out For Delivery").normalizedStatus, "OUT_FOR_DELIVERY");
  assert.equal(map("DLV", "Delivered").normalizedStatus, "DELIVERED");
  for (const text of ["Not Delivered", "Undelivered", "Delivery Attempted", "RTO Initiated", "Returned to Origin"]) {
    const event = map("", text);
    assert.equal(event.normalizedStatus, null, text);
    assert.equal(event.isException, true, text);
  }
});
