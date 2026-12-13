# Panic Productions: Event Line Queue

A QR waitlist for a live performer at a private event, like a restaurant's waitlist for tables. Guests scan a printed sign, join the waitlist on their own phone, and get an in-page alert when it is their turn. No app to install, no texting, no phone numbers.

Panic Productions presents sessions with Sally. Built by Jason Goodrick, October 2026.

## What it does

Four screens, one small server:

- **Guest phones.** Scan the QR code, enter a name, and see your place in line with a wait estimate. A full-screen alert with sound and vibration says "On deck" and then "Head up now." From the alert a guest can confirm "I'm on my way," skip back a spot (twice, then move to the end), or leave the line. Guests can share a read-only link so a partner can follow along.
- **Reader iPad.** For the performer: who is up next, a session timer, and three big buttons (Next, Pause, Not here). The reader can start early before the scheduled start time.
- **Host dashboard.** For whoever runs the night: the live line and waitlist, no-show and remove controls, editable alert messages, a schedule extension, Wi-Fi details for the sign, and an "End night" button that wipes all guest data.
- **TV board.** Now, Up next, and the next two On deck, in large type with first name and last initial only.

There is also a printable sign (`/sign`) with the join QR code and an optional Wi-Fi line and Wi-Fi QR code.

The schedule, capacity and waitlist logic:

- Signups open at 6:00 PM. Sessions begin at 6:30 PM. Wait estimates count from the start time and then from the real average turnaround.
- At 6:20 the first guest is told to head up and the second is put on deck. Nothing starts until the reader taps Next.
- The list is sized by time, so it closes when the projected finish passes 9:30 PM. A waitlist of about an hour sits behind it and promotes in order.
- A one-time extension to 10:30 PM is available to the host.

## Stack

- Node 22 with the built-in `node:sqlite` module. No external database.
- Plain `http` server, ES modules, no framework and no build step.
- One dependency: [`qrcode`](https://www.npmjs.com/package/qrcode), used server-side to draw the QR codes.
- Server-sent events for live updates, with a polling fallback.
- Vanilla JavaScript and CSS on the front end.

All state (queue, waitlist, timers, settings) lives in SQLite on disk, so a restart or crash loses nothing.

## Tests

37 tests, using Node's built-in test runner:

```
npm test
```

They cover the engine (timing, capacity, waitlist promotion, skips, no-shows, pauses, the early start), the HTTP layer (security headers, rate limits, privacy, recovery, the TV and sign pages) and persistence. That includes a crash-recovery test that starts a real server process, kills it with `kill -9`, restarts it, and checks that the queue, timers and settings come back identical.

## Privacy and security

- Staff PINs are stored as scrypt hashes, with a lockout that escalates on repeated wrong guesses.
- Guest and staff tokens are stored hashed. Staff pages sit behind secret path tokens as well as PINs.
- Rate limits per IP (signups, recovery attempts) and a honeypot field on the signup form. Events at one venue share one IP, so the limits are set with that in mind.
- JSON-only POST bodies, strict Content-Security-Policy and other security headers, and HttpOnly cookies.
- The public TV board shows first name and last initial only.
- Data deletes itself: all guest data is wiped automatically 24 hours after the last activity of the night. The host can also tap "End night" to erase it immediately, and the database file is scrubbed afterward.

## Run it locally

```
npm install
ALLOW_TEST_CLOCK=1 HOST_PIN=1234 READER_PIN=5678 npm start
```

The server prints the guest, host, reader and TV links. The default event date is fixed in `src/config.js` and can be changed with `EVENT_DATE=YYYY-MM-DD` (times are US Eastern). With `ALLOW_TEST_CLOCK=1` the host Setup tab has a test clock that jumps to times like 6:00 PM or 9:29 PM, so you can try the whole night at any time.

### Settings (environment variables)

| Variable | Purpose |
| --- | --- |
| `PORT` | Port to listen on (default 3000) |
| `DATA_DIR` | Where the SQLite database lives (default `./data`) |
| `PUBLIC_URL` | Public address used for printed links and the sign |
| `HOST_PIN`, `READER_PIN` | First-run 4-digit PINs (stored hashed; changeable in the host Setup tab) |
| `TRUST_PROXY` | Set to `1` behind a proxy so per-IP limits see the real client address |
| `ALLOW_TEST_CLOCK` | Set to `1` to enable the test clock. Leave unset for a real event |
| `EVENT_DATE` | Event date, `YYYY-MM-DD` |
| `PER_IP_SIGNUPS_PER_HOUR` | Signup cap per IP (default 100) |

## Deploy

`render.yaml` is a Render Blueprint: a Node web service with a 1 GB persistent disk mounted at `/data`. The service needs a plan that stays awake and keeps a disk. Any host that runs Node 22 and offers a persistent disk will work.

## Project layout

```
server.js        starts the server and prints the staff links
src/engine.js    queue, schedule, alerts and views (no I/O)
src/app.js       HTTP routes, auth and rate limits
src/db.js        SQLite storage
public/          guest, reader, host and TV pages and assets
test/            the 37 tests
```
