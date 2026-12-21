# Chore Board

A family job board: parents post chores, kids claim them and earn cash or points.

> **Early development.** Do not put it on the public internet yet: request
> rate limits and other protections are still to come. See `docs/spec.md` for
> what is being built.

## Try it

```bash
docker compose up -d --build
```

Then open <http://localhost:3000> and create your household. The port is bound
to this computer only.

Without Docker for the app (Node 22 or newer, and a PostgreSQL 15 or newer):

```bash
docker run -d --name chore-db -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=choreboard -e POSTGRES_PASSWORD=choreboard postgres:17-alpine
npm ci
cp .env.example .env
npm run dev
```

## Accounts

The first person to open a new install creates the household and owns it.
Parents add others with invite links from the Family tab, and reset kids'
passwords the same way; the owner can reset other parents'. The email address
is only a sign-in name: nothing is sent to it.

If the owner forgets their password, run this on the server:

```bash
docker compose exec app node scripts/reset-password.js
```

## Test

The tests need a PostgreSQL they can create databases in. They default to
`postgres://choreboard:choreboard@127.0.0.1:5432/choreboard`; set
`TEST_DATABASE_URL` for another.

```bash
npm test
```

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `APP_URL` | `http://localhost:3000` | The address people use to reach the app. Links are built from it, and `https` makes the session cookie secure-only |
| `PORT` | `3000` | Port the server listens on |
| `DATABASE_URL` | none (set by Compose) | PostgreSQL connection; the user needs `CREATEROLE` or superuser |
| `DATA_DIR` | `./data` (`/data` in Docker) | Uploaded media |
| `HOUSEHOLD_CREATION` | `closed` | `closed`: only the first household. `open`: anyone can add one, on a private address only (a public one will need OIDC sign-in, not built yet) |

The household owner sets the currency symbol and time zone in the app, under
their profile. The time zone decides when a day ends for habit streaks.

## License

[AGPL-3.0](LICENSE).
