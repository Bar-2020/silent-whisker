# API

Draft. CloudFront in front of an API Gateway HTTP API and Lambda (D-38); every path below is served under `/api/` (D-60). JSON. Errors are `{ "code": "SOME_CODE" }` with the HTTP status. A per-member limit answers
`RATE_LIMITED` (429, with `Retry-After`, R-21); the front door's own throttle answers a bare 429 (D-60).
"Member" means a valid Google sign-in through Cognito, sent as the ID token (D-59). Every route needs one (R-22). The front door refuses a missing or invalid token itself, with a bare `401`; a handler answers `UNAUTHORIZED` (401) when the token is valid but is not an ID token.
Wherever an answer shows another member (a name beside a log, post, comment, message or the "added by" of a spot) it carries only the full name, the chosen photo and `is_admin`, which every member sees as a badge (D-70, D-128). Scheduled jobs (the import, the re-check, the city list) have no route (D-140).
A token of an account that was deleted is refused by every route with `UNAUTHORIZED` until it expires (D-109). A banned member can call only the reads, every `GET` and `POST /cats/feed`, and `DELETE /profile` (R-08, D-72, D-71). A member who has not accepted the current terms can call only `GET`, `PATCH` and `DELETE /profile`; every other route answers `TERMS_REQUIRED` (R-36).

