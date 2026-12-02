# Admin leaderboard loading

Deploy the backend before the admin frontend. No database migration or backfill is required.

`GET /api/admin/leaderboard` accepts `cohort=premium|public`, optional `exam` (quiz UUID),
`range=all|day|week|month`, and optional `subject` (the subject key returned in `subjects`).
It returns compact ranked `entries`, the available `subjects`, and the effective selected `subject`.
Both this route and the history route require `verifyAdmin`.

Premium standings query completed premium submissions once, selecting only score fields and
subject/student metadata. Every premium participant is returned. Regular accounts are excluded.
Public standings read the first-attempt grade ledger and compact attempt metadata, rank candidates,
then fetch answers and exam papers only for the winning 50 candidates' eligible attempts.
Public subject rankings need subject scores for all eligible candidates to find the correct top 50;
this mode therefore reads more score data than the overall public standings.
Public subject scores are still derived from existing answer records because historical public
attempts do not store subject totals. Papers are fetched once per request, not once per candidate/page.

`GET /api/admin/leaderboard/attempts` accepts the same filters plus required `student`
(premium student UUID or `public:<normalized-email>`). It returns that student's score history,
including public replays with `countsForGrade: false`, without answers, answer keys, or access codes.
Exam/date/subject filters also apply to the history. No history is included in the standings payload.

The admin frontend proxies these calls through `/api/leaderboard`, with `student` selecting the
history endpoint. It no longer crawls `/admin/submissions` in batches of 200, downloads unrelated
cohorts, or waits for exam options before displaying standings. Histories load on expansion and
are reused until filters change or standings refresh. A Refresh standings button replaces the
automatic full-history refresh every 30 seconds. Responses remain uncached (`no-store`).

Validation: backend tests cover 1,205 premium participants with one submission query, the public
top-50 cutoff before answer loading, subject rankings outside the overall top 50, multiple attempts,
replay exclusion, scope filters, payload privacy, and admin route guards. Frontend tests cover
compact loading independent of exam options, stale-response cancellation, lazy histories, retry,
and the authenticated proxy. Production latency must be measured after deploying both services;
fixture test durations are not production timing measurements.
