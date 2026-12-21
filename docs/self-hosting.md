# Self-hosting Chore Board

Everything here uses Docker. The app and its database run as containers; photos
and videos live on a volume (or in an S3-compatible bucket).

## 1. Quick start (on your own network)

```bash
git clone https://github.com/Utopia4163/chore-board.git
cd chore-board
docker compose up -d --build
```

Open <http://localhost:3000> and create your household; you become its owner.
The port is bound to this computer only. Plain HTTP is fine for trying it out,
but it sends passwords unencrypted: for anything beyond your own machine use
section 2.

Devices on your home network can reach an internal address (for example
`http://192.168.1.20:3000`) if you set `APP_URL` to it and publish the port
(`ports: "3000:3000"` in `compose.yaml`). Installing the app on a phone and
single sign-on both need HTTPS or `localhost`.

## 2. A real address with HTTPS

Use the files in `deploy/`: the released image, PostgreSQL and Caddy, which gets
and renews a certificate by itself.

1. Point a name (say `chores.example.org`) at your server and make ports 80 and
   443 reachable.
2. In `deploy/`: `cp .env.example .env`, then set `DOMAIN` (no `https://`) and a
   long random `POSTGRES_PASSWORD`.
3. `docker compose up -d`, then open `https://<your domain>`.

Behind your own proxy instead? Run the `app` and `db` services only, set
`APP_URL` to the public https address and `TRUST_PROXY=1` (the number of proxies in
front), and let the proxy allow request bodies up to about 1 GB (import files).
Without `TRUST_PROXY`, rate limits see every visitor as your proxy.

## 3. Letting people in

By default the first person to open a new install creates the household and
nobody else can. Parents then invite others from the Family tab. To host several
families, set `HOUSEHOLD_CREATION=invite` and list your own address in
`OPERATOR_EMAILS`: the operator page (`/operator`) makes single-use household
links. See the README's *Operator* section, and `MAX_HOUSEHOLDS` and
`MEDIA_QUOTA_MB` to bound disk use. On a public address the operator page needs
a single sign-on account (section 4), because a password account's e-mail address
is not verified.

To show a privacy and terms page that parents must accept, copy
`privacy.template.md`, fill it in, mount it into the container and set
`PRIVACY_FILE` to its path. If you host other people's families you are
responsible for what it says.

## 4. Google sign-in (optional)

1. In [Google Cloud Console](https://console.cloud.google.com/) create a project,
   then **APIs & Services, OAuth consent screen**: user type External, app name,
   support e-mail. Scopes `openid`, `email`, `profile` only.
2. Set the publishing status to **In production**. While it says *Testing*, only
   listed test users can sign in.
3. **Credentials, Create credentials, OAuth client ID**: type *Web application*,
   authorised redirect URI `https://<your domain>/api/auth/oidc/callback`.
4. In `.env` set `OIDC_ISSUER=https://accounts.google.com`, `OIDC_CLIENT_ID`,
   `OIDC_CLIENT_SECRET`, and optionally `OIDC_NAME=Google`; then
   `docker compose up -d`.

Anyone with a Google account can then sign in; they still need an invite or a
household link to join or create a household. Other providers (Authelia,
Keycloak, Authentik) work the same way with their issuer address. Set
`LOCAL_SIGN_IN=false` only after everyone who needs it has connected the
provider (Profile, Sign-in methods).

## 5. Photos and videos in a bucket (optional)

For a hosted setup, keep media in S3, Cloudflare R2 or MinIO instead of a volume:
`MEDIA_DRIVER=s3`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and for
a non-AWS store `S3_ENDPOINT`. Add them to the `app` service's environment.
The bucket stays private; the app streams files itself.

## 6. Backup and restore

What matters is the database and the media. Run these in the folder with your
compose file (`deploy/` for the production setup; the service names are `db`
and `app` in both).

**Back up**

```bash
docker compose exec -T db pg_dump -U choreboard -Fc choreboard > chore-board-$(date +%F).dump
docker compose exec -T app tar -C /data -cf - . > chore-board-media-$(date +%F).tar
```

(With `MEDIA_DRIVER=s3` there is no media tarball: copy the bucket with your
storage provider's tools.) Keep both files somewhere other than this server.

**Restore** into a fresh install of the same or a newer version:

```bash
docker compose up -d db app          # the app's first start creates the database role the dump refers to
# wait until it answers http://localhost:3000/api/health
docker compose exec -T db pg_restore -U choreboard -d choreboard --clean --if-exists --no-owner < chore-board-2026-01-01.dump
docker compose exec -T app tar -C /data -xf - < chore-board-media-2026-01-01.tar
docker compose restart app
```

Test a restore once before you need it. A household owner can also download their
own **export** (Household settings) and import it into a new household: that is
per household, and leaves out sign-in details.

## 7. Upgrading

Releases are tagged `vX.Y.Z` and published as `ghcr.io/utopia4163/chore-board`.
Database changes apply by themselves when the new version starts.

```bash
# back up first (section 6), then:
docker compose pull
docker compose up -d
```

To stay on a known version, set `CHORE_BOARD_VERSION=1.2.0` in `.env` and change
it when you are ready. If you build from source instead: `git pull`, then
`docker compose up -d --build`. Going back to an older version is not supported once
a newer one has changed the database: restore a backup instead.

## 8. If something is wrong

- `docker compose logs app` shows errors. `GET /api/health` answers `ok` when the
  process is up (it does not check the database).
- Everyone is rate limited as one person, or limits seem to hit the wrong people:
  check `TRUST_PROXY`.
- Single sign-on says it cannot sign you in: the redirect address in Google must
  match `APP_URL` exactly, and `APP_URL` must be the address people type.
- An owner locked out of a password account: `docker compose exec app node scripts/reset-password.js`.

## Security contact

Report vulnerabilities privately as described in [SECURITY.md](../SECURITY.md).