| Method and path | Who | Does | Refusals |
|---|---|---|---|
| `GET /spots?bbox=` | member | The answer and its query are described [below](#the-read-routes). Spots in the box at their exact point, the box covering at most 9 cells (D-121): every city station, and the custom spots R-03 allows, using the optional `lat`, `lng`, `accuracy_m` (not stored). An admin also gets every `awaiting_admin` spot (R-27); the creator gets their own `in_moderation` and `awaiting_admin` spots and the ones `rejected` in the last 7 days (D-118). Each spot carries whether kittens seen is active (R-35), so the list of spots to feed can rank them (D-103), and its photo as a short-lived link (D-138). That list asks for the box around the phone, not the viewport | `AREA_TOO_LARGE` (400, D-121), `INVALID_INPUT` |
| `POST /spots` | member | Create a custom spot, saved `in_moderation` (R-27), from either `address` (looked up) or `lat`, `lng`, `accuracy_m` ("my location"), plus a required `name` (R-41) and an optional `photo_key`, which also needs the phone's `lat`, `lng`, `accuracy_m` (R-39). The stored address is the lookup's (D-124). The paid checks have 28 seconds; what they do not finish waits `in_moderation` (D-126) | `DAILY_LIMIT` (R-12), `ADDRESS_NOT_FOUND` (D-43), `NAME_REQUIRED` (R-41), `LOCATION_REQUIRED` (D-43, also a photo sent with a missing or vague position), `PHOTO_TOO_FAR` (R-39), `INVALID_INPUT` (a bad body, or a `photo_key` that is not the caller's or already used, D-125), `CHECK_UNAVAILABLE` (503: the address lookup is down, D-123), `BANNED`, `MODERATION_REJECTED` |
| `POST /uploads` | member | A presigned POST (a URL and the form fields) for one photo, to the key `quarantine/<user_id>/<ulid>` that the server makes, of at most 500 KB and an image type (R-11), valid for a few minutes; the answer carries the `photo_key`. An upload no spot claims expires after 1 day (D-125) | `BANNED`, `UPLOAD_LIMIT` (R-30) |
| `POST /spots/{id}/logs` | member | Create a feeding or water log from `kind`, `amount`, `lat`, `lng`, `accuracy_m` and an optional `left_state` (`none`, `some` or `plenty`: kept when the log counts, dropped without a word when it does not, with the same answer either way; any other value is `INVALID_INPUT`, D-93). The answer is only counted or unverified, never the distance | `BANNED`, `ATTEMPT_LIMIT` (R-17), `TOO_SOON` (R-10), `LOG_LIMIT` (R-13), `INVALID_INPUT` |
| `POST /spots/{id}/logs/{log_id}/cancel` | the member who made the log | Cancel your own log within 10 minutes (R-37, D-79); it becomes `removed` and the spot's timers go back | `BANNED`, `NOT_FOUND` (also for someone else's log), `TOO_LATE` |
| `POST /spots/{id}/empty` | member | Report the food or the water as empty (D-19) | `BANNED`, `ATTEMPT_LIMIT` (R-17), `REFUSED` (R-16, one answer for every failed check) |
| `POST /spots/{id}/kittens` | member | Report that kittens were seen at the spot, from `lat`, `lng`, `accuracy_m`. No log is needed and no timer changes (R-35) | `BANNED`, `ATTEMPT_LIMIT` (R-17), `REFUSED` (R-35, one answer for every failed check, also when kittens are already reported) |
| `GET /spots/{id}` | member | Spot detail with the exact address, counted logs (unverified ones are not listed, R-09), approved cats with their like counts, whether kittens seen is active (R-35), the photo as a short-lived S3 link (D-138); a custom spot only as R-03 allows, from the same optional `lat`, `lng`, `accuracy_m` | `NOT_FOUND` (also when R-03 hides it, so a hidden spot looks like a missing one) |
| `POST /cats` | member | Post a cat photo from `photo_key`, a required `name` (R-34), and either `spot_id` (a cat at a spot) or `lat`, `lng` (a random cat; rounded to a neighbourhood cell and not stored; with neither, the profile city is used) (D-44) | `BANNED`, `NAME_REQUIRED` (R-34), `DAILY_LIMIT` (R-25), `NO_CAT_IN_PHOTO` (R-25), `MODERATION_REJECTED` |
| `POST /cats/feed` | member | The next 20 photos of the feed: recent approved cat photos close by that the member has not seen, most liked first, skipping the ids in `seen` (the photos the app has shown, the last few hundred), then the seen ones again when none are left; each with a place tag and no coordinates (R-28, R-29, D-45). Optional `lat`, `lng`, rounded to a neighbourhood cell (else the profile city); they are not stored. It is a POST only because the `seen` list is too long for a URL; it writes nothing | |
| `POST /cats/{id}/like` | member | Like, or take the like back (R-26) | `BANNED` |
| `POST /cats/{id}/remove`, `POST /cats/{id}/comments/{comment_id}/remove`, `POST /spots/{id}/messages/{message_id}/remove` | the author | Remove your own photo, comment or chat message (R-38, D-80); never a hard delete | `BANNED`, `NOT_FOUND` (also for someone else's) |
| `GET /cats/{id}/comments`, `POST /cats/{id}/comments` | member | Read or write comments | `BANNED`, `CHAT_RESTRICTED` (R-08), `DAILY_LIMIT` (R-25), `MODERATION_REJECTED` |
| `GET /cat-alerts?bbox=` | member | Cat alerts shown under R-24, with their exact point (D-47); the map and the list use the same answer. With `past=1`, the alerts that expired in the last 7 days, for every member | |
| `GET /cat-alerts/{id}` | member | One alert, for its own page (D-83), when R-24 shows it to members (past alerts included) | `NOT_FOUND` |
| `POST /cat-alerts` | member | Raise a cat alert from `kind` (`danger`, `sick` or `neuter`), `lat`, `lng`, `accuracy_m`, `note`, `photo_key` (D-41) | `BANNED`, `DAILY_LIMIT` (R-23), `LOCATION_REQUIRED` (R-23, missing or too vague), `NO_CAT_IN_PHOTO` (R-25), `MODERATION_REJECTED` |
| `POST /cat-alerts/{id}/resolve` | the member who raised it, or an admin | Hide a cat alert now (D-84) | `FORBIDDEN`, `ALREADY_RESOLVED` (R-24), `BANNED` |
| `POST /cat-alerts/{id}/extend` | admin | Extend a cat alert (12 hours, or 7 days for `neuter`, any number of times; also while it is in the past list) | `FORBIDDEN`, `ALREADY_RESOLVED` (R-24) |
| `GET /spots/{id}/messages`, `POST /spots/{id}/messages` | member | Chat of a spot (D-48) | `BANNED`, `CHAT_RESTRICTED` (R-08), `CHAT_PAUSED` (R-33), `MODERATION_REJECTED` |
| `GET /search?q=` | member | Spots by name, as the member types, in all of Israel and with no phone position (D-127): city stations, the caller's own spots, custom spots that need help (red or orange) and, for an admin, every approved spot; those with kittens seen first (R-35). The list it reads is up to 5 minutes old, so a new spot can take that long to show. Spots only: the app asks the geocoder for cities, streets and addresses itself, when the member submits (D-88). No match is an empty list | `INVALID_INPUT` (a missing, blank or too long `q`, [below](#the-read-routes)) |
| `PATCH /spots/{id}` | creator or admin | Rename a custom spot, set `active`, or send a new `photo_key` with the phone's `lat`, `lng`, `accuracy_m` (R-39). From the creator, `active: false` is saved as a request and the spot stays active (R-32), and a new photo waits for an admin as `photo_awaiting_admin` while the old one stays; from an admin each applies at once (the photo once the check passes, D-130) | `FORBIDDEN` (another member, or a city station, R-20), `NOT_FOUND`, `INVALID_INPUT`, `NAME_REQUIRED` (R-41), `MODERATION_REJECTED`, `LOCATION_REQUIRED`, `PHOTO_TOO_FAR` (R-39), `DAILY_LIMIT` (R-40), `CHECK_UNAVAILABLE` (503: the check cannot run, so nothing changes, D-120) |
| `POST /reports` | member | Report a spot problem (`target_type` `spot`, a `reason`: `wrong_place`, `gone`, `duplicate` or `other`): nothing is hidden. One report per member per spot (D-81, D-137). Reports of cat posts, comments and messages (`target_type` `cat_post`, `comment`, `message`, hidden from the reporter at once) come with their phases | `BANNED`, `INVALID_INPUT`, `NOT_FOUND` (a spot that is missing, or that R-03 hides from the caller, answers alike), `DAILY_LIMIT` (R-40) |
| `GET /profile` | member | The caller's profile, shaped as `ProfileResponse` ([`profile.schema.ts`](../shared/schemas/profile.schema.ts)): `display_name` and `city_id` (the code of the city picked from the list, D-117) are `null` until set, `avatar_url` is the Google photo only when `show_google_photo` is true (D-21), `is_admin` is the admin flag (D-128), `terms_accepted` says whether the current terms were accepted (R-36). The first call after sign-in creates it from the token (D-59), with no name or city yet and nothing accepted. A banned member still gets it, so the app can say so. Never cached | `UNAUTHORIZED` |
| `PATCH /profile` | member | Update profile, with the body `ProfileUpdate` ([`profile.schema.ts`](../shared/schemas/profile.schema.ts)): the full name (D-61, D-116) and `city_id`, a code from the list of cities (D-117), whether to show the Google photo (asked at first sign-in, D-27), and `accept_terms: true` (required on the first save, and again when the terms change, D-69). Other fields are ignored. The name is checked on the spot and saved only if the check passes (D-62); the city needs no check, only a code that is on the list. The answer is the profile, as in `GET /profile` | `BANNED`, `PROFILE_SAVE_DAILY_LIMIT` (429, `Retry-After`: 5 saves that change the name a day, D-61), `RATE_LIMITED` (the daily write budget), `INVALID_INPUT` (also a missing `accept_terms`, a first save without both name and city, or a `city_id` that is not on the list), `NOT_FOUND` (call `GET /profile` first), `MODERATION_REJECTED`, `CHECK_UNAVAILABLE` (503: the check cannot run, the spending cap is reached or AWS is down, D-62) |
| `DELETE /profile` | member | Delete the account (D-71), in two calls with the same JSON body `ProfileDelete` ([`profile.schema.ts`](../shared/schemas/profile.schema.ts)): `{ "confirm": false }` only checks and answers `{ "deleted": false }`, deleting nothing; `{ "confirm": true }` deletes and answers `{ "deleted": true }` (D-109). The member's personal data goes and the row is marked deleted (it keeps only `user_id`, `status` and `deleted_at`, so a ban stays), their content is removed or made anonymous, and the sign-in goes with it: an active member's Cognito user is deleted, so the same Google account can sign up again as a new member (D-112); a banned member's is only disabled, so a ban stays. Works before the terms are accepted and for a banned member. After it, the old ID token is refused (`UNAUTHORIZED`) by every route until it expires | `INVALID_INPUT` (no `confirm`, or not a boolean), `UNAUTHORIZED` (the token belongs to an account already deleted). Not counted in the daily write budget (D-109) |
| `POST /admin/users/{id}/ban`, `.../unban`, `.../restrict-chat`, `.../unrestrict-chat` | admin | Ban or restrict chat, and undo either (D-81) | `FORBIDDEN` |
| `GET /admin/reports?status=open` | admin | Open reports, content and spot problems, each with its `reason` and the target's exact point when it has one, so the app sorts them by distance (D-78, D-81) | `FORBIDDEN` |
| `POST /admin/reports/{target_id}/hide`, `.../keep` | admin | Close every open report on an item: hide the item for everyone, or keep it. `hide` is for content only; a spot problem is closed with `keep` after the admin acted, for a custom spot through `PATCH /spots/{id}` (D-81) | `FORBIDDEN`, `INVALID_INPUT`, `DAILY_LIMIT` (R-40) |
| `GET /admin/spots?status=awaiting_admin`, `POST /admin/spots/{id}/approve`, `.../reject` | admin | List custom spots `awaiting_admin` (never an `in_moderation` one, so an admin never sees an unchecked photo, D-118), the inactive requests and the new photos waiting for an admin; approve or reject a spot (R-27, R-32) | `FORBIDDEN`, `NOT_FOUND`, `DAILY_LIMIT` (R-40) |
| `POST /admin/spots/{id}/photo/approve`, `.../photo/reject` | admin | Approve the creator's new photo (it replaces the old one, which is kept as `removed`) or reject it (R-39, D-130) | `FORBIDDEN`, `NOT_FOUND`, `DAILY_LIMIT` (R-40) |
| `POST /admin/spots/{id}/pause-chat`, `.../resume-chat` | admin | Pause or resume the chat of a spot (R-33) | `FORBIDDEN` |

## The read routes

- `GET /spots?bbox=south,west,north,east`: degrees, the edges of the box are inside it. `lat` and `lng` together, and `accuracy_m` only with them, are the phone's position (R-03); a missing or malformed `bbox`, a half position or a number out of range is `INVALID_INPUT`; any other parameter is ignored. The answer is `{ "spots": [...] }`, each a `Spot` ([`spot.schema.ts`](../shared/schemas/spot.schema.ts)): no other field, never `created_by` or a cat photo (R-28). `GET /spots/{id}` answers one `Spot`; an id that is no spot, or is hidden, is the same `NOT_FOUND` (R-03). Until photos are built `photo_url` is null (D-138). Logs and cats join the spot page with their phases.
- `GET /search?q=`: `q` is 1 to 60 characters after trimming (the longest name, R-41), else `INVALID_INPUT`; no position is read. It matches a part of the name after the preparation of D-127. The answer is `{ "spots": [...] }`, each a `SpotSearchResult` ([`spot-search.schema.ts`](../shared/schemas/spot-search.schema.ts)): `spot_id`, `spot_name`, `lat`, `lng`, `kittens_seen`; at most 20, kittens seen first, then by prepared name. Only `approved` spots are listed; a spot waiting for a check or an admin is not found by search, its creator finds it on the map.
- Front-door throttle per second, then burst (`shared/constants/api.json`, D-61's way, from the Phase 3 plan): `GET /spots` and `GET /spots/{id}` 2 and 10, `GET /search` 5 and 10. A banned member may call all three (R-08); a member who has not accepted the terms gets `TERMS_REQUIRED` (403, R-36).
- A failure the function did not expect, such as the database refusing or timing out, answers `500` with `{ "code": "SERVER_ERROR" }` only: never the database's message, a table name or an ARN (R-01).

## Daily limits

Every write action has its own limit per member, admins included, counted in `daily_usage_counters` (R-40, D-131). Over it the answer is `DAILY_LIMIT` (429, `Retry-After`, "try again tomorrow") and nothing is saved; an upload answers `UPLOAD_LIMIT` as above. Reads keep only the front door's throttle. Constants in `shared/constants/`:

| Action | Constant | A day |
|---|---|---|
| New custom spot (R-12) | `NEW_SPOTS_PER_DAY` | 5 |
| Photo upload, for any use (R-30) | `UPLOADS_PER_DAY` | 20 |
| New photo for an existing spot | `SPOT_PHOTO_CHANGES_PER_DAY` | 5 |
| Rename a spot | `SPOT_RENAMES_PER_DAY` | 5 |
| Ask to mark a spot inactive | `INACTIVE_REQUESTS_PER_DAY` | 5 |
| Report a spot problem (and one per spot) | `SPOT_REPORTS_PER_DAY` | 20 |
| Admin: approve or reject, spots and photos | `ADMIN_SPOT_REVIEWS_PER_DAY` | 200 |
| Admin: close a report | `ADMIN_REPORT_CLOSES_PER_DAY` | 200 |
| All writes together, member (R-21) | `WRITES_PER_DAY` | 100 |
| All writes together, admin | `ADMIN_WRITES_PER_DAY` | 400 |

## Static files

Same CloudFront distribution as the app (no CORS). Not Lambdas. No per-IP limit: there is no WAF for now (R-21, D-38).

| Path | Holds |
|---|---|
| `/`, `/privacy`, `/terms` | The public landing page, privacy policy and terms: the only pages open without sign-in (R-22) |
| `/locales/he.json`, `/locales/en.json`, `/locales/ar.json`, `/locales/ru.json` | All UI strings (D-32, D-85) |
| `/manifest.webmanifest` and its icons | What the browser needs to install the app (D-01) |

## App pages

Drawn in the browser; CloudFront serves `index.html` for any address without a file extension (D-63). Every one
needs a sign-in: a visitor who opens a link is sent to Google and then lands on that page (D-83).

| Path | Opens |
|---|---|
| `/spots/{spot_id}` | One spot (a link a member can share; it opens only if R-03 shows the spot to the person who opens it) |
| `/alerts/{cat_alert_id}` | One cat alert (while R-24 shows it) |
| `/profile`, `/auth/callback` | Profile; the sign-in return (D-59) |

The paths of the map and the other tabs are chosen when they are built. An id in an address has no dot (D-63): a municipal `spot_id` is its source id and a hash, never a name with a dot.
