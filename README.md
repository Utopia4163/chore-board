# Chore Board

A family job board: parents post chores, kids claim them and earn cash or points.

> **Early development. There is no sign-in yet** and the app is not safe to put
> on a network. See `docs/spec.md` for what is being built.

## Try it

```bash
docker compose up -d --build
```

Then open <http://localhost:3000>. The port is bound to this computer only.

Without Docker for the app (Node 22 or newer, and a PostgreSQL 15 or newer):

```bash
docker run -d --name chore-db -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=choreboard -e POSTGRES_PASSWORD=choreboard postgres:17-alpine
npm ci
cp .env.example .env
npm run dev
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
| `APP_URL` | `http://localhost:3000` | The address people use to reach the app |
| `PORT` | `3000` | Port the server listens on |
| `DATABASE_URL` | none (set by Compose) | PostgreSQL connection; the user needs `CREATEROLE` or superuser |
| `DATA_DIR` | `./data` (`/data` in Docker) | Uploaded media |
| `TEMP_IDENTITY_EMAIL` | none | Temporary: who every request is, until sign-in exists |

The household owner sets the currency symbol and time zone in the app, under
their profile. The time zone decides when a day ends for habit streaks.

## License

[AGPL-3.0](LICENSE).
