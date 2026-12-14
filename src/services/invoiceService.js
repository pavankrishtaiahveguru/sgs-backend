const fs = require("node:fs");
const path = require("node:path");
const PDFDocument = require("pdfkit");
const { env } = require("../config/env");
const AppError = require("../utils/appError");

const LOGO_PATH = path.join(__dirname, "../assets/shringar-invoice-logo.png");
const COLORS = {
  espresso: "#21130D",
  gold: "#C99524",
  muted: "#6B5A4E",
  border: "#E5D8C8",
  ivory: "#FCF8F2",
};
const PAGE_MARGIN = 38;
const TABLE_COLUMNS = [
  { title: "ITEM", width: 164 },
  { title: "SKU", width: 67 },
  { title: "VARIANT", width: 82 },
  { title: "QTY", width: 34 },
  { title: "UNIT PRICE", width: 78 },
  { title: "TOTAL", width: 94 },
];

function invoiceNumber(order) {
  if (typeof order.order_number !== "string" || !order.order_number.trim()) {
    throw new AppError("An invoice is unavailable for this order.", 409);
  }
  return `INV-${order.order_number.trim()}`;
}

function assertInvoiceEligible(order) {
  if (!["PAID", "PARTIALLY_REFUNDED"].includes(order.payment_status)) {
    throw new AppError("An invoice is available only after successful payment.", 409);
  }
  if (order.shipping_status === "CANCELLED") {
    throw new AppError("An invoice is unavailable for a cancelled order.", 409);
  }
}

function amount(value) {
  if (value === null || value === undefined || value === "") return "Not recorded";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `INR ${parsed.toFixed(2)}` : "Not recorded";
}

function dateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Not recorded";
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(date);
}

function text(value, fallback = "Not recorded") {
  if (value === null || value === undefined || String(value).trim() === "") {
    return fallback;
  }
  return String(value);
}

function invoiceTotals(order) {
  return [
    ["Subtotal", amount(order.subtotal)],
    ["Discount", amount(order.discount)],
    [
      "Coupon",
      text(order.coupon_code, order.coupon_id ? "Applied (code not recorded)" : "—"),
    ],
    ["Shipping", amount(order.shipping_amount)],
    ["Tax", amount(order.tax_amount)],
    ["Grand total", amount(order.total_amount)],
  ];
}

function productImagePath(imageUrl) {
  if (typeof imageUrl !== "string" || !imageUrl.trim()) return null;

  let pathname;
  try {
    pathname = new URL(imageUrl, "https://sgs.invalid").pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith("/uploads/")) return null;

  let relativePath;
  try {
    relativePath = decodeURIComponent(pathname.slice("/uploads/".length));
  } catch {
    return null;
  }
  const uploadRoot = path.resolve(env.uploadDir);
  const candidate = path.resolve(uploadRoot, relativePath);
  if (!candidate.startsWith(`${uploadRoot}${path.sep}`)) return null;
  if (![".jpg", ".jpeg", ".png"].includes(path.extname(candidate).toLowerCase())) {
    return null;
  }

  try {
    const rootRealPath = fs.realpathSync(uploadRoot);
    const imageRealPath = fs.realpathSync(candidate);
    return imageRealPath.startsWith(`${rootRealPath}${path.sep}`)
      ? imageRealPath
      : null;
  } catch {
    return null;
  }
}

function drawText(doc, value, x, y, width, options = {}) {
  const content = text(value, options.fallback);
  doc.text(content, x, y, { width, ...options });
  return doc.heightOfString(content, {
    width,
    font: options.font || "Helvetica",
    fontSize: options.fontSize || 9,
    lineGap: options.lineGap,
  });
}

function sectionTitle(doc, title, x, y, width) {
  doc.font("Helvetica-Bold").fontSize(8).fillColor(COLORS.gold);
  doc.text(title.toUpperCase(), x, y, { width });
  doc.moveTo(x, y + 13).lineTo(x + width, y + 13).strokeColor(COLORS.border).stroke();
}

