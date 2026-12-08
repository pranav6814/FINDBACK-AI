Handoff: FindBack AI (hackathon PS 01)
What it does
AI-powered campus lost and found. Matches lost and found reports using photos,
descriptions, time and location, verifies ownership with secret questions, and
confirms a safe handover with a one-time code.
Run it
Needs Node.js 22 or newer. There are no npm dependencies to install.
Optional: copy `.env.example` to `.env` and add `GEMINI_API_KEY` and `ADMIN_TOKEN`
(never commit `.env`).
`npm start`, then open http://localhost:8080
Verify it
`npm run check` parses every JavaScript file and flags leftovers.
`npm test` runs the 68 tests with a coverage gate (90% lines and functions, 80% branches).
CI (`.github/workflows/ci.yml`) runs both on every push and pull request.
Manual check of the main flow: lost report, found report, match, secret question, one-time code.
Notes for the next person
Data lives in one JSON file plus a photo folder (`DATA_DIR`). That suits one server.
On serverless hosting such as Vercel the disk is temporary, so reports can disappear
between restarts. A database would be the next step.
Gemini is optional. Without a key the app matches on text, place, time and colour.
The Vercel entry points are `api/[...slug].js` and the handler at the end of `src/app.js`.
Leave them in place unless you re-test the Vercel deploy.
Security: X-Frame-Options DENY, CSP frame-ancestors none, stricter AI-path rate limit
(20/10 min), constant-time admin token compare, CSRF + SameSite=Strict cookies.
