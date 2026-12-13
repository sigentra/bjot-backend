# Resend a student access code

The student login page opens an email dialog from **Resend access code**. It calls
the public student-app route `POST /api/auth/resend-access-code`, which forwards
only the email through the server-only `BACKEND_URL` to the backend's public
`POST /api/auth/quiztaker/resend-access-code` endpoint.

Email matching trims whitespace and ignores case. An active account's existing
access code is mailed to its stored registration address. Login credentials,
membership, and subscriptions are unchanged. For legacy duplicate addresses, the
premium account takes priority. Unknown, inactive, and code-less accounts receive
the same confirmation without sending email. Codes are never included in the
resend API response.

An atomic database claim allows one send per account per minute across server
instances. SMTP runs outside a transaction; failed delivery releases that
request's claim so the student can retry. This uses the existing SMTP service and
its `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS` configuration. Email
links use `STUDENT_APP_URL` (preferred) or `FRONTEND_URL`, with `/login` as the path.

Apply migration `20261208010000_access_code_resend` using `npx prisma migrate
deploy`, generate the Prisma client, then deploy the backend and student portal.
The migration adds nullable `quiz_takers.access_code_resent_at`; existing
accounts require no data changes. Until the backend is updated, the dialog
reports an unavailable service and allows retry.

Backend regression tests: `node --test test/access-code-resend.test.js`.
Student portal regression tests: `node --test test/access-code-resend.test.mjs`.
They cover normalization, delivery content, duplicate requests, cooldown, SMTP
failure/retry, modal interactions, and public proxy validation. Email tests stub
SMTP and do not send real messages.

## Production delivery failures

In the active hosting account, open `Bjot → bjot-backend → Logs`. A Gmail
`EAUTH` error with SMTP response `535 5.7.8` means the configured sender login
was rejected. Update `SMTP_USER` to the full sender address and `SMTP_PASS` to
a valid Gmail app password (or configure another provider), then redeploy the
backend so the new environment variables take effect. Enter credentials in the
hosting secret store; do not put them in source control or chat.

The older `Olisaemeka's projects` account and `bjot-backend-nine.vercel.app`
alias are separate from the current `Bjot` account's
`bjot-backend.vercel.app` deployment. Check logs and configuration in the account
that owns the deployment serving `www.bjotofficial.com`.