function drawPageHeader(doc, order, number, continued = false) {
  const width = doc.page.width - PAGE_MARGIN * 2;
  const top = PAGE_MARGIN;

  if (!continued) {
    try {
      doc.image(LOGO_PATH, PAGE_MARGIN, top, { fit: [118, 42] });
    } catch (error) {
      throw new Error("The invoice brand image could not be loaded.", { cause: error });
    }
    doc.font("Helvetica-Bold").fontSize(18).fillColor(COLORS.espresso);
    doc.text("INVOICE", PAGE_MARGIN + 130, top + 2, {
      width: width - 130,
      align: "right",
    });
    doc.font("Helvetica-Bold").fontSize(9).fillColor(COLORS.espresso);
    doc.text("Shringar General Store", PAGE_MARGIN + 130, top + 25, {
      width: width - 130,
      align: "right",
    });
    doc.font("Helvetica").fontSize(7.5).fillColor(COLORS.muted);
    doc.text(
      "Kamareddy, Telangana, India · +91 97394 38339 · info@shringargeneralstore.com",
      PAGE_MARGIN,
      top + 53,
      { width, align: "center" },
    );
    doc.moveTo(PAGE_MARGIN, top + 68)
      .lineTo(PAGE_MARGIN + width, top + 68)
      .strokeColor(COLORS.gold)
      .lineWidth(1)
      .stroke();
    return top + 82;
  }

  doc.font("Helvetica-Bold").fontSize(10).fillColor(COLORS.espresso);
  doc.text(`Invoice ${number}`, PAGE_MARGIN, top, { width: width / 2 });
  doc.font("Helvetica").fontSize(8).fillColor(COLORS.muted);
  doc.text(`Order ${order.order_number} · Continued`, PAGE_MARGIN + width / 2, top, {
    width: width / 2,
    align: "right",
  });
  doc.moveTo(PAGE_MARGIN, top + 18)
    .lineTo(PAGE_MARGIN + width, top + 18)
    .strokeColor(COLORS.border)
    .stroke();
  return top + 30;
}

function drawTableHeader(doc, y) {
  const x = PAGE_MARGIN;
  const width = doc.page.width - PAGE_MARGIN * 2;
  doc.rect(x, y, width, 22).fill(COLORS.ivory);
  doc.font("Helvetica-Bold").fontSize(7).fillColor(COLORS.muted);
  let columnX = x + 7;
  TABLE_COLUMNS.forEach((column) => {
    doc.text(column.title, columnX, y + 7, {
      width: column.width - 9,
      align: column.title === "QTY" ? "center" : "left",
    });
    columnX += column.width;
  });
  return y + 22;
}

function drawItemRow(doc, item, y) {
  const x = PAGE_MARGIN;
  const image = productImagePath(item.product_image);
  const productName = text(item.product_name);
  const productHeight = doc.heightOfString(productName, {
    width: TABLE_COLUMNS[0].width - 10,
    font: "Helvetica",
    fontSize: 8,
  });
  const rowHeight = Math.max(34, productHeight + 14);

  doc.moveTo(x, y + rowHeight).lineTo(x + doc.page.width - PAGE_MARGIN * 2, y + rowHeight)
    .strokeColor(COLORS.border).lineWidth(0.5).stroke();
  if (image) {
    doc.image(image, x + 6, y + 5, { fit: [24, 24] });
  }

  doc.font("Helvetica").fontSize(8).fillColor(COLORS.espresso);
  doc.text(productName, x + 36, y + 7, { width: TABLE_COLUMNS[0].width - 43 });
  const values = [
    text(item.sku, "—"),
    text(item.variant_name, "—"),
    text(item.quantity, "—"),
    amount(item.unit_price),
    amount(item.line_total),
  ];
  let columnX = x + TABLE_COLUMNS[0].width + 7;
  values.forEach((value, index) => {
    const column = TABLE_COLUMNS[index + 1];
    doc.font(index === values.length - 1 ? "Helvetica-Bold" : "Helvetica")
      .fontSize(7.5)
      .fillColor(COLORS.espresso);
    doc.text(value, columnX, y + 7, {
      width: column.width - 9,
      align: index === 2 ? "center" : "left",
    });
    columnX += column.width;
  });
  return y + rowHeight;
}

