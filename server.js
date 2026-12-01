// Initialize Sentry before loading Express or any other application modules.
const Sentry = require("@sentry/node");
Sentry.init({
  dsn: process.env.SENTRY_DSN || "https://83be9c09b16a36e6746bc56c31b4c7b1@o4512200822816768.ingest.de.sentry.io/4512200936521808",
  sendDefaultPii: false,
  // Preserve the restrictive v10 collection defaults on Sentry v11.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: {
      request: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
      response: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] }
    },
    httpBodies: [],
    urlQueryParams: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    graphQL: { document: false, variables: false }
  }
});

const fs = require("fs");
const express = require("express");
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const path = require("path");
const crypto = require("crypto");
const { parsePhoneNumberFromString, getCountries, getCountryCallingCode } = require("libphonenumber-js");
const {
  normalizeNemerPrice,
  getPriceDecimalPlaces,
  getTierDiscount,
  getEffectiveDiscount,
  ceilPrice,
  validateRequestedQuantity,
  validateProductQuantity
} = require("./lib/store-calculations");

const {
  getNemerProducts,
  createNemerOrder,
  checkNemerOrders,
  getNemerProfile
} = require("./api");

const {
  query,
  withTransaction,
  initDb,
  getSetting,
  setSetting,
  createSession,
  getSession,
  deleteSession,
  createCustomerSession,
  getCustomerSession,
  deleteCustomerSession,
  cleanupSessions,
  cleanupNotifications
} = require("./db");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const PORT = process.env.PORT || 3000;
const PROFIT_RATE = Number(process.env.PROFIT_RATE || 10);
const NUMBER_PROFIT_RATE = Number(process.env.NUMBER_PROFIT_RATE || 10);
const STORE_NAME = process.env.STORE_NAME || "Nabd-Store";
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || "");
const ADMIN_SESSION_SECRET = String(
  process.env.ADMIN_SESSION_SECRET || crypto.randomBytes(32).toString("hex")
);

const adminSettings = {
  profit_rate: PROFIT_RATE,
  number_profit_rate: NUMBER_PROFIT_RATE,
  store_name: STORE_NAME,
  currency: process.env.CURRENCY || "USD",
  currency_decimals: 3,
  font_family: "Amasis MT Pro",
  dhikr_items: ["سبحان اللّٰه","الحمد للّٰه","لا إله إلا اللّٰه","اللّٰه أكبر"],
  credit_limit: 0,
  homepage_banners: []
};

// Failed admin-login attempts are persisted in Postgres so restarts do not reset lockouts.
const ADMIN_LOGIN_MAX_ATTEMPTS = 3;
const ADMIN_LOGIN_LOCKOUT_MS = 3 * 60 * 60 * 1000;
const ADMIN_LOGIN_LOCKOUT_HOURS = 3;
const customerLoginAttempts = new Map();
const orderRateLimits = new Map();
const googleOAuthStates = new Map();
const customerEmailVerificationRateLimits = new Map();
const COOKIE_SECURE = process.env.COOKIE_SECURE !== "false";
const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || "").trim();
const GOOGLE_CLIENT_SECRET = String(process.env.GOOGLE_CLIENT_SECRET || "").trim();
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || "https://nabd-store.onrender.com").replace(/\/$/, "");
const MAILJET_API_KEY = String(process.env.MAILJET_API_KEY || "").trim();
const MAILJET_SECRET_KEY = String(process.env.MAILJET_SECRET_KEY || "").trim();
const EMAIL_FROM = String(process.env.MAILJET_FROM_EMAIL || "").trim();

app.use(express.json({ limit: "8mb" }));

function requireSameOrigin(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();

  const origin = req.headers.origin;
  if (!origin) return res.status(403).json({ status: "ERROR", message: "مصدر الطلب غير معروف." });

  try {
    const originUrl = new URL(origin);
    const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const host = forwardedHost || String(req.headers.host || "").split(",")[0].trim();
    if (!host || originUrl.host !== host || !["http:", "https:"].includes(originUrl.protocol)) {
      return res.status(403).json({ status: "ERROR", message: "مصدر الطلب غير مسموح." });
    }
  } catch {
    return res.status(403).json({ status: "ERROR", message: "مصدر الطلب غير صالح." });
  }

  next();
}

app.use(requireSameOrigin);

function securityHeaders(res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'self'; form-action 'self' https://accounts.google.com; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; script-src-attr 'none'; connect-src 'self' https://accounts.google.com https://openidconnect.googleapis.com https://nemer-card.com; font-src 'self' data:;");
}

app.use((req, res, next) => {
  securityHeaders(res);
  next();
});

async function getLiraScopeRate() {
  const url = "https://lirascope.syria-cloud.sy/api/v1/rates/latest?currencies=USD&lang=ar";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { "Accept": "application/json" },
      cache: "no-store",
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error("LiraScope HTTP " + response.status);
    }
    const data = await response.json();
    const market = Array.isArray(data.marketRates)
      ? data.marketRates.find(rate => String(rate.currency).toUpperCase() === "USD")
      : null;
    const buy = Number(market?.buy);
    if (!Number.isFinite(buy) || buy <= 0) {
      throw new Error("LiraScope لم يُرجع سعر شراء صالح للدولار.");
    }
    const updatedRate = buy + 10;
    return {
      source: "LiraScope",
      currency: "USD",
      sourceType: "market",
      rateType: "buy",
      buy,
      added: 10,
      rate: updatedRate,
      timestampUtc: market?.timestampUtc || data.timestampUtc || null
    };
  } finally {
    clearTimeout(timeout);
  }
}

function clientIp(req) {
  return String(req.ip || req.socket.remoteAddress || "").trim();
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function hashEmailVerificationValue(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

async function sendMailjetEmail({to, subject, text, html, attachments = [], inlinedAttachments = []}) {
  if (!MAILJET_API_KEY || !MAILJET_SECRET_KEY || !EMAIL_FROM) {
    const error = new Error("خدمة البريد غير مهيأة. أضف MAILJET_API_KEY و MAILJET_SECRET_KEY و MAILJET_FROM_EMAIL في إعدادات Render.");
    error.statusCode = 503;
    throw error;
  }

  const message = {
    From: { Email: EMAIL_FROM, Name: STORE_NAME },
    To: [{ Email: String(to).trim() }],
    Subject: String(subject),
    TextPart: String(text || ""),
    HTMLPart: String(html || "")
  };
  if (attachments.length) message.Attachments = attachments;
  if (inlinedAttachments.length) message.InlinedAttachments = inlinedAttachments;

  const auth = Buffer.from(MAILJET_API_KEY + ":" + MAILJET_SECRET_KEY).toString("base64");
  const response = await fetch("https://api.mailjet.com/v3.1/send", {
    method: "POST",
    headers: {
      "Authorization": "Basic " + auth,
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    body: JSON.stringify({ Messages: [message] })
  });

  let data = null;
  try { data = await response.json(); } catch {}

  if (!response.ok) {
    const detail = data?.ErrorMessage || data?.message || data?.Messages?.[0]?.Errors?.[0]?.ErrorMessage;
    const error = new Error(String(detail || "تعذر إرسال البريد الإلكتروني عبر Mailjet."));
    error.statusCode = 502;
    throw error;
  }
  return data;
}

async function sendCustomerVerificationEmail(email, code) {
  const subject = "رمز التحقق من البريد الإلكتروني - Nabd-Store";
  const html = '<div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.9;color:#222"><h2 style="margin:0 0 14px">Nabd-Store</h2><p>رمز التحقق من بريدك الإلكتروني هو:</p><div style="font-size:30px;font-weight:800;letter-spacing:8px;margin:18px 0;padding:14px 18px;background:#f5f5f5;border-radius:12px;text-align:center">' + String(code) + '</div><p>صلاحية الرمز 10 دقائق. إذا لم تطلب إنشاء حساب، يمكنك تجاهل هذه الرسالة.</p></div>';

  await sendMailjetEmail({
    to: email,
    subject,
    text: "رمز التحقق من بريدك الإلكتروني في Nabd-Store هو: " + code + ". صلاحية الرمز 10 دقائق.",
    html
  });
}

function escapeHtmlEmail(value) {
  return String(value ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#039;");
}

async function sendBalanceDepositEmail({amount, customer, imageData, imageMime, imageName, currencyLabel = "دولار", methodLabel = "شام كاش"}) {
  const receiver = String(process.env.TRANSFER_RECEIVER_EMAIL || "").trim();
  if (!receiver) {
    const error = new Error("بريد استقبال الحوالات غير مهيأ على الخادم.");
    error.statusCode = 503;
    throw error;
  }

  const safeAmount = Number(amount).toFixed(2);
  const subject = "طلب إيداع رصيد - " + methodLabel + " " + currencyLabel + " - " + safeAmount + "$";
  const text =
    "طلب إيداع رصيد عبر " + methodLabel + " " + currencyLabel + "\n\n" +
    "المبلغ: $" + safeAmount + "\n" +
    "اسم العميل: " + String(customer.name || "") + "\n" +
    "ID العميل: " + String(customer.customer_number || "") + "\n" +
    "رقم الهاتف: " + String(customer.phone || "") + "\n" +
    "بريد العميل: " + String(customer.email || "") + "\n\n" +
    "تم إرفاق صورة الحوالة.";

  const inlineCid = "nabd-transfer-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex");
  const html =
    '<div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.9;color:#222">' +
    '<h2 style="margin:0 0 16px">طلب إيداع رصيد — ' + escapeHtmlEmail(methodLabel) + " " + escapeHtmlEmail(currencyLabel) + '</h2>' +
    '<p><strong>المبلغ:</strong> $' + safeAmount + '</p>' +
    '<p><strong>اسم العميل:</strong> ' + escapeHtmlEmail(customer.name || "") + '</p>' +
    '<p><strong>ID العميل:</strong> ' + escapeHtmlEmail(customer.customer_number || "") + '</p>' +
    '<p><strong>رقم الهاتف:</strong> ' + escapeHtmlEmail(customer.phone || "") + '</p>' +
    '<p><strong>بريد العميل:</strong> ' + escapeHtmlEmail(customer.email || "") + '</p>' +
    '<p><strong>صورة الحوالة:</strong></p>' +
    '<div style="margin:12px 0;padding:10px;background:#f5f5f5;border-radius:12px;text-align:center">' +
    '<img src="cid:' + inlineCid + '" alt="صورة الحوالة" style="display:block;max-width:100%;height:auto;margin:0 auto;border-radius:8px">' +
    '</div></div>';

  const base64 = String(imageData || "").split(",").pop();
  if (!base64) {
    const error = new Error("صورة الحوالة غير صالحة.");
    error.statusCode = 400;
    throw error;
  }

  const result = await sendMailjetEmail({
    to: receiver,
    subject,
    text,
    html,
    attachments: [{
      ContentType: String(imageMime || "application/octet-stream"),
      Filename: String(imageName || "transfer-image"),
      Base64Content: base64
    }],
    inlinedAttachments: [{
      ContentType: String(imageMime || "application/octet-stream"),
      Filename: String(imageName || "transfer-image"),
      ContentID: inlineCid,
      Base64Content: base64
    }]
  });

  const messageId = result?.Messages?.[0]?.To?.[0]?.MessageID ||
    result?.Messages?.[0]?.MessageID || null;

  console.log("Sham Cash balance deposit email accepted by Mailjet:", messageId || "accepted");
  return { id: messageId ? String(messageId) : null, statusCode: 200 };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return salt + ":" + hash;
}

function verifyPassword(password, stored) {
  const parts = String(stored || "").split(":");
  if (parts.length !== 2) return false;
  const actual = crypto.scryptSync(String(password), parts[0], 64).toString("hex");
  return actual.length === parts[1].length &&
    crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(parts[1]));
}

function cookieValue(req, name) {
  return req.headers.cookie?.split(";")
    .map(v => v.trim())
    .find(v => v.startsWith(name + "="))
    ?.split("=")
    .slice(1)
    .join("=") || null;
}

async function loadSettings() {
  adminSettings.credit_limit = Number(await getSetting("credit_limit", 0));
  if (!Number.isFinite(adminSettings.credit_limit) || adminSettings.credit_limit < 0) adminSettings.credit_limit = 0;
  adminSettings.profit_rate = Number(await getSetting("profit_rate", PROFIT_RATE));
  adminSettings.number_profit_rate = Number(await getSetting("number_profit_rate", NUMBER_PROFIT_RATE));
  adminSettings.store_name = await getSetting("store_name", STORE_NAME);
  adminSettings.currency = await getSetting("currency", process.env.CURRENCY || "USD");
  adminSettings.currency_decimals = Number(await getSetting("currency_decimals", 3));
  if (![2,3].includes(adminSettings.currency_decimals)) adminSettings.currency_decimals = 3;
  adminSettings.font_family = await getSetting("font_family", "Amasis MT Pro");
  if (!["Amasis MT Pro","Tahoma","Arial"].includes(adminSettings.font_family)) adminSettings.font_family = "Amasis MT Pro";
  const savedDhikr = await getSetting("dhikr_items", adminSettings.dhikr_items);
  try {
    const parsedDhikr = typeof savedDhikr === "string" ? JSON.parse(savedDhikr) : savedDhikr;
    adminSettings.dhikr_items = Array.isArray(parsedDhikr) && parsedDhikr.length
      ? parsedDhikr.map(item => String(item || "").trim()).filter(Boolean).slice(0, 12)
      : ["سبحان اللّٰه","الحمد للّٰه","لا إله إلا اللّٰه","اللّٰه أكبر"];
  } catch {
    adminSettings.dhikr_items = ["سبحان اللّٰه","الحمد للّٰه","لا إله إلا اللّٰه","اللّٰه أكبر"];
  }
  const savedBanners = await getSetting("homepage_banners", []);
  try {
    const parsedBanners = typeof savedBanners === "string" ? JSON.parse(savedBanners) : savedBanners;
    adminSettings.homepage_banners = Array.isArray(parsedBanners)
      ? parsedBanners.filter(item => item && Number.isInteger(Number(item.slot)) && Number(item.slot) >= 1 && Number(item.slot) <= 3 && typeof item.key === "string" && typeof item.url === "string").slice(0, 3).sort((a, b) => Number(a.slot) - Number(b.slot))
      : [];
  } catch {
    adminSettings.homepage_banners = [];
  }
}
function getHomepageBannerStorage() {
  const endpoint = String(process.env.AWS_ENDPOINT_URL_S3 || "").trim();
  const accessKeyId = String(process.env.AWS_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(process.env.AWS_SECRET_ACCESS_KEY || "").trim();
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    const error = new Error("تخزين إعلانات الواجهة غير مهيأ على الخادم.");
    error.code = "BANNER_STORAGE_NOT_CONFIGURED";
    throw error;
  }
  return {
    client: new S3Client({
      region: process.env.AWS_REGION || "eu-central-1",
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey }
    }),
    endpoint: endpoint.replace(/\/$/, "")
  };
}

function getHomepageBannerPublicUrl(endpoint, key) {
  return endpoint + "/homepage-banners/" + key.split("/").map(encodeURIComponent).join("/");
}

async function deleteHomepageBannerObject(key) {
  const storage = getHomepageBannerStorage();
  await storage.client.send(new DeleteObjectCommand({ Bucket: "homepage-banners", Key: key }));
}

function isNumberProduct(product) {
  const text = String(product?.category_name || "") + " " + String(product?.name || "");
  return /\b(numbers?|number|whatsapp|facebook|gmail|icloud|instagram|imo)\b|أرقام|رقم|واتساب|فيسبوك|جيميل|ايكلاود|آي كلاود|انستغرام|إنستغرام|ايمو/i.test(text);
}

function getProductProfitRate(product) {
  return isNumberProduct(product)
    ? Number(adminSettings.number_profit_rate || 0)
    : Number(adminSettings.profit_rate || 0);
}

function adminToken() {
  return crypto.createHmac("sha256", ADMIN_SESSION_SECRET)
    .update(crypto.randomUUID() + ":" + Date.now())
    .digest("hex");
}

async function adminAuth(req) {
  const token = cookieValue(req, "nabd_admin_session");
  if (!token) return null;
  const session = await getSession(token);
  return session ? { token, session } : null;
}

function googleRedirectUri() {
  return PUBLIC_BASE_URL + "/api/customer/google/callback";
}

function parseCustomerPhone(value) {
  const raw = String(value || "").trim();
  if (!raw) return { phone: "", country: "" };
  const parsed = parsePhoneNumberFromString(raw);
  if (!parsed || !parsed.isValid()) return null;
  return {
    phone: parsed.number,
    country: parsed.country ? (new Intl.DisplayNames(["ar"], {type:"region"}).of(parsed.country) || parsed.country) : "",
    country_code: parsed.country || ""
  };
}

async function customerAuth(req) {
  const token = cookieValue(req, "nabd_customer_session");
  if (!token) return null;
  const session = await getCustomerSession(token);
  return session ? { token, session } : null;
}

async function requireAdmin(req, res, next) {
  securityHeaders(res);
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    return res.status(503).json({
      status: "ERROR",
      message: "بيانات مالك لوحة الإدارة غير مهيأة على الخادم."
    });
  }
  try {
    const auth = await adminAuth(req);
    if (!auth) {
      if (req.path === "/admin" || req.path === "/admin/index.html" || req.path === "/Chvcdh678gjFbC55Z6gj5ho7" || req.path === "/Chvcdh678gjFbC55Z6gj5ho7/" || req.path === "/Chvcdh678gjFbC55Z6gj5ho7/index.html") {
        return res.redirect("/Chvcdh678gjFbC55Z6gj5ho7/login.html");
      }
      return res.status(401).json({
        status: "ERROR",
        message: "تسجيل الدخول إلى لوحة الإدارة مطلوب."
      });
    }
    next();
  } catch {
    res.status(401).json({ status: "ERROR", message: "جلسة الإدارة غير صالحة." });
  }
}

