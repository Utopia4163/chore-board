# Chore Board on Neon (trial)

Runs the whole app on one Neon project: a Function serves the web pages and the
API, Postgres holds the data and a storage bucket holds photos and videos.
The application code is unchanged; `wrapper.mjs` runs Express inside the Function.

## Deploy

Needs the Neon CLI, signed in, and a project in a region with Functions and
Object Storage.

```sh
npm ci                        # at the repository root
cd deploy/neon && npm install
neon link                     # pick the project
npm run build
APP_URL=https://example.invalid neon deploy      # first time: prints the Function URL
APP_URL=https://<function-url> neon deploy --update-existing
```

`HOUSEHOLD_CREATION` is `closed`, so whoever signs up first owns the install:
do that straight away.

## Smoke test

On an empty trial install only, as it creates an account and test data:

```sh
APP_URL=https://<function-url> SMOKE_PASSWORD=<10+ characters> npm run smoke
```

The 15 MB upload is expected to fail (see below).

## Known limits

- Requests stop at about 10 MB, but the app allows 60 MB videos. Large uploads
  would need to go straight from the browser to the bucket.
- The first database request after the database has slept took about 3 s.
- Not tried: a browser click-through, single sign-on, invitation e-mail, a custom
  domain and the privacy page.
