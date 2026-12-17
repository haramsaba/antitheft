const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { Pool } = require("pg");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 8080;

// Admin Login (Number + Purana Password)
const ADMIN_PHONE = (process.env.ADMIN_PHONE || "03146566988").trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").trim();
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes

const loginAttempts = new Map(); // key: phone -> { count, lockedUntil }

// Database & Supabase
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY
      )
    : null;

const PHOTO_BUCKET = process.env.SUPABASE_PHOTO_BUCKET || "intruder-photos";

function formatKarachiTime(inputDate = new Date()) {
  const d = inputDate instanceof Date ? inputDate : new Date(inputDate);
  if (Number.isNaN(d.getTime())) return "N/A";
  return new Intl.DateTimeFormat("en-PK", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(d);
}

function normalizePhone(raw = "") {
  const digits = String(raw).replace(/\D/g, "");
  const clean = digits.startsWith("00") ? digits.slice(2) : digits;
  if (clean.length === 11 && clean.startsWith("03")) {
    return "92" + clean.slice(1);
  }
  return clean;
}

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      owner_phone TEXT UNIQUE NOT NULL,
      owner_name TEXT NOT NULL,
      recovery_pin TEXT NOT NULL,
      device_model TEXT DEFAULT 'Android Device',
      imei_info TEXT DEFAULT 'N/A',
      sim_status TEXT DEFAULT 'ready',
      battery INTEGER DEFAULT 0,
      theft_mode BOOLEAN DEFAULT FALSE,
      uninstall_code TEXT DEFAULT '',
      plan_expires_at TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '30 days'),
      payout_amount INTEGER DEFAULT 0,
      easypaisa_number TEXT DEFAULT '',
      payout_status TEXT DEFAULT 'none',
      payout_message TEXT DEFAULT '',
      last_command TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS location_logs (
      id SERIAL PRIMARY KEY,
      owner_phone TEXT NOT NULL,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      accuracy DOUBLE PRECISION DEFAULT 0,
      speed_kmh DOUBLE PRECISION DEFAULT 0,
      battery INTEGER,
      sim_status TEXT DEFAULT 'ready',
      event_type TEXT DEFAULT 'auto_sync',
      recorded_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS security_events (
      id SERIAL PRIMARY KEY,
      owner_phone TEXT NOT NULL,
      event_type TEXT NOT NULL,
      notes TEXT DEFAULT '',
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      speed_kmh DOUBLE PRECISION DEFAULT 0,
      photo_url TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

function isAdminAuthorized(req) {
  const authPhone = normalizePhone(
    req.headers["x-admin-phone"] || req.body?.admin_phone || req.query?.admin_phone || ""
  );
  const authPass = String(
    req.headers["x-admin-password"] || req.body?.admin_password || req.query?.admin_password || ""
  ).trim();

  const expectedPhone = normalizePhone(ADMIN_PHONE);
  return Boolean(ADMIN_PASSWORD && authPhone === expectedPhone && authPass === ADMIN_PASSWORD);
}

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, timezone: "Asia/Karachi", time: formatKarachiTime() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin Login Endpoint: Number + Purana Password + Galat Dala To Band
app.post("/api/admin/login", (req, res) => {
  const rawPhone = String(req.body?.phone || "");
  const password = String(req.body?.password || "").trim();
  const normInput = normalizePhone(rawPhone);
  const normExpected = normalizePhone(ADMIN_PHONE);

  const rec = loginAttempts.get(normInput) || { count: 0, lockedUntil: 0 };
  const now = Date.now();

  if (rec.lockedUntil > now) {
    const minsLeft = Math.ceil((rec.lockedUntil - now) / 60000);
    return res.status(423).json({
      ok: false,
      locked: true,
      error: `Zyada galat koshish ki wajah se login band hai. ${minsLeft} minute baad try karein.`,
    });
  }

  if (!ADMIN_PASSWORD) {
    return res.status(500).json({
      ok: false,
      error: "Server par ADMIN_PASSWORD set nahi hai.",
    });
  }

  if (normInput === normExpected && password === ADMIN_PASSWORD) {
    loginAttempts.delete(normInput);
    return res.json({
      ok: true,
      phone: rawPhone.trim(),
      message: "Login kamyab",
    });
  }

  rec.count += 1;
  if (rec.count >= MAX_FAILED_ATTEMPTS) {
    rec.lockedUntil = now + LOCK_DURATION_MS;
    loginAttempts.set(normInput, rec);
    return res.status(423).json({
      ok: false,
      locked: true,
      error: "Galat number ya password! Login 15 minute ke liye band kar diya gaya hai.",
    });
  }

  loginAttempts.set(normInput, rec);
  const remaining = MAX_FAILED_ATTEMPTS - rec.count;
  return res.status(401).json({
    ok: false,
    locked: false,
    error: `Galat number ya password! Baqi ${remaining} koshish baqi hain.`,
  });
});

// Device Registration
app.post("/api/register", async (req, res) => {
  try {
    const ownerPhone = normalizePhone(req.body?.owner_phone || "");
    const ownerName = String(req.body?.owner_name || "").trim();
    const recoveryPin = String(req.body?.recovery_pin || "").trim();
    const deviceModel = String(req.body?.device_model || "Android Device").trim();
    const imeiInfo =
      req.body?.imei_info && String(req.body.imei_info).trim()
        ? String(req.body.imei_info).trim()
        : "N/A";

    if (!ownerPhone || !ownerName || !recoveryPin) {
      return res.status(400).json({ ok: false, error: "owner_phone, owner_name, aur recovery_pin zaroori hain." });
    }

    await pool.query(
      `
      INSERT INTO users (owner_phone, owner_name, recovery_pin, device_model, imei_info)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (owner_phone) DO UPDATE SET
        owner_name = EXCLUDED.owner_name,
        recovery_pin = EXCLUDED.recovery_pin,
        device_model = EXCLUDED.device_model,
        imei_info = CASE WHEN EXCLUDED.imei_info <> 'N/A' THEN EXCLUDED.imei_info ELSE users.imei_info END,
        updated_at = NOW()
      `,
      [ownerPhone, ownerName, recoveryPin, deviceModel, imeiInfo]
    );

    res.json({ ok: true, owner_phone: ownerPhone });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Location Sync (keeps latest 15 logs per user)
app.post("/api/sync", async (req, res) => {
  try {
    const ownerPhone = normalizePhone(req.body?.owner_phone || "");
    const logs = Array.isArray(req.body?.logs) ? req.body.logs : [];

    if (!ownerPhone || logs.length === 0) {
      return res.status(400).json({ ok: false, error: "owner_phone aur logs zaroori hain." });
    }

    let latestBattery = null;
    let latestSim = null;

    for (const item of logs) {
      const lat = Number(item.lat);
      const lng = Number(item.lng);
      if (Number.isNaN(lat) || Number.isNaN(lng)) continue;

      const accuracy = Number(item.accuracy ?? 0) || 0;
      const speedKmh = Number(item.speed_kmh ?? 0) || 0;
      const battery = item.battery !== undefined && item.battery !== null ? Number(item.battery) : null;
      const simStatus = item.sim_status ? String(item.sim_status) : "ready";
      const eventType = item.event_type ? String(item.event_type) : "auto_sync";
      const recordedAt = item.recorded_at ? new Date(item.recorded_at) : new Date();
      const safeDate = Number.isNaN(recordedAt.getTime()) ? new Date() : recordedAt;

      if (battery !== null && battery >= 0) latestBattery = battery;
      if (simStatus) latestSim = simStatus;

      await pool.query(
        `
        INSERT INTO location_logs (owner_phone, lat, lng, accuracy, speed_kmh, battery, sim_status, event_type, recorded_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `,
        [ownerPhone, lat, lng, accuracy, speedKmh, battery, simStatus, eventType, safeDate.toISOString()]
      );
    }

    await pool.query(
      `
      DELETE FROM location_logs
      WHERE owner_phone = $1
        AND id NOT IN (
          SELECT id FROM location_logs
          WHERE owner_phone = $1
          ORDER BY recorded_at DESC, id DESC
          LIMIT 15
        )
      `,
      [ownerPhone]
    );

    if (latestBattery !== null || latestSim !== null) {
      await pool.query(
        `
        UPDATE users SET
          battery = COALESCE($2, battery),
          sim_status = COALESCE($3, sim_status),
          updated_at = NOW()
        WHERE owner_phone = $1
        `,
        [ownerPhone, latestBattery, latestSim]
      );
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Security Event + Photo Upload
app.post("/api/security-event", upload.single("photo"), async (req, res) => {
  try {
    const ownerPhone = normalizePhone(req.body?.owner_phone || "");
    const eventType = String(req.body?.event_type || "security_alert").trim();
    const notes = String(req.body?.notes || "").trim();
    const lat = req.body?.lat !== undefined ? Number(req.body.lat) : null;
    const lng = req.body?.lng !== undefined ? Number(req.body.lng) : null;
    const speedKmh = req.body?.speed_kmh !== undefined ? Number(req.body.speed_kmh) : 0;

    if (!ownerPhone) {
      return res.status(400).json({ ok: false, error: "owner_phone zaroori hai." });
    }

    let photoUrl = "";
    if (req.file && supabase) {
      const fileName = `${ownerPhone}/${Date.now()}_${req.file.originalname || "event.jpg"}`;
      const { error: uploadErr } = await supabase.storage
        .from(PHOTO_BUCKET)
        .upload(fileName, req.file.buffer, {
          contentType: req.file.mimetype || "image/jpeg",
          upsert: false,
        });

      if (!uploadErr) {
        const { data: pubData } = supabase.storage.from(PHOTO_BUCKET).getPublicUrl(fileName);
        photoUrl = pubData?.publicUrl || "";
      }
    }

    await pool.query(
      `
      INSERT INTO security_events (owner_phone, event_type, notes, lat, lng, speed_kmh, photo_url)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [
        ownerPhone,
        eventType,
        notes,
        Number.isNaN(lat) ? null : lat,
        Number.isNaN(lng) ? null : lng,
        Number.isNaN(speedKmh) ? 0 : speedKmh,
        photoUrl,
      ]
    );

    res.json({ ok: true, photo_url: photoUrl });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin Overview (Screen 2 Ghar + Screen 5 Paise)
app.get("/api/admin/overview", async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const usersRes = await pool.query(`SELECT * FROM users ORDER BY id DESC`);
    const eventsRes = await pool.query(`SELECT * FROM security_events ORDER BY created_at DESC LIMIT 30`);

    const allUsers = usersRes.rows;
    const now = Date.now();
    const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(new Date());
    const threeDaysMs = 3 * 24 * 60 * 60 * 1000;

    const newTodayCount = allUsers.filter((u) => {
      const uDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(
        new Date(u.created_at)
      );
      return uDay === todayStr;
    }).length;

    const expiringUsers = allUsers.filter((u) => {
      const exp = new Date(u.plan_expires_at).getTime();
      return !Number.isNaN(exp) && exp - now <= threeDaysMs;
    });

    const pendingPayouts = allUsers.filter(
      (u) => Number(u.payout_amount || 0) > 0 && u.payout_status !== "paid"
    );

    const dangerEvents = eventsRes.rows.filter((e) =>
      ["sim_state_changed", "intruder_photo_alert", "theft_alert", "security_alert"].includes(
        String(e.event_type || "").toLowerCase()
      )
    );

    res.json({
      ok: true,
      stats: {
        new_today: newTodayCount,
        total_users: allUsers.length,
        expiring_soon_count: expiringUsers.length,
        pending_payout_count: pendingPayouts.length,
        danger_alert_count: dangerEvents.length,
      },
      expiring_users: expiringUsers.map((u) => ({
        id: u.id,
        owner_phone: u.owner_phone,
        owner_name: u.owner_name,
        plan_expires_text: formatKarachiTime(u.plan_expires_at),
      })),
      pending_payouts: pendingPayouts.map((u) => ({
        id: u.id,
        owner_phone: u.owner_phone,
        owner_name: u.owner_name,
        payout_amount: Number(u.payout_amount || 0),
        easypaisa_number: u.easypaisa_number || "",
        payout_status: u.payout_status || "pending",
      })),
      danger_events: dangerEvents.map((e) => ({
        id: e.id,
        owner_phone: e.owner_phone,
        event_type: e.event_type,
        notes: e.notes,
        photo_url: e.photo_url,
        time_text: formatKarachiTime(e.created_at),
      })),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin User Lookup by Phone or ID (Screen 3 & Screen 4)
app.get("/api/admin/user-lookup", async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const qRaw = String(req.query?.q || "").trim();
    if (!qRaw) {
      return res.status(400).json({ ok: false, error: "Number ya ID likho." });
    }

    const qPhone = normalizePhone(qRaw);
    const isNumericId = /^\d+$/.test(qRaw) && qRaw.length <= 7;

    const userRes = await pool.query(
      `
      SELECT * FROM users
      WHERE owner_phone = $1
         OR owner_phone LIKE $2
         ${isNumericId ? "OR id = $3" : ""}
      ORDER BY id DESC
      LIMIT 1
      `,
      isNumericId ? [qPhone, `%${qRaw}%`, Number(qRaw)] : [qPhone, `%${qRaw}%`]
    );

    const user = userRes.rows[0];
    if (!user) {
      return res.status(404).json({ ok: false, error: "User nahi mila." });
    }

    const logsRes = await pool.query(
      `
      SELECT * FROM location_logs
      WHERE owner_phone = $1
      ORDER BY recorded_at DESC, id DESC
      LIMIT 15
      `,
      [user.owner_phone]
    );

    const eventsRes = await pool.query(
      `
      SELECT * FROM security_events
      WHERE owner_phone = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 15
      `,
      [user.owner_phone]
    );

    const latestLog = logsRes.rows[0] || null;
    const latestPhotoEvent = eventsRes.rows.find((e) => e.photo_url) || null;

    res.json({
      ok: true,
      user: {
        id: user.id,
        owner_phone: user.owner_phone,
        owner_name: user.owner_name,
        recovery_pin: user.recovery_pin,
        device_model: user.device_model,
        imei_info: user.imei_info || "N/A",
        sim_status: user.sim_status || "ready",
        battery: user.battery ?? 0,
        theft_mode: Boolean(user.theft_mode),
        uninstall_code: user.uninstall_code || "",
        plan_expires_at: user.plan_expires_at,
        plan_expires_text: formatKarachiTime(user.plan_expires_at),
        payout_amount: Number(user.payout_amount || 0),
        easypaisa_number: user.easypaisa_number || "",
        payout_status: user.payout_status || "none",
        last_command: user.last_command || "",
      },
      latest_location: latestLog
        ? {
            lat: latestLog.lat,
            lng: latestLog.lng,
            speed_kmh: latestLog.speed_kmh,
            accuracy: latestLog.accuracy,
            event_type: latestLog.event_type,
            time_text: formatKarachiTime(latestLog.recorded_at),
          }
        : null,
      latest_photo_url: latestPhotoEvent?.photo_url || "",
      logs: logsRes.rows.map((l) => ({
        id: l.id,
        lat: l.lat,
        lng: l.lng,
        speed_kmh: l.speed_kmh,
        accuracy: l.accuracy,
        event_type: l.event_type,
        time_text: formatKarachiTime(l.recorded_at),
      })),
      events: eventsRes.rows.map((e) => ({
        id: e.id,
        event_type: e.event_type,
        notes: e.notes,
        lat: e.lat,
        lng: e.lng,
        photo_url: e.photo_url,
        time_text: formatKarachiTime(e.created_at),
      })),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Screen 4 Action Buttons Endpoint
app.post("/api/admin/user-action", async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const ownerPhone = normalizePhone(req.body?.owner_phone || "");
    const action = String(req.body?.action || "").trim();
    const extraDays = Number(req.body?.days || 30);

    if (!ownerPhone || !action) {
      return res.status(400).json({ ok: false, error: "owner_phone aur action zaroori hain." });
    }

    if (action === "theft_mode_on") {
      await pool.query(
        `UPDATE users SET theft_mode = TRUE, last_command = 'THEFT_MODE_ON', updated_at = NOW() WHERE owner_phone = $1`,
        [ownerPhone]
      );
      return res.json({ ok: true, message: "Chori Mode On kar diya gaya hai." });
    }

    if (action === "siren_sms") {
      await pool.query(
        `UPDATE users SET last_command = 'SMS_SIREN', updated_at = NOW() WHERE owner_phone = $1`,
        [ownerPhone]
      );
      return res.json({ ok: true, message: "Siren SMS command record ho gayi hai." });
    }

    if (action === "lock_sms") {
      await pool.query(
        `UPDATE users SET last_command = 'SMS_LOCK', updated_at = NOW() WHERE owner_phone = $1`,
        [ownerPhone]
      );
      return res.json({ ok: true, message: "Phone Lock SMS command record ho gayi hai." });
    }

    if (action === "uninstall_code") {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      await pool.query(
        `UPDATE users SET uninstall_code = $2, last_command = 'UNINSTALL_CODE_GENERATED', updated_at = NOW() WHERE owner_phone = $1`,
        [ownerPhone, code]
      );
      return res.json({ ok: true, uninstall_code: code, message: `Uninstall Code bana diya gaya: ${code}` });
    }

    if (action === "extend_plan") {
      const safeDays = Number.isFinite(extraDays) && extraDays > 0 ? Math.min(extraDays, 365) : 30;
      await pool.query(
        `
        UPDATE users
        SET plan_expires_at = GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + ($2 || ' days')::INTERVAL,
            updated_at = NOW()
        WHERE owner_phone = $1
        `,
        [ownerPhone, safeDays]
      );
      return res.json({ ok: true, message: `Plan ${safeDays} din barha diya gaya hai.` });
    }

    return res.status(400).json({ ok: false, error: "Invalid action." });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Screen 5: Mark Payout Sent ("Bhej Diye")
app.post("/api/admin/payout-sent", async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const ownerPhone = normalizePhone(req.body?.owner_phone || "");
    if (!ownerPhone) {
      return res.status(400).json({ ok: false, error: "owner_phone zaroori hai." });
    }

    await pool.query(
      `
      UPDATE users
      SET payout_status = 'paid',
          payout_message = 'Aapke paise bhej diye gaye hain',
          updated_at = NOW()
      WHERE owner_phone = $1
      `,
      [ownerPhone]
    );

    res.json({ ok: true, message: "Bhej Diye mark ho gaya aur user ko khabar bhej di gayi hai." });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin Panel HTML
app.get("/admin", (_req, res) => {
  const html = String.raw`<!DOCTYPE html>
<html lang="ur">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>KAZIMO Admin Panel</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, sans-serif;
      background: #060b14;
      color: #e2e8f0;
    }
    .wrap { max-width: 1050px; margin: 0 auto; padding: 18px; }
    .card {
      background: #0d1626;
      border: 1px solid #1e293b;
      border-radius: 14px;
      padding: 16px;
      margin-bottom: 14px;
    }
    .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    input, button {
      border-radius: 10px;
      padding: 11px 14px;
      font-size: 14px;
      border: 1px solid #26354d;
    }
    input { background: #070d19; color: #fff; flex: 1; min-width: 180px; }
    button {
      background: #0284c7;
      color: #fff;
      font-weight: 700;
      cursor: pointer;
      border: none;
    }
    button:hover { opacity: 0.92; }
    button.danger { background: #dc2626; }
    button.warn { background: #d97706; }
    button.ok { background: #16a34a; }
    button.ghost { background: #162238; border: 1px solid #2b3f63; }
    .nav button.active { background: #00b8d9; color: #051018; }
    .grid-stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
    }
    .stat {
      background: #08101d;
      border: 1px solid #1c2c46;
      border-radius: 12px;
      padding: 12px;
    }
    .stat .num { font-size: 24px; font-weight: 800; color: #38bdf8; margin-top: 4px; }
    .red-alert {
      background: rgba(220, 38, 38, 0.16);
      border: 1.5px solid #ef4444;
      color: #fecaca;
      padding: 12px 14px;
      border-radius: 12px;
      margin-bottom: 12px;
      font-weight: 700;
    }
    .hidden { display: none; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { border-bottom: 1px solid #1c2b42; padding: 8px; text-align: left; }
    .radar-box {
      width: 170px;
      height: 170px;
      border-radius: 50%;
      border: 2px solid #22d3ee;
      background: radial-gradient(circle, rgba(34,211,238,0.18) 0%, rgba(7,19,36,0.95) 72%);
      position: relative;
      overflow: hidden;
      flex-shrink: 0;
    }
    .radar-sweep {
      position: absolute;
      inset: 0;
      background: conic-gradient(from 0deg, rgba(34,211,238,0.45), rgba(34,211,238,0) 65deg);
      animation: spin 3s linear infinite;
    }
    .radar-dot {
      position: absolute;
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: #ef4444;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      box-shadow: 0 0 12px #ef4444;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .actions-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 10px;
      margin-top: 12px;
    }
    img.proof-photo {
      max-width: 240px;
      border-radius: 10px;
      border: 1px solid #334155;
      margin-top: 8px;
    }
  </style>
</head>
<body>
<div class="wrap">
  <!-- SCREEN 1: LOGIN (Number + Purana Password) -->
  <div id="screenLogin" class="card">
    <h2 style="margin-top:0;color:#38bdf8;">KAZIMO Admin Login</h2>
    <p style="color:#94a3b8;font-size:13px;">Apna Number aur Purana Password darj karein.</p>
    <div class="row">
      <input id="loginPhone" type="text" placeholder="Number (e.g. 03146566988)" />
      <input id="loginPass" type="password" placeholder="Purana Password" />
      <button id="btnLogin" type="button">Login</button>
    </div>
    <div id="loginMsg" style="margin-top:10px;color:#f87171;font-size:13px;"></div>
  </div>

  <!-- MAIN PANEL AFTER LOGIN -->
  <div id="mainPanel" class="hidden">
    <div class="card nav row">
      <button id="tabHome" class="active" type="button" onclick="switchTab('home')">Ghar</button>
      <button id="tabSearch" class="ghost" type="button" onclick="switchTab('search')">User Dhoondo</button>
      <button id="tabFile" class="ghost" type="button" onclick="switchTab('file')">User ki file</button>
      <button id="tabPay" class="ghost" type="button" onclick="switchTab('pay')">Paise</button>
      <button class="danger" type="button" style="margin-left:auto;" onclick="logoutAdmin()">Band Karo</button>
    </div>

    <div id="dangerBanner" class="red-alert hidden"></div>

    <!-- SCREEN 2: GHAR -->
    <div id="viewHome" class="card">
      <h3 style="margin-top:0;">Ghar (Dashboard)</h3>
      <div class="grid-stats">
        <div class="stat"><div>Aaj Naye User</div><div id="stToday" class="num">0</div></div>
        <div class="stat"><div>Kul User</div><div id="stTotal" class="num">0</div></div>
        <div class="stat"><div>Plan Khatam Honay Wala</div><div id="stExpiring" class="num">0</div></div>
        <div class="stat"><div>Paise Bhejne Hain</div><div id="stPayouts" class="num">0</div></div>
        <div class="stat"><div>Khatre Ki Khabar</div><div id="stDanger" class="num" style="color:#f87171;">0</div></div>
      </div>
      <div id="homeLists" style="margin-top:14px;"></div>
    </div>

    <!-- SCREEN 3: USER DHOONDO -->
    <div id="viewSearch" class="card hidden">
      <h3 style="margin-top:0;">User Dhoondo</h3>
      <div class="row">
        <input id="searchInput" type="text" placeholder="Phone Number ya User ID likho" />
        <button type="button" onclick="lookupUser()">Dhoondo</button>
      </div>
      <div id="searchStatus" style="margin-top:10px;color:#94a3b8;font-size:13px;"></div>
    </div>

    <!-- SCREEN 4: USER KI FILE -->
    <div id="viewFile" class="card hidden">
      <h3 style="margin-top:0;">User ki file</h3>
      <div id="fileEmpty">Pehle "User Dhoondo" se koi user kholein.</div>
      <div id="fileContent" class="hidden">
        <div class="row" style="align-items:flex-start;">
          <div class="radar-box">
            <div class="radar-sweep"></div>
            <div class="radar-dot"></div>
          </div>
          <div style="flex:1;min-width:240px;">
            <div id="uMeta" style="line-height:1.7;font-size:14px;"></div>
            <div class="row" style="margin-top:10px;">
              <a id="btnMapsLink" href="#" target="_blank" style="background:#16a34a;color:#fff;padding:10px 14px;border-radius:10px;text-decoration:none;font-weight:700;">Maps</a>
              <span id="uCmdBadge" style="font-size:12px;color:#38bdf8;"></span>
            </div>
            <div id="uPhotoBox"></div>
          </div>
        </div>

        <div class="actions-grid">
          <button class="danger" type="button" onclick="runUserAction('theft_mode_on')">1. Chori Mode On</button>
          <button class="warn" type="button" onclick="runUserAction('siren_sms')">2. Siren Bajao (SMS se)</button>
          <button class="warn" type="button" onclick="runUserAction('lock_sms')">3. Phone Lock Karo (SMS se)</button>
          <button class="ghost" type="button" onclick="runUserAction('uninstall_code')">4. Uninstall Code Banao</button>
          <button class="ok" type="button" onclick="buildPoliceReport()">5. Police Report Banao</button>
          <button type="button" onclick="runUserAction('extend_plan')">6. Plan Barhao (+30 Din)</button>
        </div>

        <div id="policeReportBox" class="card hidden" style="background:#08101d;margin-top:12px;"></div>

        <h4 style="margin-top:16px;margin-bottom:6px;">Purani Locations</h4>
        <table>
          <thead><tr><th>Waqt</th><th>Lat, Lng</th><th>Speed</th><th>Event</th></tr></thead>
          <tbody id="uLogsBody"></tbody>
        </table>
      </div>
    </div>

    <!-- SCREEN 5: PAISE -->
    <div id="viewPay" class="card hidden">
      <h3 style="margin-top:0;">Paise</h3>
      <div id="payList"></div>
    </div>
  </div>
</div>

<script>
  let adminCreds = { phone: "", password: "" };
  let currentUserBundle = null;
  let overviewCache = null;

  function authHeaders() {
    return {
      "Content-Type": "application/json",
      "x-admin-phone": adminCreds.phone,
      "x-admin-password": adminCreds.password,
    };
  }

  document.getElementById("btnLogin").addEventListener("click", async () => {
    const phone = document.getElementById("loginPhone").value.trim();
    const password = document.getElementById("loginPass").value.trim();
    const msgEl = document.getElementById("loginMsg");
    msgEl.textContent = "Check ho raha hai...";

    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, password }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        msgEl.textContent = data.error || "Login fail";
        return;
      }
      adminCreds = { phone, password };
      document.getElementById("screenLogin").classList.add("hidden");
      document.getElementById("mainPanel").classList.remove("hidden");
      await loadOverview();
    } catch (e) {
      msgEl.textContent = "Network error";
    }
  });

  function logoutAdmin() {
    adminCreds = { phone: "", password: "" };
    currentUserBundle = null;
    document.getElementById("loginPass").value = "";
    document.getElementById("mainPanel").classList.add("hidden");
    document.getElementById("screenLogin").classList.remove("hidden");
  }

  function switchTab(tab) {
    ["home", "search", "file", "pay"].forEach((t) => {
      document.getElementById("view" + t[0].toUpperCase() + t.slice(1)).classList.toggle("hidden", t !== tab);
      document.getElementById("tab" + t[0].toUpperCase() + t.slice(1)).className = t === tab ? "active" : "ghost";
    });
    if (tab === "home" || tab === "pay") loadOverview();
  }

  async function loadOverview() {
    const res = await fetch("/api/admin/overview", { headers: authHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    overviewCache = data;

    const st = data.stats || {};
    document.getElementById("stToday").textContent = st.new_today ?? 0;
    document.getElementById("stTotal").textContent = st.total_users ?? 0;
    document.getElementById("stExpiring").textContent = st.expiring_soon_count ?? 0;
    document.getElementById("stPayouts").textContent = st.pending_payout_count ?? 0;
    document.getElementById("stDanger").textContent = st.danger_alert_count ?? 0;

    const banner = document.getElementById("dangerBanner");
    if ((st.danger_alert_count || 0) > 0) {
      banner.classList.remove("hidden");
      const latestD = data.danger_events[0];
      banner.textContent = "KHATRE KI KHABAR: " + latestD.owner_phone + " (" + latestD.event_type + " - " + latestD.time_text + ")";
    } else {
      banner.classList.add("hidden");
    }

    const expHtml = (data.expiring_users || []).length
      ? "<h4>Plan Khatam Honay Walay Users</h4>" +
        data.expiring_users.map((u) => "<div>" + u.owner_name + " (" + u.owner_phone + ") - " + u.plan_expires_text + "</div>").join("")
      : "";
    document.getElementById("homeLists").innerHTML = expHtml;

    renderPayouts(data.pending_payouts || []);
  }

  function renderPayouts(list) {
    const box = document.getElementById("payList");
    if (!list.length) {
      box.innerHTML = "<div style='color:#94a3b8;'>Koi pending paise nahi hain.</div>";
      return;
    }
    box.innerHTML = list
      .map(
        (u) =>
          "<div class='card' style='background:#08101d;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;'>" +
          "<div><b>" + u.owner_name + "</b> (" + u.owner_phone + ")<br/>" +
          "Raqam: <b>Rs. " + u.payout_amount + "</b> | Easypaisa: <b>" + (u.easypaisa_number || "N/A") + "</b></div>" +
          "<button class='ok' type='button' onclick=\"markPayoutSent('" + u.owner_phone + "')\">Bhej Diye</button>" +
          "</div>"
      )
      .join("");
  }

  async function markPayoutSent(phone) {
    const res = await fetch("/api/admin/payout-sent", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ owner_phone: phone }),
    });
    const data = await res.json();
    if (data.ok) {
      await loadOverview();
    }
  }

  async function lookupUser(directQuery) {
    const q = (directQuery || document.getElementById("searchInput").value || "").trim();
    const stEl = document.getElementById("searchStatus");
    if (!q) return;
    stEl.textContent = "Talash jaari hai...";

    const res = await fetch("/api/admin/user-lookup?q=" + encodeURIComponent(q), {
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      stEl.textContent = data.error || "User nahi mila.";
      return;
    }

    currentUserBundle = data;
    stEl.textContent = "";
    renderUserFile(data);
    switchTab("file");
  }

  function renderUserFile(bundle) {
    document.getElementById("fileEmpty").classList.add("hidden");
    document.getElementById("fileContent").classList.remove("hidden");

    const u = bundle.user;
    const loc = bundle.latest_location;

    document.getElementById("uMeta").innerHTML =
      "<b>ID:</b> " + u.id + " | <b>Naam:</b> " + u.owner_name + " | <b>Number:</b> " + u.owner_phone + "<br/>" +
      "<b>SIM:</b> " + u.sim_status + " | <b>IMEI:</b> " + u.imei_info + " | <b>Battery:</b> " + u.battery + "%<br/>" +
      "<b>Plan Tareekh:</b> " + u.plan_expires_text + " | <b>Chori Mode:</b> " + (u.theft_mode ? "ON" : "OFF") +
      (u.uninstall_code ? " | <b>Uninstall Code:</b> " + u.uninstall_code : "");

    const mapsBtn = document.getElementById("btnMapsLink");
    if (loc) {
      mapsBtn.href = "https://www.google.com/maps?q=" + loc.lat + "," + loc.lng;
    } else {
      mapsBtn.href = "https://www.google.com/maps";
    }

    document.getElementById("uCmdBadge").textContent = u.last_command ? "Last Command: " + u.last_command : "";

    const photoBox = document.getElementById("uPhotoBox");
    photoBox.innerHTML = bundle.latest_photo_url
      ? "<img class='proof-photo' src='" + bundle.latest_photo_url + "' alt='User Photo' />"
      : "<div style='color:#94a3b8;font-size:12px;margin-top:8px;'>Photo mojood nahi</div>";

    const tbody = document.getElementById("uLogsBody");
    tbody.innerHTML = (bundle.logs || [])
      .map(
        (l) =>
          "<tr><td>" + l.time_text + "</td><td>" + l.lat.toFixed(5) + ", " + l.lng.toFixed(5) +
          "</td><td>" + (l.speed_kmh || 0) + " km/h</td><td>" + l.event_type + "</td></tr>"
      )
      .join("");
  }

  async function runUserAction(action) {
    if (!currentUserBundle?.user?.owner_phone) return;
    const phone = currentUserBundle.user.owner_phone;
    const res = await fetch("/api/admin/user-action", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ owner_phone: phone, action, days: 30 }),
    });
    const data = await res.json();
    if (data.ok) {
      alert(data.message);
      await lookupUser(phone);
    }
  }

  function buildPoliceReport() {
    if (!currentUserBundle?.user) return;
    const u = currentUserBundle.user;
    const loc = currentUserBundle.latest_location;
    const box = document.getElementById("policeReportBox");
    box.classList.remove("hidden");
    box.innerHTML =
      "<h4 style='margin-top:0;color:#38bdf8;'>Police Report</h4>" +
      "<div><b>User:</b> " + u.owner_name + " (" + u.owner_phone + ")</div>" +
      "<div><b>IMEI:</b> " + u.imei_info + "</div>" +
      "<div><b>Location:</b> " + (loc ? loc.lat + ", " + loc.lng + " (" + loc.time_text + ")" : "N/A") + "</div>" +
      "<div><b>Photo:</b> " + (currentUserBundle.latest_photo_url || "N/A") + "</div>";
  }

  initSchema();
</script>
</body>
</html>`;
  res.type("html").send(html);
});

initSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log("KAZIMO server running on port", PORT);
    });
  })
  .catch((err) => {
    console.error("Schema init error:", err);
    process.exit(1);
  });