async function requireCustomer(req, res, next) {
  try {
    const auth = await customerAuth(req);
    if (!auth) {
      return res.status(401).json({
        status: "ERROR",
        message: "يجب تسجيل الدخول بحساب العميل."
      });
    }
    req.customer = auth.session;
    req.customerSessionToken = auth.token;
    next();
  } catch {
    res.status(401).json({ status: "ERROR", message: "جلسة العميل غير صالحة." });
  }
}

async function requireCompleteCustomer(req, res, next) {
  try {
    const auth = await customerAuth(req);
    if (!auth) {
      return res.status(401).json({ status: "ERROR", message: "يجب تسجيل الدخول بحساب العميل." });
    }
    const result = await query("SELECT name,phone FROM customers WHERE customer_id=$1", [auth.session.customer_id]);
    const customer = result.rows[0];
    if (!customer) return res.status(401).json({ status: "ERROR", message: "الحساب غير موجود." });
    const phone = parseCustomerPhone(customer.phone);
    const name = String(customer.name || "").trim();
    if (name.length < 2 || name.length > 80 || !phone || !phone.phone) {
      return res.status(428).json({
        status: "ERROR",
        code: "PROFILE_INCOMPLETE",
        message: "أكمل اسمك ورقم هاتفك أولًا للمتابعة.",
        profile_url: "/customer-profile.html"
      });
    }
    req.customer = auth.session;
    req.customerSessionToken = auth.token;
    next();
  } catch (error) {
    console.error("Customer profile guard error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر التحقق من الملف الشخصي." });
  }
}

/* =========================
   ADMIN LOGIN
========================= */

app.post("/api/admin/login", async (req, res) => {
  securityHeaders(res);
  const ip = clientIp(req);
  const ipHash = crypto.createHmac("sha256", ADMIN_SESSION_SECRET).update(ip).digest("hex");

  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    return res.status(503).json({
      status: "ERROR",
      message: "بيانات مالك الإدارة غير مهيأة على الخادم."
    });
  }

  // Persist lockout state in Postgres, keyed by a keyed hash of the client IP.
  // This keeps the limit effective across Render restarts and avoids storing raw IP addresses.
  let lockout;
  try {
    const result = await query(
      "SELECT failed_attempts, blocked_until, (blocked_until > NOW()) AS is_blocked, GREATEST(0, CEIL(EXTRACT(EPOCH FROM (blocked_until - NOW()))))::int AS retry_after_seconds FROM admin_login_attempts WHERE ip_hash=$1",
      [ipHash]
    );
    lockout = result.rows[0] || null;
  } catch (error) {
    console.error("Admin login limiter database error:", error);
    return res.status(503).json({
      status: "ERROR",
      message: "تعذر التحقق من حماية تسجيل الدخول. حاول لاحقًا."
    });
  }

  if (lockout?.is_blocked) {
    const retryAfter = Math.max(1, Number(lockout.retry_after_seconds || 1));
    const retryHours = Math.floor(retryAfter / 3600);
    const retryMinutes = Math.max(1, Math.ceil((retryAfter % 3600) / 60));
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      status: "ERROR",
      message: retryHours > 0
        ? `تم إيقاف محاولات الدخول بعد 3 محاولات فاشلة. حاول بعد ${retryHours} ساعة و${retryMinutes} دقيقة.`
        : `تم إيقاف محاولات الدخول بعد 3 محاولات فاشلة. حاول بعد ${retryMinutes} دقيقة.`
    });
  }

  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!safeEqual(email, ADMIN_EMAIL) || !safeEqual(password, ADMIN_PASSWORD)) {
    try {
      const result = await query(
        `INSERT INTO admin_login_attempts (ip_hash, failed_attempts, last_attempt_at, blocked_until)
         VALUES ($1, 1, NOW(), NULL)
         ON CONFLICT (ip_hash) DO UPDATE SET
           failed_attempts = CASE
             WHEN admin_login_attempts.blocked_until IS NOT NULL AND admin_login_attempts.blocked_until <= NOW() THEN 1
             WHEN admin_login_attempts.last_attempt_at < NOW() - INTERVAL '3 hours' THEN 1
             ELSE admin_login_attempts.failed_attempts + 1
           END,
           last_attempt_at = NOW(),
           blocked_until = CASE
             WHEN (CASE
               WHEN admin_login_attempts.blocked_until IS NOT NULL AND admin_login_attempts.blocked_until <= NOW() THEN 1
               WHEN admin_login_attempts.last_attempt_at < NOW() - INTERVAL '3 hours' THEN 1
               ELSE admin_login_attempts.failed_attempts + 1
             END) >= $2 THEN NOW() + INTERVAL '3 hours'
             ELSE NULL
           END
         RETURNING failed_attempts, blocked_until, (blocked_until > NOW()) AS is_blocked`,
        [ipHash, ADMIN_LOGIN_MAX_ATTEMPTS]
      );
      const attempt = result.rows[0];
      if (attempt?.is_blocked) {
        res.setHeader("Retry-After", String(Math.ceil(ADMIN_LOGIN_LOCKOUT_MS / 1000)));
        return res.status(429).json({          status: "ERROR",
          message: "تم إيقاف محاولات الدخول بعد 3 محاولات فاشلة. مدة الحظر 3 ساعات."
        });
      }
    } catch (error) {
      console.error("Failed to record admin login attempt:", error);
      return res.status(503).json({
        status: "ERROR",
        message: "تعذر تسجيل محاولة الدخول والتحقق من الحماية. حاول لاحقًا."
      });
    }

    return res.status(401).json({
      status: "ERROR",
      message: "البريد الإلكتروني أو كلمة المرور غير صحيحة."
    });
  }

  try {
    await query("DELETE FROM admin_login_attempts WHERE ip_hash=$1", [ipHash]);
    const token = adminToken();
    await createSession(token, new Date(Date.now() + 24 * 60 * 60 * 1000));

    res.setHeader(
      "Set-Cookie",
      "nabd_admin_session=" + token +
      "; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400" +
      (COOKIE_SECURE ? "; Secure" : "")
    );

    res.json({ status: "OK", admin: { email: ADMIN_EMAIL } });
  } catch (error) {
    console.error("Admin login session error:", error);
    res.status(503).json({
      status: "ERROR",
      message: "تعذر إنشاء جلسة الإدارة. حاول لاحقًا."
    });
  }
});

app.get("/api/exchange-rate", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  try {
    const rate = await getLiraScopeRate();
    res.json({ status: "OK", rate });
  } catch (error) {
    console.error("LiraScope rate error:", error);
    res.status(502).json({
      status: "ERROR",
      message: "تعذر الحصول على سعر الصرف الحالي من LiraScope."
    });
  }
});

app.get("/api/admin/auth/me", requireAdmin, (req, res) => {
  res.json({ status: "OK", admin: { email: ADMIN_EMAIL } });
});

app.post("/api/admin/logout", requireAdmin, async (req, res) => {
  const auth = await adminAuth(req);
  if (auth) await deleteSession(auth.token);
  res.setHeader(
    "Set-Cookie",
    "nabd_admin_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0" +
    (process.env.NODE_ENV === "production" ? "; Secure" : "")
  );
  res.json({ status: "OK" });
});

const balanceDepositRateLimits = new Map();

/* =========================
   CUSTOMER AUTH
========================= */

app.get("/api/customer/me", requireCustomer, async (req, res) => {
  try {
    const result = await query(
      "SELECT customer_id,customer_number,name,email,balance FROM customers WHERE customer_id=$1",
      [req.customer.customer_id]
    );
    if (!result.rows[0]) return res.status(404).json({ status: "ERROR", message: "الحساب غير موجود." });
    const customer = result.rows[0];
    res.json({
      status: "OK",
      customer: {
        customer_id: String(customer.customer_id),
        customer_number: Number(customer.customer_number),
        name: customer.name,
        email: customer.email,
        balance: Number(customer.balance || 0)
      }
    });
  } catch (error) {
    console.error("Customer me error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر تحميل بيانات الحساب." });
  }
});

