# Student check-ins, mock exams, and game rollout

Student check-ins insert only the student's attendance record. The unique
`(session_id, student_id)` key rejects duplicate requests. They do not load the
class roster or write the shared attendance session row. Class and history reads
continue deriving current counts from eligible students and their records; stored
session counters must not be treated as authoritative after student check-ins.

The portal avoids a second membership request for attendance API calls. Backend
authentication and premium authorization still run on every request. After a
successful check-in the portal updates the displayed record locally, while
background refreshes run at staggered 30–45 second intervals in visible tabs.
Expired class timestamps no longer cause repeated immediate refreshes.

Attendance windows last 30 minutes, including windows opened by “Start fresh
session.” The backend rejects other duration requests and enforces the same
deadline on existing sessions saved with longer durations. Closing manually or
reaching the class session's expiry can end a window earlier. This attendance
change does not require a database migration.

Assigned and public mocks already use shared paper locks and per-student identity
locks. Different candidates proceed concurrently; duplicate starts/submissions
for the same candidate remain serialized. Database unavailability returns a
retryable service error rather than reporting a valid login token as invalid.

## Deploy

1. From the backend, run `npx prisma migrate deploy` with the deployment's
   configured database URLs, applying `20261208000000_game_question_queue`.
2. Generate the Prisma client and deploy the backend.
3. Deploy the student portal. The updated backend supports older game clients
   during rollout; they start their 30-second clock after questions are read.

The migration adds a persisted shuffled queue and timer start timestamp to game
sessions. New clients load questions with `?prepare=true`, then acknowledge
readiness with `POST /games/sessions/:id/ready`. Existing rounds retain their
original timer start; active rounds use the new 30-second limit after deployment.

## Verification and capacity

`node --test test/*.test.js` checks attendance eligibility and duplicates, a
350-request check-in burst against fixture storage, and 500 independent mock
identities sharing a paper using the lock model. These are regression tests,
not a measurement of production database throughput.

The student portal's `node --test test/*.test.mjs` checks immediate preloaded
question display, slow/failed save recovery, authoritative scoring and expiry,
membership forwarding, and calculator access in both past-question modes.

Before claiming support for 500 simultaneous real candidates, run a staged load
test against an isolated database with the same hosting/pool configuration. Cover
the initial sign-in/start burst, answer saves, simultaneous final submissions,
attendance writes, and background refreshes. Measure error rate, p95 latency,
function duration/memory and database connection utilization. Check the deployed
`DATABASE_URL` uses the provider's application pooler and size per-instance
connections against the database's total limit. Do not increase pool sizes
without that budget; scaled server instances multiply connection usage.

The connected Vercel log read on December 8, 2026 returned no matching production
errors in its available recent 30-minute window. The historical crash itself
was not reproduced. No production migration or deployment was performed here.
