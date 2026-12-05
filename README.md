# Ember Tide booking API

A small Express + SQLite backend for the Ember Tide restaurant site. It gives
the "Request my table" button on the site something real to talk to:

- `POST /api/bookings` — the site posts a booking request here (already wired
  up in `index.html`'s `SITE.bookingEndpoint` / form handler).
- `GET/PATCH/DELETE /api/bookings` — token-protected endpoints to list and
  manage requests.
- `/admin` — a plain HTML page (no build step) where you paste your admin
  token once and get a table of requests with Confirm / Cancel / Delete
  buttons.

Everything is stored in one SQLite file (`bookings.db`). No external database
to set up.

## 1. Run it locally

```bash
cd backend
cp .env.example .env
# generate a token and put it in .env as ADMIN_TOKEN:
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
npm install
npm start
```

Server runs on `http://localhost:4000` by default. Visit
`http://localhost:4000/admin` and paste in the same token.

Test it without the website, with curl:

```bash
curl -X POST http://localhost:4000/api/bookings \
  -H "Content-Type: application/json" \
  -d '{"date":"Sat Dec 06 2026","time":"19:00","seat":"Terrace","guests":2,"name":"Test","phone":"9876543210","order":{}}'
```

Then open `/admin`, paste the token, and the request should appear.

## 2. Deploy it somewhere it stays running

Any Node host works. Two easy free/cheap options:

### Render (recommended — simplest)
1. Push this `backend/` folder to a GitHub repo (or the whole project, Render
   lets you set a "root directory").
2. On render.com: **New → Web Service**, connect the repo, set:
   - **Root directory:** `backend`
   - **Build command:** `npm install`
   - **Start command:** `npm start`
3. Under **Environment**, add `ADMIN_TOKEN` (and `ALLOWED_ORIGINS` once you
   know your site's URL).
4. **Persistence matters:** Render's free web services use an *ephemeral*
   filesystem — `bookings.db` will be wiped on every deploy/restart. Add a
   **Render Disk** (Settings → Disks, e.g. mount `/data`, 1GB is plenty) and
   set `DB_PATH=/data/bookings.db` in the environment variables so the
   database survives restarts.

### Railway
Same idea: new project from the repo, root directory `backend`, Railway
auto-detects `npm start`. Add a **Volume** mounted at e.g. `/data` and set
`DB_PATH=/data/bookings.db` the same way, for the same reason (without a
volume, the SQLite file disappears on redeploy).

### Your own VPS
`git clone`, `cd backend`, `.env`, `npm install`, then run it under `pm2` or
a `systemd` service so it restarts on crash/reboot, e.g.:
```bash
npm install -g pm2
pm2 start server.js --name ember-tide-api
pm2 save
```

## 3. Point the website at it

Once deployed you'll have a URL like `https://ember-tide-api.onrender.com`.

In `index.html`, find this line near the top of the `SITE` object:
```js
bookingEndpoint: "", // URL that accepts a JSON POST. Empty = demo only.
```
and change it to:
```js
bookingEndpoint: "https://ember-tide-api.onrender.com/api/bookings",
```
That's the only change needed on the site — the `fetch(...)` call that posts
the form is already there and already matches what this API expects.

Also set `ALLOWED_ORIGINS` in the backend's environment to your real site
origin (e.g. `https://embertide.vercel.app`) once you know it, instead of
leaving it as `*`, so only your site can submit bookings.

## 4. Data shape

Each request stored looks like:
```json
{
  "id": 1,
  "date": "Sat Dec 06 2026",
  "time": "19:00",
  "seat": "Terrace",
  "guests": 2,
  "name": "Asha Rao",
  "phone": "9876543210",
  "status": "pending",
  "created_at": "2026-12-05T10:15:00.000Z",
  "order": { "xlb": 2, "duck": 1 }
}
```
`status` is one of `pending`, `confirmed`, `cancelled` — change it from the
`/admin` page as requests come in and you decide on them.

## 5. Notes / next steps if you want to go further

- **Email/SMS on new booking:** add a call inside `app.post("/api/bookings")`
  in `server.js` right after `insertBooking.run(...)` — e.g. send yourself an
  email via Resend/SendGrid, or a WhatsApp/SMS via Twilio.
- **Capacity limits:** right now any number of requests can land on the same
  date/time/seat — there's no table-count limit. If you want to cap it, that
  logic goes in the same handler, before `insertBooking.run(...)`.
- **Multiple admins / real auth:** this uses one shared token for simplicity.
  If more than one person needs access with different permissions, swap
  `requireAdmin` for real login (e.g. sessions + hashed passwords).