async function processBalanceDeposit(req, res, currencyLabel, endpointLabel, methodLabel = "شام كاش") {
  try {
    const amount = Number(req.body?.amount);
    const imageData = String(req.body?.image_data || "").trim();
    const imageMime = String(req.body?.image_mime || "").trim().toLowerCase();
    const imageNameRaw = String(req.body?.image_name || "transfer-receipt").trim();
    if (!Number.isFinite(amount) || amount < 1) return res.status(400).json({ status: "ERROR", message: "الحد الأدنى للإيداع هو 1 دولار." });
    if (amount > 100000) return res.status(400).json({ status: "ERROR", message: "المبلغ المدخل كبير جدًا." });
    if (!/^image\/(jpeg|png|webp)$/.test(imageMime)) return res.status(400).json({ status: "ERROR", message: "ارفع صورة بصيغة JPG أو PNG أو WEBP." });
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imageData)) return res.status(400).json({ status: "ERROR", message: "صورة الحوالة غير صالحة." });
    if (imageData.length > 7 * 1024 * 1024) return res.status(413).json({ status: "ERROR", message: "حجم صورة الحوالة كبير جدًا." });
    const customerResult = await query("SELECT customer_id,customer_number,name,email,phone,balance FROM customers WHERE customer_id=$1 AND active=true",[req.customer.customer_id]);
    const customer = customerResult.rows[0];
    if (!customer) return res.status(401).json({ status: "ERROR", message: "جلسة العميل غير صالحة." });
    const last = balanceDepositRateLimits.get(String(customer.customer_id)) || 0;
    if (Date.now() - last < 30 * 1000) return res.status(429).json({ status: "ERROR", message: "انتظر قليلًا قبل إرسال طلب إيداع جديد." });
    balanceDepositRateLimits.set(String(customer.customer_id), Date.now());
    const imageName = imageNameRaw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "transfer-receipt";
    await sendBalanceDepositEmail({ amount, customer, imageData, imageMime, imageName, currencyLabel, methodLabel, endpointLabel });
    res.json({ status: "OK", message: "تم إرسال طلب الإيداع بنجاح. ستتم مراجعة الحوالة وإضافة الرصيد من الإدارة." });
  } catch (error) {
    console.error(endpointLabel + " balance deposit error:", error);
    res.status(error.statusCode || 500).json({ status: "ERROR", message: error.message || "تعذر إرسال طلب الإيداع." });
  }
}

app.post("/api/customer/balance-deposit/sham-dollar", requireCompleteCustomer, async (req, res) => {
  await processBalanceDeposit(req, res, "دولار", "Sham Cash dollar", "Sham Cash");
});

app.post("/api/customer/balance-deposit/sham-syp", requireCompleteCustomer, async (req, res) => {
  await processBalanceDeposit(req, res, "سوري", "Sham Cash Syrian", "Sham Cash");
});

app.post("/api/customer/balance-deposit/binance-usdt-trc20", requireCompleteCustomer, async (req, res) => {
  await processBalanceDeposit(req, res, "USDT", "Binance USDT TRC20", "Binance");
});

app.post("/api/customer/balance-deposit/binance-usdt-peb20", requireCompleteCustomer, async (req, res) => {
  await processBalanceDeposit(req, res, "USDT", "Binance USDT PEB20", "Binance");
});

app.post("/api/customer/balance-deposit/syriatel-cash", requireCompleteCustomer, async (req, res) => {
  await processBalanceDeposit(req, res, "سوري", "Syriatel Cash", "Syriatel Cash");
});


app.post("/api/customer/email/send-code", async (req, res) => {
  try {
    const email=String(req.body?.email||"").trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({status:"ERROR",message:"البريد الإلكتروني غير صحيح."});
    const exists=await query("SELECT customer_id FROM customers WHERE LOWER(email)=LOWER($1)",[email]);
    if (exists.rows[0]) return res.status(409).json({status:"ERROR",message:"البريد الإلكتروني مستخدم بالفعل."});
    const now=Date.now(), lastSentAt=customerEmailVerificationRateLimits.get(email)||0;
    if (now-lastSentAt<60000) return res.status(429).json({status:"ERROR",message:"انتظر دقيقة قبل طلب رمز جديد."});
    const code=String(crypto.randomInt(100000,1000000));
    await sendCustomerVerificationEmail(email,code);
    const verificationToken=crypto.randomBytes(32).toString("hex");
    await query("INSERT INTO customer_email_verifications(email,code_hash,verification_token_hash,expires_at,attempts,verified_at,updated_at) VALUES($1,$2,$3,NOW()+INTERVAL '10 minutes',0,NULL,NOW()) ON CONFLICT(email) DO UPDATE SET code_hash=EXCLUDED.code_hash,verification_token_hash=EXCLUDED.verification_token_hash,expires_at=EXCLUDED.expires_at,attempts=0,verified_at=NULL,updated_at=NOW()",[email,hashEmailVerificationValue(code),hashEmailVerificationValue(verificationToken)]);
    customerEmailVerificationRateLimits.set(email,now);
    res.json({status:"OK",message:"تم إرسال رمز التحقق إلى بريدك الإلكتروني."});
  } catch(error) {
    console.error("Customer verification email error:",error);
    res.status(error.statusCode||500).json({status:"ERROR",message:error.message||"تعذر إرسال رمز التحقق."});
  }
});

app.post("/api/customer/email/verify-code", async (req, res) => {
  try {
    const email=String(req.body?.email||"").trim().toLowerCase(), code=String(req.body?.code||"").trim();
    if (!/^\S+@\S+\.\S+$/.test(email)||!/^\d{6}$/.test(code)) return res.status(400).json({status:"ERROR",message:"أدخل البريد ورمز التحقق المكوّن من 6 أرقام."});
    const result=await query("SELECT email,code_hash,verification_token_hash,expires_at,attempts,verified_at FROM customer_email_verifications WHERE email=$1",[email]);
    const verification=result.rows[0];
    if (!verification||new Date(verification.expires_at).getTime()<=Date.now()) return res.status(400).json({status:"ERROR",message:"رمز التحقق منتهي أو غير موجود. أرسل رمزًا جديدًا."});
    if (verification.verified_at) return res.status(400).json({status:"ERROR",message:"تم التحقق من هذا البريد مسبقًا. تابع التسجيل."});
    if (Number(verification.attempts||0)>=5) return res.status(429).json({status:"ERROR",message:"تم تجاوز عدد محاولات التحقق. أرسل رمزًا جديدًا."});
    if (!safeEqual(hashEmailVerificationValue(code),verification.code_hash)) {
      await query("UPDATE customer_email_verifications SET attempts=attempts+1,updated_at=NOW() WHERE email=$1",[email]);
      return res.status(400).json({status:"ERROR",message:"رمز التحقق غير صحيح."});
    }
    const verificationToken=crypto.randomBytes(32).toString("hex");
    await query("UPDATE customer_email_verifications SET verification_token_hash=$1,verified_at=NOW(),updated_at=NOW() WHERE email=$2",[hashEmailVerificationValue(verificationToken),email]);
    res.json({status:"OK",verification_token:verificationToken});
  } catch(error) {
    console.error("Customer verification code error:",error);
    res.status(500).json({status:"ERROR",message:"تعذر التحقق من الرمز."});
  }
});

app.post("/api/customer/register", async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const verificationToken = String(req.body?.verification_token || "").trim();

    if (name.length < 2 || name.length > 80) {
      return res.status(400).json({ status: "ERROR", message: "الاسم غير صالح." });
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ status: "ERROR", message: "البريد الإلكتروني غير صحيح." });
    }
    if (password.length < 8 || password.length > 200) {
      return res.status(400).json({
        status: "ERROR",
        message: "كلمة المرور يجب أن تكون بين 8 و200 حرف."
      });
    }

    if (!verificationToken) return res.status(400).json({status:"ERROR",message:"يجب التحقق من البريد الإلكتروني أولًا."});

    const verificationResult=await query("SELECT verification_token_hash,expires_at,verified_at FROM customer_email_verifications WHERE email=$1",[email]);
    const verification=verificationResult.rows[0];
    if (!verification||!verification.verified_at||!verification.verification_token_hash||new Date(verification.expires_at).getTime()<=Date.now()||!safeEqual(hashEmailVerificationValue(verificationToken),verification.verification_token_hash)) {
      return res.status(400).json({status:"ERROR",message:"تحقق من بريدك الإلكتروني قبل إنشاء الحساب."});
    }

    const exists = await query(
      "SELECT customer_id FROM customers WHERE LOWER(email)=LOWER($1)",
      [email]
    );
    if (exists.rows[0]) {
      return res.status(409).json({
        status: "ERROR",
        message: "البريد الإلكتروني مستخدم بالفعل."
      });
    }

    const customerId = "CUS-" + crypto.randomUUID();
    const inserted = await query(
      "INSERT INTO customers(customer_id,name,email,password_hash) VALUES($1,$2,$3,$4) RETURNING customer_number",
      [customerId, name, email, hashPassword(password)]
    );
    const customerNumber = inserted.rows[0].customer_number;
    await query("DELETE FROM customer_email_verifications WHERE email=$1",[email]);

    const token = crypto.randomBytes(32).toString("hex");
    await createCustomerSession(
      token,
      customerId,
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    );

    res.setHeader(
      "Set-Cookie",
      "nabd_customer_session=" + token +
      "; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000" +
      (process.env.NODE_ENV === "production" ? "; Secure" : "")
    );

    res.status(201).json({
      status: "OK",
      customer: { customer_id: String(customerNumber), customer_number: Number(customerNumber), name, email }
    });
  } catch (error) {
    console.error("Customer register error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر إنشاء الحساب." });
  }
});

app.post("/api/customer/login", async (req, res) => {
  const ip = clientIp(req);
  const attempt = customerLoginAttempts.get(ip) || { count: 0, blockedUntil: 0 };

  if (attempt.blockedUntil > Date.now()) {
    return res.status(429).json({
      status: "ERROR",
      message: "محاولات تسجيل الدخول كثيرة. حاول لاحقًا."
    });
  }

  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const result = await query(
      "SELECT customer_id,customer_number,name,email,password_hash,active FROM customers WHERE LOWER(email)=LOWER($1)",
      [email]
    );
    const customer = result.rows[0];

    if (!customer || !customer.active || !verifyPassword(password, customer.password_hash)) {
      attempt.count += 1;
      if (attempt.count >= 5) {
        attempt.count = 0;
        attempt.blockedUntil = Date.now() + 15 * 60 * 1000;
      }
      customerLoginAttempts.set(ip, attempt);
      return res.status(401).json({
        status: "ERROR",
        message: "البريد الإلكتروني أو كلمة المرور غير صحيحة."
      });
    }

    customerLoginAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    await createCustomerSession(
      token,
      customer.customer_id,
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    );

    res.setHeader(
      "Set-Cookie",
      "nabd_customer_session=" + token +
      "; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000" +
      (process.env.NODE_ENV === "production" ? "; Secure" : "")
    );

    res.json({
      status: "OK",
      customer: {
        customer_id: String(customer.customer_number),
        customer_number: Number(customer.customer_number),
        name: customer.name,
        email: customer.email
      }
    });
  } catch (error) {
    console.error("Customer login error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر تسجيل الدخول." });
  }
});

app.get("/api/customer/countries", (req, res) => {
  const countries = getCountries().map(country => ({
    country,
    calling_code: "+" + getCountryCallingCode(country),
    flag: country.replace(/./g, char => String.fromCodePoint(char.charCodeAt(0) + 127397))
  }));
  countries.sort((a, b) => a.calling_code.localeCompare(b.calling_code) || a.country.localeCompare(b.country));
  res.json({ status: "OK", countries });
});

app.get("/api/customer/phone-country", requireCustomer, (req, res) => {
  const phoneData = parseCustomerPhone(req.query?.phone);
  if (!phoneData) return res.status(400).json({ status: "ERROR", message: "رقم الهاتف غير صحيح." });
  res.json({ status: "OK", country: phoneData.country });
});

