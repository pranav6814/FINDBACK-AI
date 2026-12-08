# FindBack: the Lost & Found Detective

An agentic lost-and-found platform for campuses (Prompt Wars, PS 01). It connects lost reports with found
submissions using AI visual photo matching, descriptions, timestamps, and campus locations; verifies
ownership deterministically; notifies users; and coordinates safe recovery.

## How it meets the problem statement

| Requirement | How |
|---|---|
| Analyse images, descriptions, timestamps, locations | Intake, PhotoStore, Gemini Visual Matcher (`gemini-flash-latest`), and Matching agent |
| Identify potential matches autonomously | Category/time filtering + top-5 visual pair comparison with cached pair scores |
| Verify ownership through relevant questions | Rule-based Verification agent with salted HMAC-SHA256 hashes (plural & number-word tolerant) |
| Notify users | Dashboard summary & filters, notifications, native `<dialog>` match alerts, and visibility-aware 5s polling |
| Facilitate recovery | One-time 6-digit handover code, 5-stage progress stepper, and human help desk escalation |

## Agents

```
report -> Intake -> Matching (Top-5 Gemini Visual / Colour Fallback) -> Verification -> Recovery
                                                                             |
                                                                             +-> help desk (3 item or 5 user failures)
```

- **Intake** (`src/agents/intake.js`): extracts text attributes and, when `GEMINI_API_KEY` is set, photo attributes.
- **Visual & Attribute Matching** (`src/agents/matching.js`, `src/gemini.js`, `src/photoStore.js`): validates and stores photos server-side outside `public/` under git-ignored `DATA_DIR/photos/`, pre-filters candidates by category and time, and compares at most the top 5 photo pairs via Gemini (`gemini-flash-latest`, strict JSON schema `{ score, reasons }`, text in images treated strictly as data). When both photos exist, visual similarity carries 70% of the score weight; pair scores are cached so `GET` page views never call the API. Falls back cleanly to 64-bin colour signature + text/location/time matching when Gemini is unavailable or unconfigured.
- **Verification** (`src/agents/verification.js`, `src/text.js`): deterministic HMAC-SHA256 verification forgiving simple plurals (`keys`/`key`) and number words (`3`/`three`), while blocking answer-stuffing and prompt injection.
- **Coordinator / Recovery** (`src/service.js`): owns account-scoped life cycles, `O(k)` category/type bucket indexing, notifications, agent timelines, and 6-digit handover verification.

## Accounts & Security

- `crypto.scrypt` password hashing with per-user 16-byte salts.
- Random session tokens in `HttpOnly`, `SameSite=Strict` cookies (`Secure` when `NODE_ENV=production`) with 24h expiry.
- Double-submit `X-CSRF-Token` validation and `Origin`/`Host` checks on state-changing routes.
- Dedicated login/register rate limiting and generic `"Invalid email or password."` errors.
- Users only see their own reports; nobody can claim their own found item (`403`).
- Wrong claim attempts are counted **per found item (3)** and **per user account (5)**.
- Claimants never see the finder's photo, title, description, or secret answers before verification.
- Help desk endpoints (`/api/admin/reviews*`) remain protected by `ADMIN_TOKEN`; staff actions require confirmation via `<dialog>`.
- Readiness health endpoint (`GET /api/health`) and `Dockerfile` `HEALTHCHECK` expose non-sensitive status only.
- Strict `Content-Security-Policy`, magic-byte image validation, browser EXIF stripping, request size limits, and zero `innerHTML`.

## Run

Needs Node 22 or newer. There are no npm dependencies to install.

```bash
npm start      # http://localhost:8080
npm test       # unit, API, Gemini, and UI/a11y tests with coverage
```

Configure optional variables via `.env` (see `.env.example`):

- `PORT` (default `8080`)
- `DATA_DIR` (default `data`)
- `DATA_FILE` (default `data/data.json`)
- `GEMINI_API_KEY` / `GEMINI_MODEL` (default `gemini-flash-latest`)
- `ADMIN_TOKEN` (16+ characters)
- `NODE_ENV=production` (enables `Secure` cookies) and `TRUST_PROXY=1`

## Two-minute demo

1. **Create finder account:** Register in **Sign in / Create account**, open **I found something**, report a Bag (`"Black backpack"`, Library, optional photo preview, secret question answer `"blue dolphin"`), and sign out.
2. **Create owner account:** Register a second account, open **I lost something**, and report a matching item (or matching photo).
3. **My reports:** View the match card (and AI/fallback badge), open the agent timeline and 5-stage recovery stepper, try a wrong answer (dialog feedback) and then `"a blue dolphin"`, and copy the 6-digit handover code from the dialog.
4. **Handover:** Sign back into the finder account and enter the 6-digit code. Both reports show **Returned**.

## Accessibility (WCAG 2.2 AA)

Semantic landmarks, skip link, labelled controls, step-by-step report wizard with `<img id="photo-preview">` preview, native `<dialog>` pop-ups with focus restoration on close, `aria-live` status and error announcements, 44px touch targets, light/dark themes, and `prefers-reduced-motion: reduce` support.

## Deploy (Cloud Run)

```bash
gcloud run deploy findback --source . --allow-unauthenticated --max-instances 1 \
  --set-env-vars ADMIN_TOKEN=<random>,GEMINI_API_KEY=<key>
```

## Known limits

- Data is stored as JSON + local files in `DATA_DIR` for single-instance deployment; use an external database and object storage for multi-instance production.
- Notifications use in-app polling and native dialogs (no email or SMS).
- Anyone with an email address can register; a production campus deployment should integrate campus SSO.
