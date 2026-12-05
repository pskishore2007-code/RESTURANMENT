/**
 * Ember Tide booking API
 * ----------------------
 * Receives table requests posted by the restaurant site's booking form
 * (the `fetch(SITE.bookingEndpoint, ...)` call in index.html), stores them
 * in a local SQLite file, and lets the restaurant owner view/confirm/cancel
 * them from a small admin page at /admin.
 *
 * Run locally:
 *   cp .env.example .env     # then edit ADMIN_TOKEN
 *   npm install
 *   npm start
 *
 * See README.md for deployment notes (Render / Railway / a VPS) and for
 * exactly what to paste into SITE.bookingEndpoint on the site itself.
 */
require("dotenv").config();

const path = require("path");
const express = require("express");
const cors = require("cors");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 4000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "bookings.db");
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!ADMIN_TOKEN) {
  console.error(
    "ADMIN_TOKEN is not set. Copy .env.example to .env and set a long random ADMIN_TOKEN before starting the server."
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
  CREATE TABLE IF NOT EXISTS bookings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    date        TEXT    NOT NULL,          -- e.g. "Sat Dec 06 2026" (as sent by the form)
    time        TEXT    NOT NULL,          -- e.g. "19:00"
    seat        TEXT    NOT NULL,          -- e.g. "Terrace"
    guests      INTEGER NOT NULL,
    name        TEXT    NOT NULL,
    phone       TEXT    NOT NULL,
    order_json  TEXT    NOT NULL DEFAULT '{}', -- pre-order picked on the "Set your own table" section
    status      TEXT    NOT NULL DEFAULT 'pending', -- pending | confirmed | cancelled
    created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date);
  CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
`);

const insertBooking = db.prepare(`
  INSERT INTO bookings (date, time, seat, guests, name, phone, order_json)
  VALUES (@date, @time, @seat, @guests, @name, @phone, @order_json)
`);

const findRecentDuplicate = db.prepare(`
  SELECT id FROM bookings
  WHERE date = @date AND time = @time AND phone = @phone
    AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 minutes')
  LIMIT 1
`);

const listBookings = db.prepare(`
  SELECT * FROM bookings
  WHERE (@status IS NULL OR status = @status)
    AND (@date IS NULL OR date = @date)
  ORDER BY created_at DESC
`);

const getBooking = db.prepare(`SELECT * FROM bookings WHERE id = ?`);
const updateStatus = db.prepare(`UPDATE bookings SET status = ? WHERE id = ?`);
const deleteBooking = db.prepare(`DELETE FROM bookings WHERE id = ?`);

// ---------------------------------------------------------------------------
// Tiny in-memory rate limiter (keeps randoms from hammering a public POST
// endpoint without needing another dependency). Fine for a single-process
// deploy; swap for a shared store if you ever run more than one instance.
// ---------------------------------------------------------------------------
const hits = new Map(); // ip -> [timestamps]
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 8;
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > MAX_PER_WINDOW;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = express();
app.set("trust proxy", true); // needed on Render/Railway/etc. so req.ip is the real client IP
app.use(express.json({ limit: "20kb" }));
app.use(
  cors({
    origin: ALLOWED_ORIGINS.includes("*") ? "*" : ALLOWED_ORIGINS,
  })
);
app.use(express.static(path.join(__dirname, "public")));

function requireAdmin(req, res, next) {
  const token = req.get("x-admin-token") || req.query.token;
  if (!token || token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: "Missing or invalid admin token." });
  }
  next();
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PHONE_RE = /^\d{10}$/;
const NAME_RE = /^[A-Za-z]+( [A-Za-z]+)*$/;

function validateBooking(body) {
  const errors = [];
  const { date, time, seat, guests, name, phone } = body || {};

  if (typeof date !== "string" || !date.trim()) errors.push("date is required.");
  if (typeof time !== "string" || !TIME_RE.test(time)) errors.push("time must look like HH:MM.");
  if (typeof seat !== "string" || !seat.trim()) errors.push("seat is required.");
  if (!Number.isInteger(guests) || guests < 1 || guests > 20) errors.push("guests must be a whole number from 1 to 20.");
  if (typeof name !== "string" || !NAME_RE.test(name.trim()) || name.length > 40) errors.push("name must use letters and spaces only (max 40 characters).");
  if (typeof phone !== "string" || !PHONE_RE.test(phone)) errors.push("phone must be exactly 10 digits.");

  let orderJson = "{}";
  if (body && body.order && typeof body.order === "object") {
    try {
      orderJson = JSON.stringify(body.order).slice(0, 4000);
    } catch {
      errors.push("order could not be read.");
    }
  }
  return { errors, orderJson };
}

// Health check for your hosting platform.
app.get("/healthz", (_req, res) => res.json({ ok: true }));

/** Public: create a booking request. This is what SITE.bookingEndpoint points to. */
app.post("/api/bookings", (req, res) => {
  const ip = req.ip || "unknown";
  if (rateLimited(ip)) {
    return res.status(429).json({ error: "Too many requests. Please try again in a few minutes." });
  }

  const { date, time, seat, guests, name, phone } = req.body || {};
  const { errors, orderJson } = validateBooking({ date, time, seat, guests, name, phone, order: req.body?.order });
  if (errors.length) {
    return res.status(400).json({ error: errors.join(" ") });
  }

  const dup = findRecentDuplicate.get({ date, time, phone: phone.trim() });
  if (dup) {
    return res.status(409).json({ error: "A request for this date, time and phone number was already received a moment ago." });
  }

  const info = insertBooking.run({
    date: date.trim(),
    time,
    seat: seat.trim(),
    guests,
    name: name.trim(),
    phone: phone.trim(),
    order_json: orderJson,
  });

  const booking = getBooking.get(info.lastInsertRowid);
  res.status(201).json({ ok: true, booking: serialize(booking) });
});

/** Admin: list bookings, optionally filtered by ?status= and/or ?date= */
app.get("/api/bookings", requireAdmin, (req, res) => {
  const rows = listBookings.all({
    status: req.query.status || null,
    date: req.query.date || null,
  });
  res.json({ bookings: rows.map(serialize) });
});

/** Admin: change a booking's status (pending | confirmed | cancelled) */
app.patch("/api/bookings/:id/status", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id." });
  const { status } = req.body || {};
  if (!["pending", "confirmed", "cancelled"].includes(status)) {
    return res.status(400).json({ error: "status must be pending, confirmed or cancelled." });
  }
  const existing = getBooking.get(id);
  if (!existing) return res.status(404).json({ error: "Booking not found." });
  updateStatus.run(status, id);
  res.json({ ok: true, booking: serialize(getBooking.get(id)) });
});

/** Admin: delete a booking entirely */
app.delete("/api/bookings/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id." });
  const existing = getBooking.get(id);
  if (!existing) return res.status(404).json({ error: "Booking not found." });
  deleteBooking.run(id);
  res.json({ ok: true });
});

function serialize(row) {
  if (!row) return row;
  let order = {};
  try {
    order = JSON.parse(row.order_json || "{}");
  } catch {
    order = {};
  }
  return { ...row, order, order_json: undefined };
}

// Fallback 404 for unknown API routes.
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

app.listen(PORT, () => {
  console.log(`Ember Tide booking API listening on port ${PORT}`);
  console.log(`Admin page: http://localhost:${PORT}/admin`);
});