app.put("/api/customer/profile", requireCustomer, async (req, res) => {
  const phoneData = parseCustomerPhone(req.body?.phone);
  if (!phoneData || !phoneData.phone) {
    return res.status(400).json({ status: "ERROR", message: "رقم الهاتف مطلوب وغير صحيح. استخدم الرقم بصيغة دولية مثل +963..." });
  }
  const name = String(req.body?.name || "").trim();
  if (name.length < 2 || name.length > 80) {
    return res.status(400).json({ status: "ERROR", message: "الاسم غير صالح." });
  }
  const result = await query(
    "UPDATE customers SET name=$1,phone=$2,phone_country=$3,updated_at=NOW() WHERE customer_id=$4 RETURNING customer_id,customer_number,name,email,phone,phone_country,balance,orders_count,discount,created_at",
    [name, phoneData.phone, phoneData.country, req.customer.customer_id]
  );
  if (!result.rows[0]) return res.status(404).json({ status: "ERROR", message: "الحساب غير موجود." });
  const customer = result.rows[0];
  const parsedPhone = parseCustomerPhone(customer.phone);
  customer.phone_country_code = parsedPhone?.country_code || "";
  customer.customer_id = String(customer.customer_number);
  customer.customer_number = Number(customer.customer_number);
  customer.profile_complete = true;
  res.json({ status: "OK", customer });
});

app.put("/api/customer/avatar", requireCustomer, async (req, res) => {
  try {
    const avatar = String(req.body?.avatar_url || "").trim();
    if (!avatar) return res.status(400).json({ status: "ERROR", message: "اختر صورة أولًا." });
    if (avatar.length > 500000) return res.status(413).json({ status: "ERROR", message: "حجم الصورة كبير جدًا." });
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(avatar)) {
      return res.status(400).json({ status: "ERROR", message: "صيغة الصورة غير مدعومة." });
    }
    const base64 = avatar.slice(avatar.indexOf(",") + 1);
    const bytes = Buffer.from(base64, "base64");
    if (!bytes.length || bytes.length > 350000) {
      return res.status(413).json({ status: "ERROR", message: "حجم الصورة كبير جدًا." });
    }
    const result = await query(
      "UPDATE customers SET avatar_url=$1,updated_at=NOW() WHERE customer_id=$2 RETURNING customer_id,customer_number,name,email,phone,phone_country,avatar_url,balance,orders_count,discount,created_at",
      [avatar, req.customer.customer_id]
    );
    if (!result.rows[0]) return res.status(404).json({ status: "ERROR", message: "الحساب غير موجود." });
    const customer = result.rows[0];
    const parsedPhone = parseCustomerPhone(customer.phone);
    customer.phone_country_code = parsedPhone?.country_code || "";
    customer.customer_id = String(customer.customer_number);
    customer.customer_number = Number(customer.customer_number);
    res.json({ status: "OK", customer });
  } catch (error) {
    console.error("Customer avatar error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر حفظ الصورة الشخصية." });
  }
});

app.delete("/api/customer/avatar", requireCustomer, async (req, res) => {
  try {
    const result = await query(
      "UPDATE customers SET avatar_url=NULL,updated_at=NOW() WHERE customer_id=$1 RETURNING customer_id,customer_number,name,email,phone,phone_country,avatar_url,balance,orders_count,discount,created_at",
      [req.customer.customer_id]
    );
    if (!result.rows[0]) return res.status(404).json({ status: "ERROR", message: "الحساب غير موجود." });
    const customer = result.rows[0];
    customer.customer_id = String(customer.customer_number);
    customer.customer_number = Number(customer.customer_number);
    res.json({ status: "OK", customer });
  } catch (error) {
    console.error("Customer avatar delete error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر حذف الصورة الشخصية." });
  }
});

app.get("/api/customer/auth/me", requireCustomer, async (req, res) => {
  const result = await query(
    "SELECT customer_id,customer_number,name,email,phone,phone_country,avatar_url,balance,orders_count,discount,created_at FROM customers WHERE customer_id=$1",
    [req.customer.customer_id]
  );
  if (!result.rows[0]) {
    return res.status(401).json({ status: "ERROR", message: "الحساب غير موجود." });
  }
  const customer = result.rows[0];
  const spendResult = await query(
    "SELECT COALESCE(SUM(price),0) AS spend FROM orders WHERE customer_id=$1 AND status NOT IN ('failed','rejected','cancelled','canceled','error')",
    [customer.customer_id]
  );
  const tierDiscount = getTierDiscount(Number(spendResult.rows[0]?.spend || 0));
  customer.effective_discount = getEffectiveDiscount(tierDiscount, Number(customer.discount || 0));
  const parsedPhone = parseCustomerPhone(customer.phone);
  customer.phone_country_code = parsedPhone?.country_code || "";
  const customerName = String(customer.name || "").trim();
  customer.profile_complete = customerName.length >= 2 && customerName.length <= 80 && Boolean(parsedPhone && parsedPhone.phone);
  customer.customer_id = String(customer.customer_number);
  customer.customer_number = Number(customer.customer_number);
  res.json({ status: "OK", customer });
});

app.get("/api/customer/google", (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(503).send("تسجيل الدخول عبر Google غير مهيأ بعد.");
  const state = crypto.randomBytes(32).toString("hex");
  googleOAuthStates.set(state, Date.now() + 10 * 60 * 1000);
  res.setHeader("Set-Cookie", "nabd_google_oauth_state=" + state + "; HttpOnly; Path=/api/customer/google; SameSite=Lax; Max-Age=600" + (COOKIE_SECURE ? "; Secure" : ""));
  const redirectUri = googleRedirectUri();
  const params = new URLSearchParams({client_id:GOOGLE_CLIENT_ID,redirect_uri:redirectUri,response_type:"code",scope:"openid email profile",state,access_type:"online",prompt:"select_account"});
  res.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + params.toString());
});

app.get("/api/customer/google/callback", async (req, res) => {
  const state = String(req.query.state || "");
  const expires = googleOAuthStates.get(state);
  const stateCookie = cookieValue(req, "nabd_google_oauth_state");
  googleOAuthStates.delete(state);
  res.setHeader("Set-Cookie", "nabd_google_oauth_state=; HttpOnly; Path=/api/customer/google; SameSite=Lax; Max-Age=0" + (COOKIE_SECURE ? "; Secure" : ""));
  if (!expires || expires < Date.now() || !stateCookie || !safeEqual(state, stateCookie) || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(400).send("جلسة Google غير صالحة أو تسجيل الدخول غير مهيأ.");
  try {
    const redirectUri = googleRedirectUri();
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({code:String(req.query.code||""),client_id:GOOGLE_CLIENT_ID,client_secret:GOOGLE_CLIENT_SECRET,redirect_uri:redirectUri,grant_type:"authorization_code"})});
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok || !tokens.access_token) throw new Error("تعذر الحصول على رمز Google.");
    const userResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo",{headers:{Authorization:"Bearer "+tokens.access_token}});
    const googleUser = await userResponse.json();
    if (!userResponse.ok || !googleUser.email) throw new Error("تعذر قراءة حساب Google.");
    const email = String(googleUser.email).trim().toLowerCase();
    let result = await query("SELECT customer_id,customer_number,name,email,active FROM customers WHERE LOWER(email)=LOWER($1)",[email]);
    let customer = result.rows[0];
    if (customer && !customer.active) return res.status(403).send("هذا الحساب غير فعال.");
    if (!customer) {
      const internalId = "CUS-" + crypto.randomUUID();
      result = await query("INSERT INTO customers(customer_id,name,email,password_hash) VALUES($1,$2,$3,NULL) RETURNING customer_id,customer_number,name,email,active",[internalId,String(googleUser.name||"عميل").slice(0,80),email]);
      customer = result.rows[0];
    }
    const token = crypto.randomBytes(32).toString("hex");
    await createCustomerSession(token, customer.customer_id, new Date(Date.now()+30*24*60*60*1000));
    res.setHeader("Set-Cookie","nabd_customer_session="+token+"; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000"+(COOKIE_SECURE?"; Secure":""));
    res.redirect("/customer-profile.html");
  } catch (error) {
    console.error("Google login error:", error);
    res.status(500).send("تعذر تسجيل الدخول عبر Google.");
  }
});

app.post("/api/customer/logout", requireCustomer, async (req, res) => {
  await deleteCustomerSession(req.customerSessionToken);
  res.setHeader(
    "Set-Cookie",
    "nabd_customer_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0" +
    (process.env.NODE_ENV === "production" ? "; Secure" : "")
  );
  res.json({ status: "OK" });
});

app.get("/api/customer/orders", requireCompleteCustomer, async (req, res) => {
  try {
    const result = await query(
      "SELECT id,order_id,product_id,product_name,api_price,price,discount,status,order_params,nemer_response,created_at FROM orders WHERE customer_id=$1 ORDER BY created_at DESC",
      [req.customer.customer_id]
    );
    res.json({ status: "OK", orders: result.rows });
  } catch (error) {
    console.error("Customer orders error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر تحميل طلباتك." });
  }
});

/* =========================
   ADMIN API========================= */

app.use("/api/admin", requireAdmin);

app.get("/api/admin/dashboard", async (req, res) => {
  try {
    const [profileResult, statsResult, recentResult] = await Promise.allSettled([
      getNemerProfile(),
      query(`
        SELECT
          (SELECT COUNT(*) FROM customers) AS customers,
          (SELECT COUNT(*) FROM orders) AS orders,
          (SELECT COUNT(*) FROM orders
            WHERE LOWER(COALESCE(status,'')) IN ('success','successful','completed','complete','done','delivered','ok')
          ) AS successful_orders,
          (SELECT COUNT(*) FROM orders
            WHERE LOWER(COALESCE(status,'')) IN ('failed','rejected','cancelled','canceled','error')
          ) AS failed_orders,
          COALESCE((SELECT SUM(balance) FROM customers),0) AS customer_balance,
          COALESCE((
            SELECT SUM(price) FROM orders
            WHERE LOWER(COALESCE(status,'')) IN ('success','successful','completed','complete','done','delivered','ok')
          ),0) AS sales,
          COALESCE((
            SELECT SUM(profit) FROM orders
            WHERE LOWER(COALESCE(status,'')) IN ('success','successful','completed','complete','done','delivered','ok')
          ),0) AS profit
      `),
      query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 8")
    ]);

    if (statsResult.status === "rejected") {
      console.error("Admin dashboard database error:", statsResult.reason);
      return res.status(503).json({
        status: "ERROR",
        code: "DATABASE_UNAVAILABLE",
        message: "تعذر الاتصال بقاعدة بيانات المتجر."
      });
    }

    let apiBalance = null;
    if (profileResult.status === "fulfilled") {
      const profile = profileResult.value;
      const rawBalance =
        profile?.balance ??
        profile?.data?.balance ??
        profile?.data?.data?.balance ??
        profile?.wallet?.balance ??
        profile?.data?.wallet?.balance ??
        null;
      const parsedBalance = Number(rawBalance);
      if (Number.isFinite(parsedBalance)) apiBalance = parsedBalance;
    } else {
      console.error("Admin Nemer profile error:", profileResult.reason?.message || profileResult.reason);
    }

    try {
      await loadSettings();
    } catch (settingsError) {
      console.error("Admin settings database error:", settingsError);
      return res.status(503).json({
        status: "ERROR",
        code: "DATABASE_UNAVAILABLE",
        message: "تعذر تحميل إعدادات لوحة الإدارة من قاعدة البيانات."
      });
    }

    const row = statsResult.value.rows[0] || {};
    const recent = recentResult.status === "fulfilled" ? recentResult.value.rows : [];

    res.json({
      status: "OK",
      total_customers: Number(row.customers || 0),
      total_orders: Number(row.orders || 0),
      total_successful_orders: Number(row.successful_orders || 0),
      total_customer_balance: Number(Number(row.customer_balance || 0).toFixed(12)),
      failed_orders: Number(row.failed_orders || 0),
      total_sales: Number(Number(row.sales || 0).toFixed(12)),
      total_profit: Number(Number(row.profit || 0).toFixed(12)),
      api_balance: apiBalance,
      api_balance_available: apiBalance !== null,
      recent_orders: recent,
      settings: adminSettings
    });
  } catch (error) {
    console.error("Admin dashboard error:", error);
    res.status(500).json({
      status: "ERROR",
      code: "ADMIN_DASHBOARD_ERROR",
      message: "تعذر تحميل لوحة الإدارة."
    });
  }
});

app.get("/api/admin/customers", async (req, res) => {
  const search = String(req.query.search || "").trim();
  const customerLevelSql = `CASE
    WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 300 THEN 'مورد'
    WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 200 THEN 'تاجر'
    WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 115 THEN 'سعر جملة'
    WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 50 THEN 'عميل مميز'
    ELSE 'عميل — فضي'
  END AS customer_level`;
  const sql = `SELECT customer_id,customer_number,name,email,phone,phone_country,avatar_url,balance,orders_count,discount,active,created_at,updated_at,${customerLevelSql} FROM customers${search ? " WHERE CAST(customer_number AS TEXT) ILIKE $1 OR CAST(customer_id AS TEXT) ILIKE $1 OR name ILIKE $1" : ""} ORDER BY created_at DESC`;
  const result = await query(sql, search ? [`%${search}%`] : []);
  res.json({ status: "OK", customers: result.rows });
});

