# Chore Board

A family job board: parents post chores, kids claim them and earn cash or points.

> **Early development. There is no sign-in yet** and the app is not safe to put
> on a network. See `docs/spec.md` for what is being built.

## Try it

```bash
docker compose up -d --build
```

Then open <http://localhost:3000>. The port is bound to this computer only.

Without Docker (Node 22 or newer):

```bash
npm ci
cp .env.example .env
npm run dev
```

## Test

```bash
npm test
```

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `APP_URL` | `http://localhost:3000` | The address people use to reach the app |
| `PORT` | `3000` | Port the server listens on |
| `DATA_DIR` | `./data` (`/data` in Docker) | Database and uploaded media |
| `TEMP_IDENTITY_EMAIL` | none | Temporary: who every request is, until sign-in exists |
| `CURRENCY_SYMBOL` | `$` | Shown with cash rewards |
| `APP_TIMEZONE` | `America/New_York` | Decides when a day ends for habit streaks |

The database is currently SQLite in `DATA_DIR`. The Compose file already starts
Postgres, which the app will move to next.

## License

[AGPL-3.0](LICENSE).
