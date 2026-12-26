const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const pool = require("../config/database");
const { env } = require("../config/env");
const { razorpay, isConfigured } = require("../config/razorpay");
const AppError = require("../utils/appError");
const guestOrderTokenHash = require("../utils/guestOrderTokenHash");
const orderRepository = require("../repositories/orderRepository");
const orderTrackingRepository = require("../repositories/orderTrackingRepository");
const { quoteDtdcServices } = require("./dtdcAdapter");
const { isValidServiceTypeId } = require("../integrations/dtdc/dtdcConfig");
const {
  resolveUnitShipping,
  calculatePackage,
  chargeableWeight,
} = require("./packageCalculationService");
const { quoteDelhivery } = require("./delhiveryQuoteService");

const DELIVERY_SERVICE_CODES = Object.freeze([
  "DELHIVERY_SURFACE",
  "DTDC_STANDARD",
  "RAPIDO_LOCAL",
]);
const CHECKOUT_QUOTE_TTL_MS = 5 * 60 * 1000;

function rupeesToPaise(value) {
  return Math.round(Number(value) * 100);
}

function paiseToRupees(value) {
  return (value / 100).toFixed(2);
}

function quoteMatchesPendingOrder(quote, order) {
  const amountsMatch = [
    [quote.subtotal, order.subtotal],
    [quote.discount, order.discount],
    [quote.shipping, order.shipping_amount],
    [quote.tax, order.tax_amount],
    [quote.total, order.total_amount],
  ].every(
    ([quotedAmount, orderAmount]) =>
      Number.isFinite(Number(quotedAmount)) &&
      Number.isFinite(Number(orderAmount)) &&
      rupeesToPaise(quotedAmount) === rupeesToPaise(orderAmount),
  );
  const quotedWeight =
    quote.shipmentWeightGrams === null
      ? null
      : Number(quote.shipmentWeightGrams);
  const orderWeight =
    order.package_weight_grams === null ||
    order.package_weight_grams === undefined
      ? null
      : Number(order.package_weight_grams);

  return (
    amountsMatch &&
    quote.shippingService === order.shipping_service &&
    quote.shippingCarrier === order.shipping_carrier &&
    quote.shippingServiceName === order.shipping_service_name &&
    quote.deliveryMethod === order.delivery_method &&
    quotedWeight === orderWeight
  );
}