app.get("/api/admin/customers/:id", async (req, res) => {
  const result = await query(
    `SELECT customer_id,customer_number,name,email,phone,phone_country,avatar_url,balance,orders_count,discount,active,created_at,updated_at,(SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) AS paid_balance,CASE
          WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 300 THEN 'مورد'
          WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 200 THEN 'تاجر'
          WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 115 THEN 'سعر جملة'
          WHEN (SELECT COALESCE(SUM(o.price),0) FROM orders o WHERE o.customer_id=customers.customer_id AND o.status NOT IN ('failed','rejected','cancelled','canceled','error')) >= 50 THEN 'عميل مميز'
          ELSE 'عميل — فضي'
        END AS customer_level FROM customers WHERE customer_id=$1`,
    [String(req.params.id)]
  );
  if (!result.rows[0]) {
    return res.status(404).json({ status: "ERROR", message: "العميل غير موجود." });
  }
  res.json({ status: "OK", customer: result.rows[0] });
});

app.post("/api/admin/customers/:id/reset-password", async (req, res) => {
  try {
    const customerId = String(req.params.id || "").trim();
    const temporaryPassword = crypto.randomBytes(12).toString("base64url");
    const result = await query(
      "UPDATE customers SET password_hash=$1,updated_at=NOW() WHERE customer_id=$2 RETURNING customer_id,customer_number,name,email",
      [hashPassword(temporaryPassword), customerId]
    );
    if (!result.rows[0]) {
      return res.status(404).json({ status: "ERROR", message: "العميل غير موجود." });
    }
    res.json({
      status: "OK",
      message: "تم إنشاء كلمة مرور جديدة. احفظها وشاركها مع العميل بطريقة آمنة.",
      temporary_password: temporaryPassword,
      customer: result.rows[0]
    });
  } catch (error) {
    console.error("Admin customer password reset failed:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر إنشاء كلمة مرور جديدة للعميل." });
  }
});

app.put("/api/admin/customers/:id/discount", async (req, res) => {
  const discount = Number(req.body?.discount);
  if (!Number.isFinite(discount) || discount < 0 || discount > 100) {
    return res.status(400).json({
      status: "ERROR",
      message: "الخصم يجب أن يكون بين 0 و100."
    });
  }
  const result = await query(
    "UPDATE customers SET discount=$1,updated_at=NOW() WHERE customer_id=$2 RETURNING customer_id,name,email,balance,orders_count,discount,active,created_at,updated_at",
    [discount, String(req.params.id)]
  );
  if (!result.rows[0]) {
    return res.status(404).json({ status: "ERROR", message: "العميل غير موجود." });
  }
  res.json({ status: "OK", customer: result.rows[0] });
});

app.post("/api/admin/customers/:id/notifications", async (req, res) => {
  const customerId = String(req.params.id || "").trim();
  const title = String(req.body?.title || "").trim();
  const message = String(req.body?.message || "").trim();

  if (!customerId) {
    return res.status(400).json({status:"ERROR",message:"معرّف العميل غير صالح."});
  }
  if (!title || !message || title.length > 150 || message.length > 10000) {
    return res.status(400).json({status:"ERROR",message:"أدخل عنوان الإشعار ونصه، مع الالتزام بالحد الأقصى للطول."});
  }

  try {
    const customer = await query("SELECT customer_id FROM customers WHERE customer_id=$1 LIMIT 1",[customerId]);
    if (!customer.rows[0]) {
      return res.status(404).json({status:"ERROR",message:"العميل غير موجود."});
    }
    const result = await query(
      "INSERT INTO notifications(target,customer_id,title,message) VALUES('customer',$1,$2,$3) RETURNING id,title,message,created_at",
      [customer.rows[0].customer_id,title,message]
    );
    return res.json({status:"OK",notification:result.rows[0]});
  } catch (error) {
    console.error("Admin customer notification failed:",error);
    return res.status(500).json({status:"ERROR",message:"تعذر إرسال الإشعار إلى العميل."});
  }
});

app.get("/api/admin/orders", async (req, res) => {
  const result = await query(
    "SELECT o.*, c.name AS customer_name, c.customer_number FROM orders o LEFT JOIN customers c ON c.customer_id = o.customer_id ORDER BY o.created_at DESC"
  );
  const summary = await query(`
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (
        WHERE LOWER(COALESCE(status,'')) IN ('failed','rejected','cancelled','canceled','error')
      ) AS failed,
      COUNT(*) FILTER (
        WHERE LOWER(COALESCE(status,'')) NOT IN ('failed','rejected','cancelled','canceled','error')
      ) AS successful
    FROM orders
  `);
  res.json({
    status: "OK",
    orders: result.rows,
    order_summary: {
      total: Number(summary.rows[0]?.total || 0),
      failed: Number(summary.rows[0]?.failed || 0),
      successful: Number(summary.rows[0]?.successful || 0)
    }
  });
});

app.get("/api/admin/products", async (req, res) => {
  try {
    await loadSettings();
    const products = await getNemerProducts();
    const result = Array.isArray(products)
      ? products.map(product => {
          const apiPrice = normalizeNemerPrice(product.price);
          const salePrice = apiPrice === null
            ? null
            : ceilPrice(
                apiPrice * (1 + getProductProfitRate(product) / 100),
                getPriceDecimalPlaces(product.price)
              );
          return {
            ...product,
            api_price: apiPrice,
            price: salePrice,
            category: product.category_name || ""
          };
        })
      : [];
    res.json({ status: "OK", products: result });
  } catch (error) {
    res.status(500).json({
      status: "ERROR",
      message: "تعذر تحميل المنتجات."
    });
  }
});

app.get("/api/store-settings", async (req, res) => {
  await loadSettings();
  res.json({ status: "OK", dhikr_items: adminSettings.dhikr_items, homepage_banners: adminSettings.homepage_banners.map(({ slot, url }) => ({ slot, url })) });
});

app.post("/api/admin/homepage-banners/:slot", requireAdmin, express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "5mb" }), async (req, res) => {
  const slot = Number(req.params.slot);
  const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
  if (!Number.isInteger(slot) || slot < 1 || slot > 3) return res.status(400).json({ status: "ERROR", message: "موضع الإعلان غير صالح." });
  if (!extensions[contentType] || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ status: "ERROR", message: "ارفع صورة بصيغة JPG أو PNG أو WebP." });
  const imageBytesValid = contentType === "image/jpeg"
    ? req.body[0] === 0xff && req.body[1] === 0xd8 && req.body[2] === 0xff
    : contentType === "image/png"
      ? req.body.length >= 8 && req.body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : req.body.length >= 12 && req.body.toString("ascii", 0, 4) === "RIFF" && req.body.toString("ascii", 8, 12) === "WEBP";
  if (!imageBytesValid) return res.status(400).json({ status: "ERROR", message: "محتوى الملف لا يطابق صيغة الصورة المحددة." });
  if (req.body.length > 5 * 1024 * 1024) return res.status(413).json({ status: "ERROR", message: "حجم الصورة يتجاوز 5 ميغابايت." });

  let storage;
  let key;
  try {
    storage = getHomepageBannerStorage();
    await loadSettings();
    const previous = adminSettings.homepage_banners.find(item => Number(item.slot) === slot);
    key = "homepage/" + slot + "-" + crypto.randomUUID() + "." + extensions[contentType];
    await storage.client.send(new PutObjectCommand({
      Bucket: "homepage-banners",
      Key: key,
      Body: req.body,
      ContentType: contentType,
      CacheControl: "public, max-age=86400"
    }));

    const banner = { slot, key, url: getHomepageBannerPublicUrl(storage.endpoint, key), content_type: contentType, updated_at: new Date().toISOString() };
    const next = adminSettings.homepage_banners.filter(item => Number(item.slot) !== slot).concat(banner).sort((a, b) => a.slot - b.slot);
    await setSetting("homepage_banners", next);
    adminSettings.homepage_banners = next;

    let oldFileDeleted = true;
    if (previous?.key) {
      try {
        await storage.client.send(new DeleteObjectCommand({ Bucket: "homepage-banners", Key: previous.key }));
      } catch (deleteError) {
        oldFileDeleted = false;
        console.error("Previous homepage banner cleanup failed:", deleteError);
      }
    }
    res.json({ status: "OK", banner, banners: next, old_file_deleted: oldFileDeleted });
  } catch (error) {
    if (key && storage) {
      try { await storage.client.send(new DeleteObjectCommand({ Bucket: "homepage-banners", Key: key })); } catch (_) {}
    }
    const unavailable = error.code === "BANNER_STORAGE_NOT_CONFIGURED";
    res.status(unavailable ? 503 : 500).json({ status: "ERROR", message: unavailable ? error.message : "تعذر رفع صورة الإعلان." });
  }
});

app.delete("/api/admin/homepage-banners/:slot", requireAdmin, async (req, res) => {
  const slot = Number(req.params.slot);
  if (!Number.isInteger(slot) || slot < 1 || slot > 3) return res.status(400).json({ status: "ERROR", message: "موضع الإعلان غير صالح." });
  try {
    await loadSettings();
    const existing = adminSettings.homepage_banners.find(item => Number(item.slot) === slot);
    if (!existing) return res.status(404).json({ status: "ERROR", message: "لا توجد صورة في هذا الموضع." });
    await deleteHomepageBannerObject(existing.key);
    const next = adminSettings.homepage_banners.filter(item => Number(item.slot) !== slot);
    await setSetting("homepage_banners", next);
    adminSettings.homepage_banners = next;
    res.json({ status: "OK", banners: next, deleted: true });
  } catch (error) {
    const unavailable = error.code === "BANNER_STORAGE_NOT_CONFIGURED";
    res.status(unavailable ? 503 : 500).json({ status: "ERROR", message: unavailable ? error.message : "تعذر حذف ملف الصورة من التخزين." });
  }
});

app.get("/api/admin/settings", async (req, res) => {
  await loadSettings();
  res.json({ status: "OK", settings: adminSettings });
});

app.put("/api/admin/settings", async (req, res) => {
  if (req.body?.credit_limit !== undefined) {
    const creditLimit = Number(req.body.credit_limit);
    if (!Number.isFinite(creditLimit) || creditLimit < 0 || creditLimit > 1000000000) {
      return res.status(400).json({ status: "ERROR", message: "حد الائتمان يجب أن يكون رقمًا بين 0 و1,000,000,000 دولار." });
    }
    adminSettings.credit_limit = Number(creditLimit.toFixed(12));
    await setSetting("credit_limit", adminSettings.credit_limit);
  }

  if (req.body?.profit_rate !== undefined) {
    const profit = Number(req.body.profit_rate);
    if (!Number.isFinite(profit) || profit < 0 || profit > 100) {
      return res.status(400).json({ status: "ERROR", message: "نسبة الربح يجب أن تكون بين 0 و100." });
    }
    adminSettings.profit_rate = profit;
    await setSetting("profit_rate", profit);
  }

  if (req.body?.number_profit_rate !== undefined) {
    const profit = Number(req.body.number_profit_rate);
    if (!Number.isFinite(profit) || profit < 0 || profit > 100) {
      return res.status(400).json({ status: "ERROR", message: "نسبة ربح الأرقام يجب أن تكون بين 0 و100." });
    }
    adminSettings.number_profit_rate = profit;
    await setSetting("number_profit_rate", profit);
  }

  if (req.body?.store_name !== undefined) {
    const storeName = String(req.body.store_name).trim();
    if (storeName.length > 80) return res.status(400).json({ status: "ERROR", message: "اسم المتجر طويل جدًا." });
    adminSettings.store_name = storeName || STORE_NAME;
    await setSetting("store_name", adminSettings.store_name);
  }

  if (req.body?.currency !== undefined) {
    const currency = String(req.body.currency).trim().toUpperCase();
    if (!["USD","EUR","TRY","SAR","AED"].includes(currency)) {
      return res.status(400).json({ status: "ERROR", message: "العملة المحددة غير مدعومة." });
    }
    adminSettings.currency = currency;
    await setSetting("currency", adminSettings.currency);
  }

  if (req.body?.currency_decimals !== undefined) {
    const decimals = Number(req.body.currency_decimals);
    if (![2,3].includes(decimals)) {
      return res.status(400).json({ status: "ERROR", message: "عدد الخانات العشرية يجب أن يكون 2 أو 3." });
    }
    adminSettings.currency_decimals = decimals;
    await setSetting("currency_decimals", decimals);
  }

  if (req.body?.font_family !== undefined) {
    const font = String(req.body.font_family).trim();
    if (!["Dubai Medium","Tahoma","Arial"].includes(font)) {
      return res.status(400).json({ status: "ERROR", message: "الخط المحدد غير مدعوم." });
    }
    adminSettings.font_family = font;
    await setSetting("font_family", font);
  }

  if (req.body?.dhikr_items !== undefined) {
    if (!Array.isArray(req.body.dhikr_items)) {
      return res.status(400).json({ status: "ERROR", message: "قائمة الأذكار غير صالحة." });
    }
    const items = req.body.dhikr_items
      .map(item => String(item || "").trim())
      .filter(Boolean)
      .slice(0, 12);
    if (!items.length || items.some(item => item.length > 80)) {
      return res.status(400).json({ status: "ERROR", message: "أدخل ذكرًا واحدًا على الأقل، وبحد أقصى 80 حرفًا لكل ذكر." });
    }
    adminSettings.dhikr_items = items;
    await setSetting("dhikr_items", JSON.stringify(items));
  }

  res.json({ status: "OK", settings: adminSettings });
});

