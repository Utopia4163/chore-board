# Chore Board: what is being built

A family job board for many households on one server, easy to self-host.

## Features

Jobs (claim, finish, approve, send back, repost, checklists, time limits,
supervision flag, direct assignment, self-report, asking for a bigger reward,
notes), a cash and points ledger with redemptions and payouts, habit streaks
with forgiveness, photo and video attachments with proof of work, public share
links, and installable PWA.

## Households

- Each household is isolated. People (accounts) are separate from memberships.
  One household per account in the first version.
- A member may have no account: a kid added by a parent, or an imported profile.
- Roles: owner (a parent who can export, delete, promote and demote), parent, kid.
- Every household table carries a household id. One data-access layer scopes
  every query, with Postgres row-level security as a second safeguard.

## Data and media

- PostgreSQL only, numbered SQL migrations run at startup.
- Balances are derived from the ledger. Habit misses and job expiry are computed
  when read.
- Media on local disk or S3-compatible storage.
- Configurable limits (`0` = unlimited): media per household (default 500 MB) and
  number of households. Up to 4 attachments per job and role, video up to 60 MB.

## Sign-in

- A server enables OpenID Connect, local email and password, or both. One OIDC
  provider per server; accounts keyed by issuer and subject.
- Sign-in methods are connected only while signed in, never by matching email.
- Creating a household: `closed` (default, only the first), `invite`
  (single-use links from the operator, 7 days) or `open` (OIDC only on a public
  server).
- Member invite links carry a role. Profile invite links attach an account to an
  existing profile and its history.
- Parents pair a kid's device with a single-use QR code or link (15 minutes) and
  can remove it. There is no remote kid login page.
- On a shared device, switching to a kid is one tap; switching back needs the
  parent's PIN. Kid PINs are optional. The server enforces kid permissions.
- Sessions are stored in the database and revocable: 30 days of inactivity, or
  until removed for paired devices.
- Passwords are at least 10 characters. Failures bring a growing delay. Resets
  use single-use links: parents for kids, owner for parents, a server command for
  the owner.
- Removing a member ends access and keeps history. Deleting an account erases
  sign-in details. The owner hands over ownership or deletes the household before
  leaving.

## Settings and sharing

- Currency symbol and time zone per household.
- Share links are off by default. Proof photos are never public. Turning sharing
  off, or suspending a household, stops existing links.

## Export and import

- The owner downloads one archive (versioned JSON plus media) with no passwords,
  sessions, PINs, identities or share tokens.
- Import goes only into a new, empty household and treats the file as untrusted.
  Imported members have no sign-in until they receive a profile invite link.
- Owners get an occasional reminder to export.

## Operating a server

- An operator page, only for listed email addresses: household invites, usage,
  suspend or delete. It never shows household contents.
- Rate limits on sign-in, invite, pairing, share-link and import requests.
- An optional privacy and terms page that parents must accept.
- Starter jobs for new households and a sample-data script for development.
- English only. No notifications in the first version.

## Deployment

Docker Compose with the app and Postgres, a local media volume and optional
Caddy for HTTPS. `APP_URL` may be an internal address, but Google sign-in and PWA
install need HTTPS or `localhost`. The app is served from the root of its domain.
The health check does not query the database. Version tags publish a Docker image.