function signaturesMatch(actual, expected) {
  if (
    typeof actual !== "string" ||
    !/^[a-f\d]{64}$/i.test(actual) ||
    !/^[a-f\d]{64}$/i.test(expected)
  ) {
    return false;
  }
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function assertCapturedPayment(gatewayPayment, razorpayOrderId, razorpayPaymentId) {
  if (
    gatewayPayment.id !== razorpayPaymentId ||
    gatewayPayment.order_id !== razorpayOrderId ||
    !Number.isInteger(gatewayPayment.amount) ||
    typeof gatewayPayment.currency !== "string"
  ) {
    throw new AppError("Razorpay payment does not match the payment attempt.", 400);
  }
  if (gatewayPayment.status !== "captured") {
    throw new AppError("Razorpay has not captured this payment yet.", 409);
  }
}

function paymentAmountMatchesOrder(gatewayAmount, gatewayCurrency, payment) {
  const expectedOrderAmount = rupeesToPaise(payment.total_amount);
  const expectedAttemptAmount = rupeesToPaise(payment.amount);
  return (
    Number.isInteger(gatewayAmount) &&
    gatewayAmount === expectedOrderAmount &&
    gatewayAmount === expectedAttemptAmount &&
    gatewayCurrency === "INR" &&
    gatewayCurrency === payment.currency
  );
}

function checkoutFingerprint(input) {
  if (!input || !Array.isArray(input.items) || input.items.length === 0) {
    throw new AppError("Your cart is empty.", 400);
  }
  if (input.items.length > 100) {
    throw new AppError("Too many cart items.", 400);
  }
  if (!input.items.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    throw new AppError("Invalid cart item.", 400);
  }
  const items = input.items
    .map((item) => ({
      slug: String(item.slug).trim().toLowerCase(),
      variant: item.variant ? String(item.variant).trim() : null,
      variant_id: item.variant_id ? String(item.variant_id).trim().toLowerCase() : null,
      quantity: item.quantity,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const address = input.address_id
    ? { id: String(input.address_id) }
    : {
        recipient_name: String(input.address?.recipient_name || "").trim(),
        mobile: String(input.address?.mobile || "").trim(),
        address_line_1: String(input.address?.address_line_1 || "").trim(),
        address_line_2: String(input.address?.address_line_2 || "").trim(),
        city: String(input.address?.city || "").trim(),
        state: String(input.address?.state || "").trim(),
        postal_code: String(input.address?.postal_code || "").trim(),
        country: String(input.address?.country || "India").trim(),
      };
  const fingerprintInput = {
    items,
    address,
    coupon: String(input.coupon_code || "").trim().toUpperCase(),
  };
  if (typeof input.delivery_service === "string") {
    fingerprintInput.delivery_service = input.delivery_service;
  }
  return createHash("sha256").update(JSON.stringify(fingerprintInput)).digest("hex");
}

function orderResponse(order, payment, quote = {}) {
  return {
    order: {
      id: order.id,
      order_number: order.order_number,
      created_at: order.created_at,
      subtotal: quote.subtotal ?? order.subtotal,
      discount: quote.discount ?? order.discount,
      shipping: quote.shipping ?? order.shipping_amount,
      tax: quote.tax ?? order.tax_amount,
      total: quote.total ?? order.total_amount,
    },
    razorpay: {
      keyId: env.razorpayKeyId,
      orderId: payment.razorpay_order_id,
      amount: rupeesToPaise(order.total_amount ?? quote.total),
      currency: payment.currency,
    },
  };
}

async function resolveAddress(userId, input, client) {
  const suppliedPincode =
    input.delivery_pincode ||
    input.postal_code ||
    input.address?.postal_code ||
    "";
  if (input.address_id) {
    const address = await orderRepository.getAddressById(input.address_id, userId, client);
    if (!address) throw new AppError("The selected address was not found.", 404);
    if (suppliedPincode && suppliedPincode !== address.postal_code) {
      throw new AppError("Delivery pincode does not match the selected address.", 400);
    }
    return {
      label: address.label,
      recipient_name: address.recipient_name,
      mobile: address.mobile,
      address_line_1: address.address_line_1,
      address_line_2: address.address_line_2,
      city: address.city,
      state: address.state,
      postal_code: address.postal_code,
      country: address.country,
    };
  }
  if (!input.address) {
    if (!suppliedPincode) {
      throw new AppError("A delivery pincode is required.", 400);
    }
    return { postal_code: suppliedPincode, country: "India" };
  }
  const address = input.address;
  if (!address.recipient_name || !address.mobile) {
    throw new AppError("Full name and phone number are required.", 400);
  }
  if (
    suppliedPincode &&
    address.postal_code &&
    suppliedPincode !== address.postal_code
  ) {
    throw new AppError("Delivery pincode does not match the address.", 400);
  }
  return {
    ...address,
    postal_code: suppliedPincode || address.postal_code,
  };
}

// Looks up the Delhivery rate before order creation opens its transaction, so
// no carrier request runs while locks are held. Failures are left for
// buildQuote to report inside the transaction.
async function prepareDelhiveryQuote(userId, input) {
  try {
    const address = await resolveAddress(userId, input, pool);
    const packageLines = [];
    for (const cartItem of input.items.slice(0, 100)) {
      const product = await orderRepository.getProductForCheckout(
        cartItem.slug,
        cartItem.variant || null,
        pool,
        cartItem.variant_id || null,
        null,
      );
      if (!product) return null;
      packageLines.push({
        name: product.name,
        quantity: cartItem.quantity,
        shipping: resolveUnitShipping(product),
      });
    }
    const delhiveryWeight = chargeableWeight(
      calculatePackage(packageLines),
      "DELHIVERY",
    );
    if (!delhiveryWeight.available) return null;
    const totalWeightGrams = delhiveryWeight.chargeableGrams;
    const result = await quoteDelhivery({
      destinationPincode: address.postal_code,
      totalWeightGrams,
    });
    return { destinationPincode: address.postal_code, totalWeightGrams, result };
  } catch {
    return null;
  }
}

async function buildQuote(
  userId,
  input,
  client = pool,
  { requireDeliveryService = false, preparedDelhiveryQuote } = {},
) {
  if (!input || !Array.isArray(input.items) || input.items.length === 0) {
    throw new AppError("Your cart is empty.", 400);
  }
  if (input.items.length > 100) {
    throw new AppError("Too many cart items.", 400);
  }
  if (!input.items.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    throw new AppError("Invalid cart item.", 400);
  }
  const requestedDeliveryService = input.delivery_service ?? null;
  if (
    requestedDeliveryService !== null &&
    !DELIVERY_SERVICE_CODES.includes(requestedDeliveryService)
  ) {
    throw new AppError("Select a supported delivery service.", 400);
  }
  if (requireDeliveryService && !requestedDeliveryService) {
    throw new AppError("Select an available delivery service before placing your order.", 400);
  }

  const address = await resolveAddress(userId, input, client);
  if (!/^\d{6}$/.test(address.postal_code || "")) {
    throw new AppError("Enter a valid 6-digit delivery pincode.", 400);
  }

  const fingerprint = checkoutFingerprint(input);
  const legacyFingerprint = requestedDeliveryService
    ? checkoutFingerprint({ ...input, delivery_service: undefined })
    : fingerprint;
  let excludeReservationOrderId = userId
    ? await orderRepository.getPendingOrderIdForFingerprint(
        userId,
        fingerprint,
        client,
      )
    : input.guest_access_token
      ? await orderRepository.getPendingGuestOrderId(
          guestOrderTokenHash(input.guest_access_token),
          client,
        )
      : null;
  if (userId && !excludeReservationOrderId && legacyFingerprint !== fingerprint) {
    excludeReservationOrderId =
      await orderRepository.getPendingOrderIdForFingerprint(
        userId,
        legacyFingerprint,
        client,
      );
  }
  const resolvedItems = [];
  const stockErrors = [];
  const rapidoMissingPrices = [];
  const missingWeightProducts = [];
  let rapidoShippingPaise = 0;
  for (const cartItem of input.items) {
    if (!cartItem.slug) throw new AppError("Invalid cart product.", 400);
    if (!Number.isInteger(cartItem.quantity) || cartItem.quantity < 1) {
      throw new AppError("Invalid cart quantity.", 400);
    }
    const variantId = cartItem.variant_id || null;
    if (variantId && !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(variantId)) {
      throw new AppError("Invalid product variant.", 400);
    }
    const product = await orderRepository.getProductForCheckout(
      cartItem.slug,
      cartItem.variant || null,
      client,
      variantId,
      excludeReservationOrderId,
    );
    if (!product) {
      stockErrors.push({
        field: "items",
        code: "PRODUCT_UNAVAILABLE",
        product_slug: cartItem.slug,
        product_name: null,
        variant_id: cartItem.variant_id || null,
        variant_name: cartItem.variant || null,
        requested_quantity: cartItem.quantity,
        available_quantity: 0,
        message: "This product is no longer available.",
      });
      continue;
    }
    if (product.active === false) {
      stockErrors.push({
        field: "items",
        code: "PRODUCT_UNAVAILABLE",
        product_id: product.id,
        product_slug: product.slug || cartItem.slug,
        product_name: product.name,
        variant_id: cartItem.variant_id || null,
        variant_name: cartItem.variant || null,
        requested_quantity: cartItem.quantity,
        available_quantity: 0,
        message: "This product is no longer available.",
      });
      continue;
    }
    if (!variantId && !cartItem.variant && product.has_variants) {
      stockErrors.push({
        field: "items",
        code: "VARIANT_REQUIRED",
        product_id: product.id,
        product_slug: product.slug || cartItem.slug,
        product_name: product.name,
        variant_id: null,
        variant_name: null,
        requested_quantity: cartItem.quantity,
        available_quantity: 0,
        message: `Select a variant for ${product.name}.`,
      });
      continue;
    }
    if ((cartItem.variant || variantId) && !product.variant_id) {
      stockErrors.push({
        field: "items",
        code: "VARIANT_UNAVAILABLE",
        product_id: product.id,
        product_slug: product.slug || cartItem.slug,
        product_name: product.name,
        variant_id: variantId,
        variant_name: cartItem.variant || null,
        requested_quantity: cartItem.quantity,
        available_quantity: 0,
        message: "This selected variant is no longer available.",
      });
      continue;
    }
    if (product.variant_id && !product.variant_active) {
      stockErrors.push({
        field: "items",
        code: "VARIANT_UNAVAILABLE",
        product_id: product.id,
        product_slug: product.slug || cartItem.slug,
        product_name: product.name,
        variant_id: product.variant_id,
        variant_name: product.variant_name || cartItem.variant || null,
        requested_quantity: cartItem.quantity,
        available_quantity: 0,
        message: "This selected variant is no longer available.",
      });
      continue;
    }
    const stock = product.variant_id
      ? product.variant_available_stock ?? product.variant_stock
      : product.available_stock ?? product.stock;
    const availableQuantity = Number.isFinite(Number(stock))
      ? Math.max(Number(stock), 0)
      : 0;
    if (availableQuantity < cartItem.quantity) {
      stockErrors.push({
        field: "items",
        code: availableQuantity === 0 ? "OUT_OF_STOCK" : "INSUFFICIENT_STOCK",
        product_id: product.id,
        product_slug: product.slug || cartItem.slug,
        product_name: product.name,
        variant_id: product.variant_id || null,
        variant_name: product.variant_name || cartItem.variant || null,
        requested_quantity: cartItem.quantity,
        available_quantity: availableQuantity,
        message:
          availableQuantity === 0
            ? `${product.name} is out of stock.`
            : `Only ${availableQuantity} of ${product.name} are available.`,
      });
      continue;
    }
    const unitPrice = product.variant_id
      ? (product.variant_price ?? product.price)
      : product.price;
    const unitPricePaise = rupeesToPaise(unitPrice);
    if (
      product.rapido_local_delivery_price === null ||
      product.rapido_local_delivery_price === undefined
    ) {
      rapidoMissingPrices.push(product.name);
    } else {
      const rapidoUnitPricePaise = rupeesToPaise(
        product.rapido_local_delivery_price,
      );
      const rapidoLinePricePaise = rapidoUnitPricePaise * cartItem.quantity;
      if (
        !Number.isSafeInteger(rapidoUnitPricePaise) ||
        !Number.isSafeInteger(rapidoLinePricePaise) ||
        !Number.isSafeInteger(rapidoShippingPaise + rapidoLinePricePaise)
      ) {
        throw new AppError("Rapido delivery price exceeds the supported amount.", 400);
      }
      rapidoShippingPaise += rapidoLinePricePaise;
    }
    const shippingUnit = resolveUnitShipping(product);
    const shipmentWeightGrams =
      shippingUnit.weightGrams === null
        ? null
        : shippingUnit.weightGrams * cartItem.quantity;
    if (shipmentWeightGrams === null) missingWeightProducts.push(product.name);
    resolvedItems.push({
      productId: product.id,
      variantId: product.variant_id || null,
      categoryId: product.category_id || null,
      subcategoryId: product.subcategory_id || null,
      name: product.name,
      variantName: product.variant_name || product.size || cartItem.variant || null,
      sku: product.variant_sku || product.sku,
      quantity: cartItem.quantity,
      unitPrice: paiseToRupees(unitPricePaise),
      lineTotal: paiseToRupees(unitPricePaise * cartItem.quantity),
      unitPricePaise,
      lineTotalPaise: unitPricePaise * cartItem.quantity,
      shipmentWeightGrams,
      shippingUnit,
    });
  }
  if (stockErrors.length > 0) {
    throw new AppError(
      "One or more cart items are unavailable or have insufficient stock.",
      409,
      stockErrors,
    );
  }

  const subtotalPaise = resolvedItems.reduce(
    (total, item) => total + item.lineTotalPaise,
    0,
  );
  let discountPaise = 0;
  let coupon = null;
  if (input.coupon_code) {
    coupon = await orderRepository.getCoupon(input.coupon_code, client);
    if (!coupon) throw new AppError("Invalid or expired coupon.", 400);
    if (subtotalPaise < rupeesToPaise(coupon.minimum_order_amount)) {
      throw new AppError("The coupon minimum order amount has not been reached.", 400);
    }
    if (
      coupon.maximum_order_amount !== null &&
      coupon.maximum_order_amount !== undefined &&
      subtotalPaise > rupeesToPaise(coupon.maximum_order_amount)
    ) {
      throw new AppError("The coupon is not valid for an order of this size.", 400);
    }
    const usageCounts = await orderRepository.getCouponUsageCounts(
      coupon.id,
      userId,
      client,
      input.guest?.mobile || null,
    );
    if (usageCounts.customer_count >= coupon.per_customer_limit) {
      throw new AppError("You have already used this coupon.", 409);
    }
    if (
      coupon.usage_limit !== null &&
      coupon.usage_limit <= usageCounts.total_count
    ) {
      throw new AppError("This coupon has reached its usage limit.", 409);
    }
    if (coupon.first_order_only && typeof orderRepository.getFirstOrderCount === "function") {
      const firstOrderCount = await orderRepository.getFirstOrderCount(
        userId,
        input.guest?.mobile || null,
        client,
      );
      if (firstOrderCount > 0) {
        throw new AppError("This coupon is valid only for a customer's first order.", 409);
      }
    }
    const productIds = resolvedItems.map((item) => item.productId);
    const restrictions = typeof orderRepository.getCouponRestrictions === "function"
      ? await orderRepository.getCouponRestrictions(
          coupon.id,
          productIds,
          [],
          [],
          client,
        )
      : null;
    // Only eligible cart items are discounted. Without restrictions every item
    // qualifies. Minimum/maximum order amounts above still use the full cart.
    const hasRestrictions = Boolean(
      restrictions &&
        (restrictions.product_rules ||
          restrictions.category_rules ||
          restrictions.subcategory_rules),
    );
    const eligibleProductIds = new Set(restrictions?.eligible_product_ids || []);
    const eligibleItems = hasRestrictions
      ? resolvedItems.filter((item) => eligibleProductIds.has(item.productId))
      : resolvedItems;
    if (eligibleItems.length === 0) {
      throw new AppError("This coupon is not applicable to the selected products.", 400);
    }
    const eligibleSubtotalPaise = eligibleItems.reduce(
      (total, item) => total + item.lineTotalPaise,
      0,
    );
    if (coupon.discount_type === "percentage") {
      discountPaise = Math.round(eligibleSubtotalPaise * Number(coupon.discount_value) / 100);
    } else {
      discountPaise = rupeesToPaise(coupon.discount_value);
    }
    if (coupon.maximum_discount !== null && coupon.maximum_discount !== undefined) {
      discountPaise = Math.min(discountPaise, rupeesToPaise(coupon.maximum_discount));
    }
    discountPaise = Math.min(discountPaise, eligibleSubtotalPaise, subtotalPaise);
  }
  const taxPaise = 0;
  const packageSummary = calculatePackage(
    resolvedItems.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      shipping: item.shippingUnit,
    })),
  );
  // Packed (actual) weight: items plus any configured packaging weight.
  const totalWeightGrams = packageSummary.complete
    ? packageSummary.actualGrams
    : null;
  const delhiveryWeight = chargeableWeight(packageSummary, "DELHIVERY");
  // What Delhivery is asked to price: max(actual, volumetric), rounded.
  const delhiveryChargeableGrams = delhiveryWeight.available
    ? delhiveryWeight.chargeableGrams
    : null;
  const delhiveryWeightUnavailableReason =
    delhiveryWeight.reason === "VOLUMETRIC_DIVISOR_NOT_CONFIGURED"
      ? "Delhivery volumetric weight cannot be calculated: the Delhivery volumetric divisor is not configured."
      : null;
  const dtdcServices = await quoteDtdcServices({
    originPincode: env.dtdcOriginPincode,
    destinationPincode: address.postal_code,
    totalWeightGrams,
    standardServiceConfigured: isValidServiceTypeId(env.dtdcStandardServiceTypeId),
  });
  const rapidoPincodeIsServiceable =
    env.rapidoLocalServiceablePincodes.includes(address.postal_code);
  const rapidoService = {
    service: "RAPIDO_LOCAL",
    carrier: "RAPIDO",
    carrier_name: "Rapido",
    service_name: "Local Kamareddy Delivery",
    delivery_method: "LOCAL_MANUAL",
    available: false,
    amount: null,
    currency: "INR",
    reason: !rapidoPincodeIsServiceable
      ? "Rapido local delivery is not configured for this pincode."
      : rapidoMissingPrices.length
        ? `Rapido delivery price is not configured for: ${rapidoMissingPrices.join(", ")}.`
        : null,
  };
  if (rapidoPincodeIsServiceable && rapidoMissingPrices.length === 0) {
    rapidoService.available = true;
    rapidoService.amount = paiseToRupees(rapidoShippingPaise);
  }
  let delhiveryQuote;
  if (delhiveryWeightUnavailableReason) {
    delhiveryQuote = {
      available: false,
      amount: null,
      reason: delhiveryWeightUnavailableReason,
    };
  } else if (preparedDelhiveryQuote === undefined) {
    delhiveryQuote = await quoteDelhivery({
      destinationPincode: address.postal_code,
      totalWeightGrams: delhiveryChargeableGrams,
      missingWeightProducts,
    });
  } else if (
    preparedDelhiveryQuote?.destinationPincode === address.postal_code &&
    preparedDelhiveryQuote.totalWeightGrams === delhiveryChargeableGrams
  ) {
    delhiveryQuote = preparedDelhiveryQuote.result;
  } else {
    delhiveryQuote = {
      available: false,
      amount: null,
      reason: missingWeightProducts.length
        ? `Product weight is missing for: ${missingWeightProducts.join(", ")}.`
        : "Delhivery pricing could not be confirmed. Please retry.",
    };
  }
  const deliveryOptions = [
    {
      service: "DELHIVERY_SURFACE",
      carrier: "DELHIVERY",
      carrier_name: "Delhivery One",
      service_name: "Surface",
      delivery_method: "CARRIER",
      currency: "INR",
      ...delhiveryQuote,
    },
    ...dtdcServices.map((service) => ({
      ...service,
      carrier: "DTDC",
      carrier_name: "DTDC",
      delivery_method: "CARRIER",
    })),
    rapidoService,
  ];
  const requestedOption = requestedDeliveryService
    ? deliveryOptions.find(
        (option) => option.service === requestedDeliveryService,
      )
    : null;
  if (requireDeliveryService && !requestedOption?.available) {
    throw new AppError(
      requestedOption?.reason ||
        "The selected delivery service is unavailable for this order.",
      409,
    );
  }
  const selectedOption = requestedOption?.available ? requestedOption : null;
  let shippingPaise = selectedOption
    ? rupeesToPaise(selectedOption.amount)
    : null;
  if (shippingPaise !== null && coupon?.free_shipping) {
    // Free shipping changes the payable total but never changes the selected carrier.
    shippingPaise = 0;
  }
  const quoteDeliveryOptions = coupon?.free_shipping
    ? deliveryOptions.map((option) =>
        option.available
          ? { ...option, amount: "0.00" }
          : option,
      )
    : deliveryOptions;
  const totalPaise = selectedOption
    ? subtotalPaise - discountPaise + shippingPaise + taxPaise
    : null;
  if (totalPaise !== null && totalPaise < 100) {
    throw new AppError("The payable amount is too small.", 400);
  }
  const quoteExpiresAt = selectedOption
    ? new Date(Date.now() + CHECKOUT_QUOTE_TTL_MS).toISOString()
    : null;

  return {
    address,
    items: resolvedItems,
    coupon: coupon ? { id: coupon.id, code: coupon.code } : null,
    subtotal: paiseToRupees(subtotalPaise),
    discount: paiseToRupees(discountPaise),
    shipping: shippingPaise === null ? null : paiseToRupees(shippingPaise),
    tax: paiseToRupees(taxPaise),
    total: totalPaise === null ? null : paiseToRupees(totalPaise),
    shippingService: selectedOption?.service || null,
    shippingCarrier: selectedOption?.carrier || null,
    shippingServiceName: selectedOption?.service_name || null,
    deliveryMethod: selectedOption?.delivery_method || null,
    selectedDeliveryService: selectedOption?.service || null,
    selectionError: requestedDeliveryService && !selectedOption
      ? requestedOption?.reason || "The selected delivery service is unavailable."
      : null,
    deliveryOptions: quoteDeliveryOptions,
    quoteExpiresAt,
    shipmentWeightGrams: totalWeightGrams,
    chargeableWeightGrams: delhiveryChargeableGrams,
    chargeableWeightBasis: delhiveryWeight.volumetricStatus || null,
    dtdcServices,
    subtotalPaise,
    discountPaise,
    shippingPaise,
    taxPaise,
    totalPaise,
  };
}

async function createCustomerOrder(userId, input) {
  return createCheckoutOrder({ userId }, input);
}

async function createGuestOrder(input) {
  const accessToken = input.guest_access_token;
  if (typeof accessToken !== "string" || !/^[a-f\d]{64}$/i.test(accessToken)) {
    throw new AppError("A valid guest order access token is required.", 400);
  }
  return createCheckoutOrder(
    {
      userId: null,
      guestName: input.guest.name,
      guestMobile: input.guest.mobile,
      guestEmail: input.guest.email || null,
      guestAccessTokenHash: createHash("sha256").update(accessToken).digest("hex"),
    },
    input,
  );
}

async function revokeGuestOrderAccessTokens(tokens) {
  const tokenHashes = [...new Set(tokens.map(guestOrderTokenHash))];
  await orderRepository.revokeGuestOrderAccess(tokenHashes);
}

async function createCheckoutOrder(actor, input) {
  if (!isConfigured || !razorpay) {
    throw new AppError("Razorpay is not configured on the server.", 503);
  }
  if (!input?.delivery_service) {
    throw new AppError("Select an available delivery service before placing your order.", 400);
  }

  const isGuestOrder = Boolean(actor.guestAccessTokenHash);
  const fingerprint = checkoutFingerprint(input);
  const preparedDelhiveryQuote =
    input.delivery_service === "DELHIVERY_SURFACE"
      ? await prepareDelhiveryQuote(actor.userId, input)
      : null;
  const client = await pool.connect();
  let order;
  let paymentAttempt;
  let quote;
  let reuseExistingRazorpayOrder = false;
  let guestCheckoutExpired = false;
  try {
    await client.query("BEGIN");
    if (isGuestOrder) {
      await orderRepository.lockGuestCheckout(actor.guestAccessTokenHash, client);
      if (
        await orderRepository.isGuestOrderTokenRevoked(
          actor.guestAccessTokenHash,
          client,
        )
      ) {
        throw new AppError("This guest order session is no longer active.", 409);
      }
    } else {
      await orderRepository.lockCustomerCheckout(actor.userId, client);
    }

    const expiredOrder = isGuestOrder
      ? await orderRepository.getExpiredPendingGuestOrder(
          actor.guestAccessTokenHash,
          fingerprint,
          client,
        )
      : await orderRepository.getExpiredPendingOrderForFingerprint(
          actor.userId,
          fingerprint,
          client,
        );
    if (expiredOrder) {
      await orderRepository.expirePendingOrder(expiredOrder.id, client);
      guestCheckoutExpired = isGuestOrder;
    }

    if (!guestCheckoutExpired) {
      order = isGuestOrder
        ? await orderRepository.findGuestOrderByTokenHash(
            actor.guestAccessTokenHash,
            client,
          )
        : await orderRepository.findCheckoutOrder(
            actor.userId,
            fingerprint,
            env.paymentReservationTtlMinutes,
            client,
          );
    }

    if (isGuestOrder && order) {
      if (order.checkout_fingerprint !== fingerprint) {
        throw new AppError(
          "This guest order token is already assigned to another checkout.",
          409,
        );
      }
      if (!["PENDING", "RECONCILIATION_REQUIRED"].includes(order.payment_status)) {
        throw new AppError("This guest order session is no longer active.", 409);
      }
    }

    if (order?.payment_status === "RECONCILIATION_REQUIRED") {
      throw new AppError("This order requires payment reconciliation.", 409);
    }

    if (order?.payment_status === "PENDING") {
      quote = await buildQuote(actor.userId, input, client, {
        requireDeliveryService: true,
        preparedDelhiveryQuote,
      });
      if (!quoteMatchesPendingOrder(quote, order)) {
        throw new AppError(
          "Your checkout price or delivery details changed. Review the refreshed quote before paying.",
          409,
        );
      }
      const activeReservations = await orderRepository.hasActiveReservations(order.id, client);
      if (!activeReservations) {
        await orderRepository.expirePendingOrder(
          order.id,
          client,
          "Incomplete or expired checkout reservation",
        );
        order = null;
        guestCheckoutExpired = isGuestOrder;
      } else {
        paymentAttempt = await orderRepository.getLatestPaymentAttempt(order.id, client, true);
        if (
          paymentAttempt?.razorpay_order_id &&
          ["PENDING", "AUTHORIZED"].includes(paymentAttempt.status)
        ) {
          reuseExistingRazorpayOrder = true;
        } else if (paymentAttempt?.status === "CAPTURED") {
          throw new AppError("This order requires payment reconciliation.", 409);
        } else if (
          paymentAttempt?.status === "PENDING" &&
          Date.now() - new Date(paymentAttempt.created_at).getTime() < 120_000
        ) {
          throw new AppError("Payment setup is still in progress. Please try again shortly.", 409);
        } else {
          if (paymentAttempt?.status === "PENDING") {
            await orderRepository.markPaymentAttemptState(
              paymentAttempt.id,
              "FAILED",
              "PROVIDER_ORDER_CREATE_INTERRUPTED",
              client,
            );
          }
          const nextAttemptNumber = (paymentAttempt?.attempt_number || 0) + 1;
          paymentAttempt = await orderRepository.createPaymentAttempt(
            order.id,
            nextAttemptNumber,
            order.total_amount,
            client,
          );
        }
      }
    }

    if (!guestCheckoutExpired && !order) {
      if (!isGuestOrder) {
        const legacyFingerprint = checkoutFingerprint({
          ...input,
          delivery_service: undefined,
        });
        const legacyPendingOrderId =
          await orderRepository.getPendingOrderIdForFingerprint(
            actor.userId,
            legacyFingerprint,
            client,
          );
        if (legacyPendingOrderId) {
          throw new AppError(
            "A previous checkout for these items is still reserving inventory. Complete it or wait for it to expire before changing delivery service.",
            409,
          );
        }
      }

      quote = await buildQuote(actor.userId, input, client, {
        requireDeliveryService: true,
        preparedDelhiveryQuote,
      });
      const reservationExpiresAt = new Date(
        Date.now() + env.paymentReservationTtlMinutes * 60_000,
      );
      order = await orderRepository.createOrder({
        userId: actor.userId,
        guestName: actor.guestName || null,
        guestMobile: actor.guestMobile || null,
        isGuestOrder,
        // Orders have no guest email column; it is kept with the delivery details.
        address: actor.guestEmail ? { ...quote.address, guest_email: actor.guestEmail } : quote.address,
        subtotal: quote.subtotal,
        discount: quote.discount,
        shipping: quote.shipping,
        tax: quote.tax,
        total: quote.total,
        couponId: quote.coupon?.id || null,
        checkoutFingerprint: fingerprint,
        reservationExpiresAt,
        shippingService: quote.shippingService,
        shippingCarrier: quote.shippingCarrier,
        shippingServiceName: quote.shippingServiceName,
        packageWeightGrams: quote.shipmentWeightGrams,
        deliveryMethod: quote.deliveryMethod,
      }, client);
      await orderRepository.insertOrderStatusHistory({
        orderId: order.id,
        status: "ORDER_PLACED",
        source: "SYSTEM",
        description: "Order placed.",
        eventTimestamp: order.created_at,
        sourceKey: "order-placed",
      }, client);
      if (isGuestOrder) {
        await orderRepository.createGuestOrderAccess(
          order.id,
          actor.guestAccessTokenHash,
          client,
        );
      }
      const items = await orderRepository.createOrderItems(order.id, quote.items, client);
      await orderRepository.reserveInventory(
        order.id,
        items,
        reservationExpiresAt,
        client,
      );
      await orderRepository.reserveCouponUsage(
        quote.coupon?.id || null,
        actor.userId,
        order.id,
        quote.discount,
        reservationExpiresAt,
        client,
      );
      paymentAttempt = await orderRepository.createPaymentAttempt(
        order.id,
        1,
        quote.total,
        client,
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  if (guestCheckoutExpired) {
    throw new AppError(
      "This guest checkout session expired. Please try placing the order again.",
      409,
    );
  }

  if (reuseExistingRazorpayOrder) {
    return orderResponse(order, paymentAttempt);
  }

  const amountPaise = rupeesToPaise(order.total_amount);
  let razorpayOrder;
  try {
    razorpayOrder = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: `sgs-${order.id.slice(0, 8)}-${paymentAttempt.attempt_number}-${Date.now().toString(36)}`,
      notes: {
        sgs_order_id: order.id,
        payment_attempt_id: paymentAttempt.id,
      },
    });
  } catch (error) {
    const failureCode = error?.error?.code || error?.code || "PROVIDER_FAILURE";
    const failureClient = await pool.connect();
    try {
      await failureClient.query("BEGIN");
      await orderRepository.lockOrder(order.id, failureClient);
      await orderRepository.markPaymentAttemptState(
        paymentAttempt.id,
        "FAILED",
        String(failureCode).slice(0, 80),
        failureClient,
      );
      await failureClient.query("COMMIT");
    } catch (persistError) {
      await failureClient.query("ROLLBACK");
      console.error("Unable to persist Razorpay order creation failure.", {
        orderId: order.id,
        paymentAttemptId: paymentAttempt.id,
        errorCode: persistError.code || "DATABASE_FAILURE",
      });
    } finally {
      failureClient.release();
    }
    console.error("Razorpay order creation failed.", {
      orderId: order.id,
      paymentAttemptId: paymentAttempt.id,
      errorCode: String(failureCode).slice(0, 80),
    });
    throw new AppError("Unable to start payment. Please try again.", 502);
  }

  const linkClient = await pool.connect();
  try {
    await linkClient.query("BEGIN");
    await orderRepository.lockOrder(order.id, linkClient);
    const linkedPayment = await orderRepository.linkRazorpayOrder(
      paymentAttempt.id,
      razorpayOrder.id,
      linkClient,
    );
    if (!linkedPayment) {
      throw new AppError("Unable to link the payment attempt. Please try again.", 503);
    }
    await linkClient.query("COMMIT");
    paymentAttempt = { ...paymentAttempt, ...linkedPayment };
  } catch (error) {
    await linkClient.query("ROLLBACK");
    console.error("Unable to link Razorpay order to the payment attempt.", {
      orderId: order.id,
      paymentAttemptId: paymentAttempt.id,
      errorCode: error.code || "DATABASE_FAILURE",
    });
    throw error;
  } finally {
    linkClient.release();
  }

  return orderResponse(order, paymentAttempt, quote);
}

async function getGuestOrder(orderId, accessToken) {
  const order = await orderRepository.getGuestOrderById(
    orderId,
    guestOrderTokenHash(accessToken),
  );
  if (!order) throw new AppError("Guest order not found.", 404);
  const tracking = await orderTrackingRepository.getTrackingDetails(orderId);
  return { ...order, ...tracking };
}

function paymentBelongsToActor(payment, actor) {
  if (actor.guestAccessTokenHash) {
    return (
      payment.is_guest_order === true &&
      payment.guest_access_token_hash === actor.guestAccessTokenHash &&
      !payment.guest_access_revoked_at
    );
  }
  return payment.user_id === actor.userId;
}

async function verifyPaymentForActor(actor, input) {
  if (!isConfigured || !razorpay) {
    throw new AppError("Razorpay is not configured on the server.", 503);
  }
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = input;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    throw new AppError("Incomplete Razorpay payment information.", 400);
  }
  const expected = createHmac("sha256", env.razorpayKeySecret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");
  if (!signaturesMatch(razorpay_signature, expected)) {
    throw new AppError("Razorpay payment signature verification failed.", 400);
  }

  const paymentHint = await orderRepository.getPaymentByRazorpayOrder(razorpay_order_id);
  if (!paymentHint) throw new AppError("Razorpay payment record was not found.", 404);
  if (!paymentBelongsToActor(paymentHint, actor)) {
    throw new AppError("This payment does not belong to this order session.", 403);
  }
  const gatewayPayment = await razorpay.payments.fetch(razorpay_payment_id);
  assertCapturedPayment(gatewayPayment, razorpay_order_id, razorpay_payment_id);
  const amountMatches = paymentAmountMatchesOrder(
    gatewayPayment.amount,
    gatewayPayment.currency,
    paymentHint,
  );

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await orderRepository.lockOrder(paymentHint.order_id, client);
    const payment = await orderRepository.getPaymentByRazorpayOrder(
      razorpay_order_id,
      client,
      true,
    );
    if (!payment) throw new AppError("Razorpay payment record was not found.", 404);
    if (!paymentBelongsToActor(payment, actor)) {
      throw new AppError("This payment does not belong to this order session.", 403);
    }
    const order = await orderRepository.finalizeCapturedPayment({
      orderId: payment.order_id,
      paymentId: payment.id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      method: gatewayPayment.method || "razorpay",
      amountPaise: gatewayPayment.amount,
      currency: gatewayPayment.currency,
      amountMatches,
    }, client);
    await client.query("COMMIT");
    if (order.payment_status === "RECONCILIATION_REQUIRED") {
      console.error("Captured payment requires manual refund review.", {
        orderId: payment.order_id,
        paymentAttemptId: payment.id,
        reconciliationStatus: order.reconciliation_status,
      });
    }
    return actor.guestAccessTokenHash
      ? orderRepository.getGuestOrderById(
          payment.order_id,
          actor.guestAccessTokenHash,
        )
      : orderRepository.getOrderById(payment.order_id, actor.userId);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function verifyCustomerPayment(userId, input) {
  return verifyPaymentForActor({ userId }, input);
}

async function verifyGuestPayment(accessToken, input) {
  return verifyPaymentForActor(
    { guestAccessTokenHash: guestOrderTokenHash(accessToken) },
    input,
  );
}

async function handleWebhook(rawBody, signature) {
  if (!env.razorpayWebhookSecret) {
    throw new AppError("Razorpay webhook is not configured.", 503);
  }
  const expected = createHmac("sha256", env.razorpayWebhookSecret)
    .update(rawBody)
    .digest("hex");
  if (!signaturesMatch(signature, expected)) {
    throw new AppError("Invalid Razorpay webhook signature.", 400);
  }
  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new AppError("Invalid Razorpay webhook payload.", 400);
  }
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new AppError("Invalid Razorpay webhook payload.", 400);
  }
  if (["refund.processed", "refund.failed", "refund.created"].includes(event.event)) {
    return require("./returnService").handleRefundWebhook(event);
  }
  if (!["payment.failed", "payment.captured"].includes(event.event)) {
    return { handled: false };
  }
  const entity = event.payload?.payment?.entity;
  if (!entity?.order_id || !entity?.id) {
    throw new AppError("Razorpay webhook payload is missing payment identifiers.", 400);
  }
  const eventId =
    typeof event.id === "string" && event.id.trim()
      ? event.id.trim()
      : createHash("sha256").update(rawBody).digest("hex");
  if (eventId.length > 255) {
    throw new AppError("Razorpay webhook event ID is invalid.", 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const paymentHint = await orderRepository.getPaymentByRazorpayOrder(entity.order_id, client);
    if (!paymentHint) {
      throw new AppError("Razorpay payment attempt is not available for webhook processing.", 503);
    }
    await orderRepository.lockOrder(paymentHint.order_id, client);
    const payment = await orderRepository.getPaymentByRazorpayOrder(
      entity.order_id,
      client,
      true,
    );
    if (!payment) {
      throw new AppError("Razorpay payment attempt is not available for webhook processing.", 503);
    }
    const inserted = await orderRepository.insertWebhookEvent(
      eventId,
      event.event,
      payment.order_id,
      entity.id,
      client,
    );
    if (!inserted) {
      await client.query("COMMIT");
      return { handled: true, duplicate: true };
    }
    if (event.event === "payment.failed") {
      await orderRepository.markPaymentFailed(
        payment.id,
        entity.method || "razorpay",
        entity.error_code || null,
        client,
      );
    } else {
      assertCapturedPayment(entity, entity.order_id, entity.id);
      const amountMatches = paymentAmountMatchesOrder(
        entity.amount,
        entity.currency,
        payment,
      );
      const order = await orderRepository.finalizeCapturedPayment({
        orderId: payment.order_id,
        paymentId: payment.id,
        razorpayPaymentId: entity.id,
        razorpaySignature: null,
        method: entity.method || "razorpay",
        amountPaise: entity.amount,
        currency: entity.currency,
        amountMatches,
      }, client);
      if (order.payment_status === "RECONCILIATION_REQUIRED") {
        console.error("Captured webhook payment requires manual refund review.", {
          eventId,
          orderId: payment.order_id,
          paymentAttemptId: payment.id,
          reconciliationStatus: order.reconciliation_status,
        });
      }
    }
    await client.query("COMMIT");
    return { handled: true };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function expirePendingOrders() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const expiredOrders = await orderRepository.getExpiredPendingOrders(client, 100);
    let expiredCount = 0;
    for (const { id } of expiredOrders) {
      if (await orderRepository.expirePendingOrder(id, client)) expiredCount += 1;
    }
    await client.query("COMMIT");
    return expiredCount;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function recordManualRefund(orderId, paymentId, refundId) {
  if (typeof refundId !== "string" || !refundId.trim() || refundId.length > 120) {
    throw new AppError("A valid Razorpay refund ID is required.", 400);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const order = await orderRepository.lockOrder(orderId, client);
    if (!order) throw new AppError("Order not found.", 404);
    const refund = await orderRepository.recordManualRefund(
      orderId,
      paymentId,
      refundId.trim(),
      client,
    );
    if (!refund) throw new AppError("Payment attempt not found.", 404);
    await client.query("COMMIT");
    return refund;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  buildQuote,
  createCustomerOrder,
  createGuestOrder,
  revokeGuestOrderAccessTokens,
  verifyCustomerPayment,
  verifyGuestPayment,
  getGuestOrder,
  handleWebhook,
  expirePendingOrders,
  recordManualRefund,
};