app.get("/api/admin/transactions", async (req, res) => {
  await loadSettings();
  const [result, totals, profileResult] = await Promise.all([
    query(
    `SELECT t.*, c.customer_number, c.name AS customer_name,
            ROW_NUMBER() OVER (ORDER BY t.created_at ASC, t.id ASC) AS transaction_number
     FROM transactions t
     LEFT JOIN customers c ON c.customer_id=t.customer_id
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT 500`
  ),
    query(
    `SELECT
       COALESCE((
         SELECT SUM(price) FROM orders
         WHERE LOWER(COALESCE(status,'')) IN ('success','successful','completed','complete','done','delivered','ok')
       ),0) AS sales,
       COALESCE(SUM(CASE WHEN type IN ('admin_credit','refund') THEN amount ELSE 0 END),0) AS customer_outflows,
       COALESCE(SUM(CASE WHEN type='admin_debit' THEN amount ELSE 0 END),0) AS admin_inflows,
       COALESCE(SUM(amount),0) AS net_cash,
       COALESCE((SELECT SUM(balance) FROM customers),0) AS customer_balance,
       COALESCE((SELECT SUM(profit) FROM orders WHERE status NOT IN ('failed','rejected','cancelled','canceled','error')),0) AS net_profit
     FROM transactions`
    ),
    getNemerProfile().then(profile => {
      const rawBalance = profile?.balance ?? profile?.data?.balance ?? profile?.data?.data?.balance ?? profile?.wallet?.balance ?? profile?.data?.wallet?.balance ?? null;
      if (rawBalance === null || rawBalance === undefined || rawBalance === "") return null;
      const parsed = Number(rawBalance);
      return Number.isFinite(parsed) ? parsed : null;
    }).catch(error => {
      console.error("Admin Nemer profile error:", error?.message || error);
      return null;
    })
  ]);
  const apiBalance = profileResult;
  const customerBalance = Number(totals.rows[0].customer_balance || 0);
  const creditLimit = Number(adminSettings.credit_limit || 0);
  res.json({
    status: "OK",
    transactions: result.rows,
    budget: {
      sales: Number(Number(totals.rows[0].sales).toFixed(12)),
      customer_outflows: Number(Number(totals.rows[0].customer_outflows).toFixed(12)),
      admin_inflows: Number(Number(totals.rows[0].admin_inflows).toFixed(12)),
      net_cash: Number(Number(totals.rows[0].net_cash).toFixed(12)),
      customer_balance: Number(customerBalance.toFixed(12)),
      credit_limit: Number(creditLimit.toFixed(12)),
      net_profit: Number(Number(totals.rows[0].net_profit).toFixed(12)),
      api_balance: apiBalance,
      api_balance_available: apiBalance !== null,
      budget_deficit: apiBalance === null ? null : Number((customerBalance + creditLimit - apiBalance).toFixed(12))
    }
  });
});

app.get("/api/admin/customers/:id/wallet", async (req, res) => {
  const result = await query(
    `SELECT c.customer_id,c.customer_number,c.name,c.email,c.balance,
            COALESCE(json_agg(t ORDER BY t.created_at DESC) FILTER (WHERE t.id IS NOT NULL),'[]') AS transactions
     FROM customers c
     LEFT JOIN LATERAL (
       SELECT id,amount,type,balance_before,balance_after,reference_type,reference_id,note,created_at
       FROM transactions
       WHERE customer_id=c.customer_id
       ORDER BY created_at DESC
     ) t ON TRUE
     WHERE c.customer_id=$1
     GROUP BY c.customer_id,c.customer_number,c.name,c.email,c.balance`,
    [String(req.params.id)]
  );
  if (!result.rows[0]) {
    return res.status(404).json({status:"ERROR",message:"العميل غير موجود."});
  }
  res.json({status:"OK",wallet:result.rows[0]});
});