function drawInvoice(order, number) {
  const createdAt = new Date(order.created_at);
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: PAGE_MARGIN, right: PAGE_MARGIN, bottom: PAGE_MARGIN, left: PAGE_MARGIN },
    bufferPages: true,
    compress: false,
    info: {
      Title: `Invoice ${number}`,
      Author: "Shringar General Store",
      Subject: `Order ${order.order_number}`,
      CreationDate: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
    },
  });
  const chunks = [];
  doc.on("data", (chunk) => chunks.push(chunk));

  return new Promise((resolve, reject) => {
    doc.once("error", reject);
    doc.once("end", () => resolve(Buffer.concat(chunks)));

    try {
      const pageWidth = doc.page.width - PAGE_MARGIN * 2;
      let y = drawPageHeader(doc, order, number);
      const halfWidth = (pageWidth - 18) / 2;
      const leftX = PAGE_MARGIN;
      const rightX = PAGE_MARGIN + halfWidth + 18;

      sectionTitle(doc, "Bill to", leftX, y, halfWidth);
      sectionTitle(doc, "Order details", rightX, y, halfWidth);
      const billName = order.customer_name || order.guest_name ||
        order.shipping_address?.recipient_name;
      const customerType = order.is_guest_order || order.guest_name
        ? "Guest customer"
        : "Registered customer";
      doc.font("Helvetica-Bold").fontSize(9).fillColor(COLORS.espresso);
      drawText(doc, billName, leftX, y + 19, halfWidth);
      doc.font("Helvetica").fontSize(8).fillColor(COLORS.muted);
      let leftY = y + 34;
      const email = order.customer_email || order.guest_email;
      if (email) {
        leftY += drawText(doc, email, leftX, leftY, halfWidth, { fontSize: 8 }) + 3;
      }
      const mobile = order.customer_mobile || order.guest_mobile ||
        order.shipping_address?.mobile;
      if (mobile) {
        leftY += drawText(doc, mobile, leftX, leftY, halfWidth, { fontSize: 8 }) + 3;
      }
      drawText(doc, customerType, leftX, leftY, halfWidth, { fontSize: 8 });

      doc.font("Helvetica-Bold").fontSize(8).fillColor(COLORS.espresso);
      drawText(doc, `Invoice number: ${number}`, rightX, y + 19, halfWidth, { fontSize: 8 });
      doc.font("Helvetica").fontSize(8).fillColor(COLORS.muted);
      drawText(doc, `Order number: ${order.order_number}`, rightX, y + 34, halfWidth, { fontSize: 8 });
      drawText(doc, `Order date: ${dateTime(order.created_at)}`, rightX, y + 48, halfWidth, { fontSize: 8 });
      drawText(doc, `Payment status: ${text(order.payment_status)}`, rightX, y + 62, halfWidth, { fontSize: 8 });
      const payments = Array.isArray(order.payments) ? [...order.payments].reverse() : [];
      const payment = payments.find((entry) => entry.status === "CAPTURED" && entry.method) ||
        payments.find((entry) => entry.method);
      drawText(doc, `Payment method: ${text(payment?.method || order.payment_method)}`, rightX, y + 76, halfWidth, { fontSize: 8 });

      y += 112;
      sectionTitle(doc, "Delivery address", PAGE_MARGIN, y, pageWidth);
      const address = order.shipping_address || {};
      const addressLines = [
        address.recipient_name,
        address.mobile,
        address.address_line_1,
        address.address_line_2,
        address.city,
        address.state,
        address.postal_code,
        address.country,
      ].filter((line) => line && String(line).trim());
      const addressText = addressLines.length ? addressLines.join(", ") : "Not recorded";
      doc.font("Helvetica").fontSize(8).fillColor(COLORS.muted);
      const addressHeight = drawText(doc, addressText, PAGE_MARGIN, y + 19, pageWidth, {
        fontSize: 8,
        lineGap: 2,
      });

      y += Math.max(addressHeight, 18) + 35;
      sectionTitle(doc, "Order items", PAGE_MARGIN, y, pageWidth);
      y = drawTableHeader(doc, y + 19);
      const items = Array.isArray(order.items) ? order.items : [];
      if (!items.length) {
        doc.font("Helvetica").fontSize(8).fillColor(COLORS.muted);
        doc.text("No line item detail was recorded.", PAGE_MARGIN + 7, y + 8, {
          width: pageWidth - 14,
        });
        y += 30;
      } else {
        for (const item of items) {
          const rowProductHeight = doc.heightOfString(text(item.product_name), {
            width: TABLE_COLUMNS[0].width - 10,
            font: "Helvetica",
            fontSize: 8,
          });
          const requiredHeight = Math.max(34, rowProductHeight + 14);
          if (y + requiredHeight > doc.page.height - 105) {
            doc.addPage();
            y = drawPageHeader(doc, order, number, true);
            y = drawTableHeader(doc, y);
          }
          y = drawItemRow(doc, item, y);
        }
      }

      if (y + 140 > doc.page.height - PAGE_MARGIN - 28) {
        doc.addPage();
        y = drawPageHeader(doc, order, number, true);
      } else {
        y += 20;
      }

      const summaryWidth = 250;
      const summaryX = doc.page.width - PAGE_MARGIN - summaryWidth;
      const totalRows = invoiceTotals(order).slice(0, 5);
      totalRows.forEach(([label, value]) => {
        doc.font("Helvetica").fontSize(8).fillColor(COLORS.muted);
        doc.text(label, summaryX, y, { width: 112 });
        doc.text(value, summaryX + 116, y, { width: summaryWidth - 116, align: "right" });
        y += 17;
      });
      doc.moveTo(summaryX, y + 1).lineTo(summaryX + summaryWidth, y + 1)
        .strokeColor(COLORS.gold).lineWidth(0.8).stroke();
      y += 10;
      doc.font("Helvetica-Bold").fontSize(10).fillColor(COLORS.espresso);
      doc.text("Grand total", summaryX, y, { width: 112 });
      doc.text(invoiceTotals(order)[5][1], summaryX + 116, y, {
        width: summaryWidth - 116,
        align: "right",
      });

      const pageRange = doc.bufferedPageRange();
      for (let index = 0; index < pageRange.count; index += 1) {
        doc.switchToPage(index);
        const footerY = doc.page.height - PAGE_MARGIN - 12;
        doc.moveTo(PAGE_MARGIN, footerY - 8)
          .lineTo(doc.page.width - PAGE_MARGIN, footerY - 8)
          .strokeColor(COLORS.border)
          .lineWidth(0.5)
          .stroke();
        doc.font("Helvetica").fontSize(7).fillColor(COLORS.muted);
        doc.text("Thank you for shopping with Shringar General Store.", PAGE_MARGIN, footerY, {
          width: pageWidth - 70,
        });
        doc.text(`Page ${index + 1} of ${pageRange.count}`, PAGE_MARGIN, footerY, {
          width: pageWidth,
          align: "right",
        });
      }
      doc.end();
    } catch (error) {
      doc.destroy();
      reject(error);
    }
  });
}

async function generateInvoice(order) {
  if (!order || typeof order !== "object") {
    throw new AppError("Order not found.", 404);
  }
  assertInvoiceEligible(order);
  const number = invoiceNumber(order);
  const buffer = await drawInvoice(order, number);
  const filenameBase = number.replace(/[^a-z0-9._-]/gi, "-").slice(0, 120);
  return {
    buffer,
    invoiceNumber: number,
    filename: `${filenameBase}.pdf`,
  };
}

module.exports = {
  assertInvoiceEligible,
  generateInvoice,
  invoiceTotals,
  invoiceNumber,
};