app.post("/api/admin/customers/:id/wallet", async (req, res) => {
  const action = String(req.body?.action || "").trim().toLowerCase();
  const amount = Number(req.body?.amount);
  const note = String(req.body?.note || "").trim().slice(0,500);

  if (!["credit","debit"].includes(action)) {
    return res.status(400).json({status:"ERROR",message:"نوع العملية غير صالح."});
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
    return res.status(400).json({status:"ERROR",message:"المبلغ يجب أن يكون أكبر من صفر."});
  }

  try {
    const result = await withTransaction(async (client) => {
      const customerResult = await client.query(
        "SELECT customer_id,customer_number,name,balance FROM customers WHERE customer_id=$1 FOR UPDATE",
        [String(req.params.id)]
      );
      const customer = customerResult.rows[0];
      if (!customer) {
        const error = new Error("العميل غير موجود.");
        error.statusCode = 404;
        throw error;
      }

      const before = Number(customer.balance || 0);
      const delta = action === "credit" ? amount : -amount;
      const after = before + delta;

      if (after < 0) {
        const error = new Error("لا يمكن خصم مبلغ أكبر من رصيد العميل.");
        error.statusCode = 400;
        throw error;
      }

      await client.query(
        "UPDATE customers SET balance=$1,updated_at=NOW() WHERE customer_id=$2",
        [after.toFixed(12), customer.customer_id]
      );

      const transactionId = "TXN-" + crypto.randomUUID();
      const type = action === "credit" ? "admin_credit" : "admin_debit";
      await client.query(
        `INSERT INTO transactions
          (id,customer_id,amount,type,balance_before,balance_after,reference_type,reference_id,note)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [transactionId,customer.customer_id,delta.toFixed(12),type,before.toFixed(12),after.toFixed(12),"admin",transactionId,note || (action === "credit" ? "إضافة رصيد من الإدارة" : "خصم رصيد من الإدارة")]
      );

      const notificationTitle = action === "credit"
        ? "تم إيداع رصيد في حسابك ☑️"
        : "تم خصم رصيد من حسابك ☑️";
      const amountLabel = "$" + amount.toFixed(3);
      const beforeLabel = "$" + before.toFixed(3);
      const afterLabel = "$" + after.toFixed(3);
      const notificationMessage = action === "credit"
        ? `مبلغ الإيداع: ${amountLabel}\nالرصيد قبل الإيداع: ${beforeLabel}\nالرصيد بعد الإيداع: ${afterLabel}${note ? "\nالملاحظة: " + note : ""}`
        : `مبلغ الخصم: ${amountLabel}\nالرصيد قبل الخصم: ${beforeLabel}\nالرصيد بعد الخصم: ${afterLabel}${note ? "\nالملاحظة: " + note : ""}`;
      await client.query(
        "INSERT INTO notifications(target,customer_id,title,message) VALUES('customer',$1,$2,$3)",
        [customer.customer_id,notificationTitle,notificationMessage]
      );

      return {customer_id:String(customer.customer_number),customer_number:Number(customer.customer_number),name:customer.name,balance:after,transaction_id:transactionId};
    });

    res.json({status:"OK",wallet:result});
  } catch (error) {
    console.error("Admin wallet error:",error);
    res.status(error.statusCode || 500).json({status:"ERROR",message:error.message || "تعذر تعديل رصيد العميل."});
  }
});

app.get("/api/customer/notifications", requireCustomer, async (req, res) => {
  try {
    const result = await query(
      "SELECT n.id,n.title,n.message,n.created_at,r.read_at FROM notifications n LEFT JOIN customer_notification_reads r ON r.notification_id=n.id AND r.customer_id=$1 WHERE n.target='all' OR (n.target='customer' AND n.customer_id=$1) ORDER BY n.created_at DESC, n.id DESC",
      [req.customer.customer_id]
    );
    res.json({ status: "OK", notifications: result.rows });
  } catch (error) {
    console.error("Customer notifications error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر تحميل إشعاراتك." });
  }});

app.post("/api/customer/notifications/:id/read", requireCustomer, async (req, res) => {
  const notificationId = Number(req.params.id);
  if (!Number.isSafeInteger(notificationId) || notificationId <= 0) {
    return res.status(400).json({status:"ERROR",message:"معرّف الإشعار غير صالح."});
  }
  try {
    const result = await query(
      "INSERT INTO customer_notification_reads(notification_id,customer_id) SELECT n.id,$2 FROM notifications n WHERE n.id=$1 AND (n.target='all' OR (n.target='customer' AND n.customer_id=$2)) ON CONFLICT(notification_id,customer_id) DO UPDATE SET read_at=customer_notification_reads.read_at RETURNING read_at",
      [notificationId, req.customer.customer_id]
    );
    if (!result.rows[0]) return res.status(404).json({status:"ERROR",message:"الإشعار غير موجود."});
    res.json({status:"OK",read_at:result.rows[0].read_at});
  } catch (error) {
    console.error("Mark customer notification read error:", error);
    res.status(500).json({status:"ERROR",message:"تعذر حفظ حالة قراءة الإشعار."});
  }
});

app.post("/api/admin/notifications", async (req, res) => {
  const { target, customer_id, title, message } = req.body || {};
  const normalizedTarget = String(target || "all").trim().toLowerCase();
  const cleanTitle = String(title || "").trim();
  const cleanMessage = String(message || "").trim();

  if (!["all","customer"].includes(normalizedTarget)) {
    return res.status(400).json({ status: "ERROR", message: "نوع الإشعار غير صالح." });
  }
  if (!cleanTitle || !cleanMessage || cleanTitle.length > 120 || cleanMessage.length > 2000) {
    return res.status(400).json({ status: "ERROR", message: "عنوان أو نص الإشعار غير صالح." });
  }

  let customerId = null;
  if (normalizedTarget === "customer") {
    customerId = String(customer_id || "").trim();
    if (!customerId || customerId.length > 100) {
      return res.status(400).json({ status: "ERROR", message: "معرّف العميل غير صالح." });
    }
    const customerExists = await query("SELECT 1 FROM customers WHERE customer_id=$1 OR CAST(customer_number AS TEXT)=$1 LIMIT 1", [customerId]);
    if (!customerExists.rows[0]) {
      return res.status(404).json({ status: "ERROR", message: "العميل غير موجود." });
    }
  }

  const result = await query(
    "INSERT INTO notifications(target,customer_id,title,message) VALUES($1,$2,$3,$4) RETURNING *",
    [normalizedTarget, customerId, cleanTitle, cleanMessage]
  );
  res.json({ status: "OK", notification: result.rows[0] });
});

app.get("/api/game-images/:gameKey", (req, res) => {
  const key = String(req.params.gameKey || "").trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(key)) return res.status(400).end();

  const imageDir = path.join(__dirname, "public", "images", "games");
  const extensions = ["png", "jpg", "jpeg", "webp"];
  let imagePath = null;
  for (const ext of extensions) {
    const candidate = path.join(imageDir, key + "." + ext);
    if (fs.existsSync(candidate)) {
      imagePath = candidate;
      break;
    }
  }
  if (!imagePath) return res.status(404).end();

  res.setHeader("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400");
  res.sendFile(imagePath);
});

app.get("/api/products", async (req, res) => {
  try {
    await loadSettings();
    let customerDiscount = 0;
    try {
      const auth = await customerAuth(req);
      if (auth && auth.session && auth.session.customer_id) {
        const spendResult = await query(
          "SELECT COALESCE(SUM(price),0) AS spend FROM orders WHERE customer_id=$1 AND status NOT IN ('failed','rejected','cancelled','canceled','error')",
          [auth.session.customer_id]
        );
        const customerResult = await query(
          "SELECT discount FROM customers WHERE customer_id=$1 AND active=TRUE",
          [auth.session.customer_id]
        );
        const tierDiscount = getTierDiscount(Number(spendResult.rows[0]?.spend || 0));
        const manualDiscount = Number(customerResult.rows[0]?.discount || 0);
        customerDiscount = getEffectiveDiscount(tierDiscount, manualDiscount);
      }
    } catch (customerPriceError) {
      console.error("Customer tier discount lookup error:", customerPriceError);
    }
    const products = await getNemerProducts();
    const pricedCount = Array.isArray(products)
      ? products.filter(product => normalizeNemerPrice(product.price) !== null).length
      : 0;
    console.info("Nemer products sync:", JSON.stringify({
      total: Array.isArray(products) ? products.length : 0,
      priced: pricedCount,
      missing_price: Math.max(0, (Array.isArray(products) ? products.length : 0) - pricedCount)
    }));
    const result = Array.isArray(products)
      ? products.map(product => {
          const originalPrice = normalizeNemerPrice(product.price);
          const baseSellingPrice = originalPrice === null
            ? null
            : ceilPrice(
                originalPrice * (1 + getProductProfitRate(product) / 100),
                getPriceDecimalPlaces(product.price)
              );
          const sellingPrice = baseSellingPrice === null
            ? null
            : ceilPrice(
                baseSellingPrice * (1 - customerDiscount / 100),
                getPriceDecimalPlaces(product.price)
              );
          return {
            id: product.id,
            product_id: product.product_id,
            name: product.name,
            price: sellingPrice,
            original_price: originalPrice,
            available: product.available,
            category_name: product.category_name || "",
            category_img: product.category_img || "",
            parent_id: product.parent_id ?? null,
            params: Array.isArray(product.params) ? product.params : [],
            qty_values: product.qty_values ?? null
          };
        })
      : [];

    res.json({
      status: "OK",
      profit_rate: Number(adminSettings.profit_rate),
      number_profit_rate: Number(adminSettings.number_profit_rate),
      customer_discount: customerDiscount,
      products: result
    });
  } catch (error) {
    console.error("Products error:", error);
    res.status(500).json({
      status: "ERROR",
      message: "تعذر جلب المنتجات من Nemer Card"
    });
  }
});

app.post("/api/orders", requireCompleteCustomer, async (req, res) => {
  try {
    const productId = String(req.body?.product_id || "").trim();
    const rawParams = req.body?.params && typeof req.body.params === "object" && !Array.isArray(req.body.params)
      ? req.body.params
      : {};
    const requestedQty = Number(req.body?.qty || 1);
    if (!productId || productId.length > 120) return res.status(400).json({status:"ERROR",message:"معرّف المنتج غير صالح."});
    if (!validateRequestedQuantity(requestedQty)) {
      return res.status(400).json({status:"ERROR",message:"الكمية غير صالحة."});
    }

    const now = Date.now();
    const previousOrderAt = orderRateLimits.get(req.customer.customer_id) || 0;
    if (now - previousOrderAt < 2000) {
      return res.status(429).json({status:"ERROR",message:"تم إرسال طلب آخر للتو. انتظر لحظات ثم حاول مجددًا."});
    }
    orderRateLimits.set(req.customer.customer_id, now);

    const products = await getNemerProducts();
    const product = Array.isArray(products) ? products.find(item => String(item.id) === String(productId)) : null;
    if (!product) return res.status(404).json({status:"ERROR",message:"المنتج غير موجود."});
    if (product.available === false || product.available === 0) return res.status(400).json({status:"ERROR",message:"المنتج غير متاح حاليًا."});

    const apiPrice = normalizeNemerPrice(product.price);
    if (apiPrice === null) return res.status(400).json({status:"ERROR",message:"سعر المنتج غير متاح حاليًا من Nemer Card."});

    const quantityValidation = validateProductQuantity(requestedQty, product);
    if (quantityValidation.error) {
      return res.status(400).json({status:"ERROR",message:quantityValidation.error});
    }
    const { qty, isPubgProduct, isUnifiedPlayerIdProduct } = quantityValidation;

    const allowedParamList = Array.isArray(product.params)
      ? product.params.map(value => String(value).trim()).filter(Boolean)
      : null;
    const allowedParams = allowedParamList ? new Set(allowedParamList) : null;

    // الواجهة تعرض "ID اللاعب" للمستخدم، بينما قد يكون اسم
    // الباراميتر الفعلي مختلفًا داخل كتالوج المزود. إذا كان المنتج
    // يملك باراميترًا واحدًا فقط، نربط playerId به تلقائيًا.
    const normalizedRawParams = {...rawParams};
    if (isUnifiedPlayerIdProduct &&
        Object.prototype.hasOwnProperty.call(normalizedRawParams, "playerId") &&
        allowedParamList &&
        !allowedParams.has("playerId") &&
        allowedParamList.length === 1) {
      const value = normalizedRawParams.playerId;
      delete normalizedRawParams.playerId;
      normalizedRawParams[allowedParamList[0]] = value;
    }

    if (isPubgProduct &&
        Object.prototype.hasOwnProperty.call(normalizedRawParams, "playerId") &&
        allowedParamList &&
        !allowedParams.has("playerId") &&
        allowedParamList.length === 1) {
      const value = normalizedRawParams.playerId;
      delete normalizedRawParams.playerId;
      normalizedRawParams[allowedParamList[0]] = value;
    }

    const params = {};
    const entries = Object.entries(normalizedRawParams);
    if (entries.length > 20) return res.status(400).json({status:"ERROR",message:"عدد بيانات الطلب كبير جدًا."});
    for (const [key, value] of entries) {
      if (allowedParams && !allowedParams.has(String(key))) continue;
      const textValue = String(value ?? "").trim();
      if (textValue.length > 500) return res.status(400).json({status:"ERROR",message:"إحدى بيانات الطلب طويلة جدًا."});
      if (textValue) params[String(key)] = textValue;
    }

    // كل المعلومات التي يعلنها كتالوج Nemer كـ params مطلوبة فعليًا،
    // حتى لا يمر الطلب من الواجهة فقط دون البيانات اللازمة للمزود.
    if (allowedParamList && allowedParamList.length) {
      const missingParam = allowedParamList.find(key => !String(params[key] ?? "").trim());
      if (missingParam) {
        return res.status(400).json({
          status:"ERROR",
          message:"يرجى إدخال جميع المعلومات المطلوبة للمنتج."
        });
      }
    }

    await loadSettings();
    const baseSalePrice = apiPrice * (1 + getProductProfitRate(product) / 100);

    const reservation = await withTransaction(async (client) => {
      const customerResult = await client.query(
        "SELECT customer_id,customer_number,name,balance,discount,active FROM customers WHERE customer_id=$1 FOR UPDATE",
        [req.customer.customer_id]
      );
      const customer = customerResult.rows[0];
      if (!customer || !customer.active) {
        const error = new Error("حساب العميل غير متاح."); error.statusCode = 403; throw error;
      }

      const spendResult = await client.query(
        "SELECT COALESCE(SUM(price),0) AS spend FROM orders WHERE customer_id=$1 AND status NOT IN ('failed','rejected','cancelled','canceled','error')",
        [customer.customer_id]
      );
      const tierDiscount = getTierDiscount(Number(spendResult.rows[0]?.spend || 0));
      const manualDiscount = Number(customer.discount || 0);
      const discount = getEffectiveDiscount(tierDiscount, manualDiscount);
      const priceDecimals = getPriceDecimalPlaces(product.price);
      // احسب السعر النهائي كاملًا مع الكمية أولًا، ثم قرّبه للأعلى.
      // نفس totalPrice هو المبلغ الظاهر/المعتمد للخصم من المحفظة.
      const discountedUnitPrice = baseSalePrice * (1 - discount / 100);
      const totalPrice = ceilPrice(discountedUnitPrice * qty, priceDecimals);
      const before = Number(customer.balance || 0);
      if (!Number.isFinite(totalPrice) || totalPrice < 0) {
        const error = new Error("تعذر حساب سعر الطلب."); error.statusCode = 400; throw error;
      }
      if (before < totalPrice) {
        const error = new Error("رصيد المحفظة غير كافٍ لإتمام عملية الشراء."); error.statusCode = 400; throw error;
      }

      const orderUuid = crypto.randomUUID();
      const orderId = "ORD-" + orderUuid;
      const after = before - totalPrice;

      await client.query("UPDATE customers SET balance=$1,updated_at=NOW() WHERE customer_id=$2",[after.toFixed(12),customer.customer_id]);
      await client.query(
        "INSERT INTO orders (id,order_id,customer_id,product_id,product_name,api_price,price,profit,discount,status,order_params) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'processing',$10::jsonb)",
        [orderId,orderId,customer.customer_id,String(product.id),String(product.name || ""),Number((apiPrice*qty).toFixed(12)),Number(totalPrice.toFixed(12)),Number((totalPrice-apiPrice*qty).toFixed(12)),Number(discount.toFixed(2)),JSON.stringify(params)]
      );
      const transactionId = "TXN-" + crypto.randomUUID();
      await client.query(
        "INSERT INTO transactions (id,customer_id,amount,type,balance_before,balance_after,reference_type,reference_id,note) VALUES($1,$2,$3,'purchase',$4,$5,'order',$6,$7)",
        [transactionId,customer.customer_id,Number((-totalPrice).toFixed(12)),Number(before.toFixed(12)),Number(after.toFixed(12)),orderId,"خصم تلقائي مقابل شراء "+String(product.name || "منتج")]
      );
      return {customer_id:customer.customer_id,order_id:orderId,order_uuid:orderUuid,total_price:Number(totalPrice.toFixed(12)),before,after};
    });

    let order;
    try {
        order = await createNemerOrder(productId,{...params,qty,order_uuid:reservation.order_uuid});
    } catch (error) {
      if (error?.outcomeUnknown === true) {
        // Do not refund automatically: Nemer may have accepted the order before
        // the connection failed. Keep the reservation charged for reconciliation.
        await query(
          "UPDATE orders SET status='pending_review',nemer_response=$1::jsonb WHERE id=$2",
          [JSON.stringify({
            status: "pending_review",
            outcome_unknown: true,
            message: "تعذر تأكيد نتيجة الطلب من Nemer؛ يلزم التحقق قبل إعادة المبلغ."
          }), reservation.order_id]
        ).catch(persistError => {
          console.error("Could not persist pending Nemer order review status:", persistError);
        });
        return res.status(202).json({
          status: "OK",
          message: "تم استلام طلبك، لكن تعذر تأكيد نتيجته من المزود. الطلب قيد المراجعة، يرجى عدم إعادة إرساله.",
          order: { order_id: reservation.order_id, status: "pending_review" },
          charged: reservation.total_price,
          balance: Number(reservation.after.toFixed(12))
        });
      }

      try {
        await refundWalletAfterFailedOrder(reservation);
      } catch (refundError) {
        console.error("Nemer rejected order but automatic refund failed:", refundError);
        await query(
          "UPDATE orders SET status='pending_review',nemer_response=$1::jsonb WHERE id=$2",
          [JSON.stringify({
            status: "pending_review",
            provider_rejected: true,
            refund_pending: true,
            message: "رفض المزود الطلب لكن تعذر إتمام إعادة الرصيد تلقائياً؛ يلزم التحقق."
          }), reservation.order_id]
        ).catch(persistError => console.error("Could not persist refund review state:", persistError));
        return res.status(202).json({
          status: "OK",
          message: "رفض المزود الطلب، لكن تعذر إتمام إعادة الرصيد تلقائياً. الطلب قيد المراجعة، يرجى عدم إعادة إرساله.",
          order: { order_id: reservation.order_id, status: "pending_review" },
          charged: reservation.total_price,
          balance: Number(reservation.after.toFixed(12))
        });
      }
      await query(
        "UPDATE orders SET status='failed',nemer_response=$1::jsonb WHERE id=$2",
        [JSON.stringify({status:"error",message:String(error?.message || "تعذر تنفيذ الطلب من Nemer.")}), reservation.order_id]
      ).catch(() => {});
      throw error;
    }

    const apiStatus = String(order?.status || order?.data?.status || "pending").toLowerCase();
    const failed = ["failed","rejected","cancelled","canceled","error"].includes(apiStatus);
    if (failed) {
      try {
        await refundWalletAfterFailedOrder(reservation);
      } catch (refundError) {
        console.error("Nemer returned a rejected order but automatic refund failed:", refundError);
        await query(
          "UPDATE orders SET status='pending_review',nemer_response=$1::jsonb WHERE id=$2",
          [JSON.stringify({
            status: "pending_review",
            provider_rejected: true,
            refund_pending: true,
            provider_response: order || {},
            message: "رفض المزود الطلب لكن تعذر إتمام إعادة الرصيد تلقائياً؛ يلزم التحقق."
          }), reservation.order_id]
        ).catch(persistError => console.error("Could not persist refund review state:", persistError));
        return res.status(202).json({
          status: "OK",
          message: "رفض المزود الطلب، لكن تعذر إتمام إعادة الرصيد تلقائياً. الطلب قيد المراجعة، يرجى عدم إعادة إرساله.",
          order: { order_id: reservation.order_id, status: "pending_review" },
          charged: reservation.total_price,
          balance: Number(reservation.after.toFixed(12))
        });
      }
    }

    const externalOrderId = String(order?.id ?? order?.order_id ?? order?.data?.id ?? order?.data?.order_id ?? reservation.order_uuid);
    try {
      const orderWrite = await query(
        "UPDATE orders SET order_id=$1,status=$2,nemer_response=$3::jsonb WHERE id=$4",
        [externalOrderId, failed ? "failed" : apiStatus, JSON.stringify(order || {}), reservation.order_id]
      );
      if (orderWrite && orderWrite.rowCount === 0) {
        throw new Error("Order record was not updated after the Nemer response.");
      }
    } catch (persistError) {
      console.error("Could not persist Nemer order response:", persistError);
      if (failed) throw persistError;

      // Nemer returned a response, but the store could not persist it. The
      // provider may already be processing the order, so never invite a retry.
      await query(
        "UPDATE orders SET status='pending_review',nemer_response=$1::jsonb WHERE id=$2",
        [JSON.stringify({
          status: "pending_review",
          outcome_unknown: true,
          provider_response: order || {},
          message: "وصل رد المزود لكن تعذر حفظ نتيجة الطلب؛ يلزم التحقق قبل إعادة المبلغ."
        }), reservation.order_id]
      ).catch(reviewPersistError => {
        console.error("Could not persist pending review after Nemer response:", reviewPersistError);
      });
      return res.status(202).json({
        status: "OK",
        message: "وصل رد مزود الخدمة، لكن تعذر تثبيت حالة الطلب في المتجر. الطلب قيد المراجعة، يرجى عدم إعادة إرساله.",
        order: { order_id: reservation.order_id, status: "pending_review" },
        charged: reservation.total_price,
        balance: Number(reservation.after.toFixed(12))
      });
    }

    if (!failed) {
      // Counter bookkeeping is non-critical after the provider response and
      // order record are safely persisted; it must not trigger a customer retry.
      await query("UPDATE customers SET orders_count=orders_count+1,updated_at=NOW() WHERE customer_id=$1",[reservation.customer_id])
        .catch(counterError => console.error("Order count update failed:", counterError));
      // Notify the customer only after Nemer accepted the order and the order record was updated.
      // Notification failures must not turn an already accepted order into a failed purchase response.
      try {
        const productLabel = String(product.name || product.category_name || "منتج").trim();
        const acceptedPrice = "$" + Number(reservation.total_price || 0).toFixed(3);
        await query(
          "INSERT INTO notifications(target,customer_id,title,message) VALUES('customer',$1,$2,$3)",
          [
            reservation.customer_id,
            "تم قبول طلبك سيتم معالجته بأسرع وقت",
            "نوع المنتج: " + productLabel + "\nسعر الطلب: " + acceptedPrice
          ]
        );
      } catch (notificationError) {
        console.error("Order accepted notification error:", notificationError);
      }
    }

    res.json({status:failed?"ERROR":"OK",store:STORE_NAME,order,charged:failed?0:reservation.total_price,balance:failed?Number(reservation.before.toFixed(12)):Number(reservation.after.toFixed(12))});
  } catch (error) {
    console.error("Order error:",error);
    res.status(error.statusCode || 500).json({status:"ERROR",message:error.message || "تعذر إنشاء الطلب."});
  }
});

async function refundWalletAfterFailedOrder(reservation) {
  return withTransaction(async (client) => {
    // Serialize refunds for this order. The order status transition and wallet
    // credit happen in the same transaction, so concurrent/retried calls cannot
    // credit the same reservation twice.
    const orderResult = await client.query(
      "SELECT id,customer_id,status FROM orders WHERE id=$1 FOR UPDATE",
      [reservation.order_id]
    );
    const order = orderResult.rows[0];
    if (!order) throw new Error("تعذر العثور على الطلب لإعادة المبلغ.");
    if (String(order.customer_id) !== String(reservation.customer_id)) {
      throw new Error("بيانات العميل لا تطابق الطلب المطلوب استرداده.");
    }
    if (String(order.status || "").toLowerCase() === "failed") {
      return { refunded: false, alreadyRefunded: true };
    }
    if (String(order.status || "").toLowerCase() !== "processing") {
      throw new Error("حالة الطلب لا تسمح بإعادة المبلغ تلقائياً.");
    }

    const existingRefund = await client.query(
      "SELECT id FROM transactions WHERE type='refund' AND reference_type='order' AND reference_id=$1 LIMIT 1",
      [reservation.order_id]
    );
    if (existingRefund.rows[0]) {
      await client.query("UPDATE orders SET status='failed' WHERE id=$1",[reservation.order_id]);
      return { refunded: false, alreadyRefunded: true };
    }

    const customerResult = await client.query(
      "SELECT balance FROM customers WHERE customer_id=$1 FOR UPDATE",
      [reservation.customer_id]
    );
    if (!customerResult.rows[0]) throw new Error("تعذر العثور على حساب العميل لإعادة المبلغ.");
    const refundAmount = Number(reservation.total_price);
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      throw new Error("قيمة الاسترداد غير صالحة.");
    }
    const before = Number(customerResult.rows[0].balance || 0);
    const after = before + refundAmount;
    await client.query(
      "UPDATE customers SET balance=$1,updated_at=NOW() WHERE customer_id=$2",
      [after.toFixed(12),reservation.customer_id]
    );
    const transactionId = "TXN-" + crypto.randomUUID();
    await client.query(
      "INSERT INTO transactions (id,customer_id,amount,type,balance_before,balance_after,reference_type,reference_id,note) VALUES($1,$2,$3,'refund',$4,$5,'order',$6,$7)",
      [transactionId,reservation.customer_id,Number(refundAmount.toFixed(12)),Number(before.toFixed(12)),Number(after.toFixed(12)),reservation.order_id,"إعادة مبلغ طلب فشل تنفيذه"]
    );
    await client.query("UPDATE orders SET status='failed' WHERE id=$1",[reservation.order_id]);
    return { refunded: true, balance: after };
  });
}

app.get("/api/orders/check", requireCompleteCustomer, async (req, res) => {
  try {
    let orderIds = req.query.orders;
    if (!orderIds) {
      return res.status(400).json({ status: "ERROR", message: "يجب إرسال أرقام الطلبات." });
    }
    if (!Array.isArray(orderIds)) {
      orderIds = String(orderIds).split(",").map(id => id.trim()).filter(Boolean);
    }

    const owned = await query(
      "SELECT order_id,status FROM orders WHERE customer_id=$1 AND order_id = ANY($2::text[])",
      [req.customer.customer_id, orderIds.map(String)]
    );
    const allowed = owned.rows
      .filter(row => String(row.status || "").toLowerCase() !== "pending_review")
      .map(row => String(row.order_id));
    if (!allowed.length) {
      const hasPendingReview = owned.rows.some(row => String(row.status || "").toLowerCase() === "pending_review");
      return res.status(hasPendingReview ? 202 : 404).json({
        status: hasPendingReview ? "PENDING" : "ERROR",
        message: hasPendingReview
          ? "هذا الطلب قيد المراجعة لأن نتيجة المزود لم تتأكد بعد. لا تعِد إرسال الطلب."
          : "لا توجد طلبات قابلة للتحقق تخص هذا الحساب."
      });
    }

    const result = await checkNemerOrders(allowed);
    res.json(result);
  } catch (error) {
    console.error("Check orders error:", error);
    res.status(500).json({ status: "ERROR", message: "تعذر التحقق من الطلبات." });
  }
});

/* =========================
   ADMIN ALIAS
========================= */

app.get("/Chvcdh678gjFbC55Z6gj5ho7", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.sendFile(path.join(__dirname, "admin", "index.html"));
});

app.get("/Chvcdh678gjFbC55Z6gj5ho7/", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.sendFile(path.join(__dirname, "admin", "index.html"));
});

app.get("/Chvcdh678gjFbC55Z6gj5ho7/index.html", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");  res.sendFile(path.join(__dirname, "admin", "index.html"));
});

app.get("/Chvcdh678gjFbC55Z6gj5ho7/manifest.json", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.sendFile(path.join(__dirname, "admin", "manifest.json"));
});

app.get("/Chvcdh678gjFbC55Z6gj5ho7/login.html", (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.sendFile(path.join(__dirname, "admin", "login.html"));
});

app.get("/Chvcdh678gjFbC55Z6gj5ho7/admin.css", (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.sendFile(path.join(__dirname, "admin", "admin.css"));
});

app.get("/Chvcdh678gjFbC55Z6gj5ho7/admin.js", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.sendFile(path.join(__dirname, "admin", "admin.js"));
});

/* =========================
   FRONTEND
========================= */

app.get("/admin", (req, res) => {
  res.redirect(302, "/Chvcdh678gjFbC55Z6gj5ho7");
});

app.get("/admin/index.html", (req, res) => {
  res.redirect(302, "/Chvcdh678gjFbC55Z6gj5ho7");
});

app.get("/add-balance.html", async (req, res) => {
  const auth = await customerAuth(req);
  if (!auth) return res.redirect("/customer-login.html");
  res.sendFile(path.join(__dirname, "pages", "add-balance.html"));
});

app.get("/sham-cash-dollar.html", async (req, res) => {
  const auth = await customerAuth(req);
  if (!auth) return res.redirect("/customer-login.html");
  res.sendFile(path.join(__dirname, "pages", "sham-cash-dollar.html"));
});

// Prevent Express static serving from exposing the private admin directory through legacy paths.
app.use((req, res, next) => {
  let requestPath;
  try {
    requestPath = decodeURIComponent(req.path).replace(/\\/g, "/");
  } catch {
    return res.status(400).end();
  }

  if (requestPath === "/admin/") {
    return res.redirect(302, "/Chvcdh678gjFbC55Z6gj5ho7");
  }
  // Public HTML files are mapped to root URLs; never expose their storage path directly.
  if (requestPath.toLowerCase() === "/pages" || requestPath.toLowerCase().startsWith("/pages/")) {
    return res.status(404).end();
  }
  if (requestPath === "/admin/login.html") {
    return res.redirect(302, "/Chvcdh678gjFbC55Z6gj5ho7/login.html");
  }
  if (requestPath === "/admin" || requestPath.startsWith("/admin/")) {
    return res.status(404).end();
  }
  next();
});

// Keep backend implementation and project-only metadata out of the public static root.
app.use((req, res, next) => {
  let requestPath;
  try {
    requestPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).end();
  }

  requestPath = requestPath.replace(/\/+$/, "").toLowerCase();
  const privateRootFiles = new Set([
    "/server.js",
    "/db.js",
    "/api.js",
    "/package.json",
    "/package-lock.json",
    "/project_rules.md"
  ]);

  if (privateRootFiles.has(requestPath) || requestPath === "/node_modules" || requestPath.startsWith("/node_modules/")) {
    return res.status(404).end();
  }
  next();
});

function setStaticFileHeaders(res, filePath) {
  // لوحة الإدارة لا تُخزّن: CSS/JS والصور الخاصة بها يجب أن تتحدث فورًا.
  if (filePath.includes(path.sep + "admin" + path.sep) || /[\\/]admin[\\/]/i.test(filePath)) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    return;
  }

  // ملفات التنفيذ يعاد التحقق منها حتى تتوحّد نسخة الواجهة بين الأجهزة فور النشر.
  if (/\.(?:css|js)$/i.test(filePath)) {
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
  } else if (/\.(?:png|jpe?g|webp|gif|svg|ico|woff2?|avif)$/i.test(filePath)) {
    // الأصول المرئية والخطوط لا تحمل منطقًا وظيفيًا؛ تبقى مخزنة لتحسين الأداء.
    res.setHeader("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400");
  } else if (/\.html$/i.test(filePath)) {
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
  }
}

// Keep public page URLs at the site root while storing their source under pages/.
app.use(express.static(path.join(__dirname, "pages"), { index: false, setHeaders: setStaticFileHeaders }));
app.use(express.static(path.join(__dirname), { setHeaders: setStaticFileHeaders }));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "pages", "index.html"));
});

app.use("/api", (req, res) => {
  res.status(404).json({ status: "ERROR", message: "API endpoint not found" });
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "pages", "index.html"));
});

Sentry.setupExpressErrorHandler(app);

initDb()
  .then(async () => {
    await query(`CREATE TABLE IF NOT EXISTS admin_login_attempts (ip_hash TEXT PRIMARY KEY, failed_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), blocked_until TIMESTAMPTZ)`);
    await query("CREATE INDEX IF NOT EXISTS idx_admin_login_attempts_blocked_until ON admin_login_attempts(blocked_until)");
    await loadSettings();
    await cleanupSessions();
    await cleanupNotifications();
    // Repeat cleanup daily while the service is running; startup cleanup
    // also catches up after a sleeping/restarted instance.
    const notificationCleanupTimer = setInterval(() => {
      cleanupNotifications().catch(error => console.error("Notification cleanup failed:", error));
    }, 24 * 60 * 60 * 1000);
    notificationCleanupTimer.unref?.();
    if (process.env.SENTRY_VERIFY_EVENT === "true") {
      Sentry.captureMessage("Sentry delivery verification — Nabd-Store", "warning");
      await Sentry.flush(5000);
    }
    app.listen(PORT, () => {
      console.log(adminSettings.store_name + " server running on port " + PORT);
    });
  })
  .catch(error => {
    console.error("Database initialization failed:", error);
    process.exit(1);
  });
