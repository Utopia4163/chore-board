# Chore Board

A family job board: parents post chores, kids claim them and earn cash or points.

Self-hosted, open source ([AGPL-3.0](LICENSE)). Each household has its own jobs,
rewards and members; kids can have their own profiles and devices without an
account of their own.

**Run it yourself:** see [docs/self-hosting.md](docs/self-hosting.md) (quick start,
HTTPS, Google sign-in, backup and restore, upgrading). Release images are published
to `ghcr.io/utopia4163/chore-board`. Report security problems as described in
[SECURITY.md](SECURITY.md). `docs/spec.md` describes the design.

## Try it

From a clone of this repository:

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

## Kids and devices

Parents can add a kid who has no account (Family tab, **Add a kid**), then
choose **Access** on their row:

- **Pair a device**: a QR code or link, single use and valid for 15 minutes.
  Opening it on the kid's own phone or tablet signs that device in as them, with
  no password, until a parent removes it from the Family tab.
- **Link their own account**: a single-use link (7 days) that attaches a new
  email or single-sign-on account to the same profile, keeping its history.
- **PIN**: optional. It only stops others picking that profile on a shared device.

On a shared device, a signed-in parent opens **Profile, Kid mode** and picks a
kid in one tap. The server then treats every request as the kid's, so a kid has
a kid's permissions and cannot sign out or reach account settings. Only the
parent's PIN (set the first time) ends kid mode; wrong guesses cost a growing
delay on that device.

## Operator

Whoever runs the server lists their e-mail in `OPERATOR_EMAILS` and signs in. The
**operator page** (`/operator`, also linked from the profile dialog) needs no
household. It can:

- **Invite families** (with `HOUSEHOLD_CREATION=invite`): enter an e-mail address and
  send the link yourself, or let the server email it (`MAIL_API_URL`). Single sign-on then makes no account for anyone without
  an invitation or a parent's invite. Each link lets that person create one household, works once and expires after 7 days. Links can be
  cancelled; only a hash of each is stored. The first household on a new server
  needs no link. `MAX_HOUSEHOLDS` still applies.
- **List households**: name, owner e-mail, members, storage used, when created,
  last activity. Never their contents.
- **Suspend** a household (everyone in it is signed out and locked out, its share
  links stop; the owner can still download an export) and lift it again.
- **Delete** a household and everything in it, by typing its name.

On a public address, a password sign-up e-mail is not proof of who someone is, so
only an account that signed in through single sign-on counts as operator there.
On a private address a password account is enough.

## Rate limits

Requests are counted per client address, in memory: a general limit on the API, and
tighter ones on sign-in, invite and household links, device pairing and PINs, making
share links, uploading an import, and opening public share pages. Over the limit the
answer is `429` with a `Retry-After`. Sign-in also slows down per account.

Behind a reverse proxy, **set `TRUST_PROXY`** (to `1` for one proxy such as Render or
Caddy). Without it every visitor looks like the proxy, and they would share one count.
With it set too high, a visitor can fake their address. Counts reset when the server
restarts, and with several server processes each counts separately.

## Privacy and terms

Copy `privacy.template.md`, fill in the bracketed parts and set `PRIVACY_FILE` to it.
The page is then served at `/privacy`, and a parent must accept it before creating or
joining a household, and again whenever the file's text changes. Kids are never asked.
Without `PRIVACY_FILE` there is no page and no acceptance step. The template covers what is
stored and where, who can see it, no long-term backups, children, deleting, and that
rewards are records only. It is a starting point, not legal advice: whoever runs the
server is responsible for what it says.

## Starter jobs and sample data

A new household's empty board offers a parent **Add starter jobs** (a handful of
everyday jobs). They are never added on their own, so an empty household can still
import an export.

For development, `node scripts/seed.js` fills an **empty** database with a sample
household (two parents, two kids, jobs in each state, a streak). It refuses to run
in production or on a database that already has households.

## Export and import

The owner can **download an export** (Household settings): one ZIP with
`export.json` and the photos and videos. It holds no passwords, sessions, PINs,
sign-in identities, e-mail addresses or share links. The app reminds owners
about once a month (Later hides it for a week). There is no automatic sync: keep
the file wherever you keep backups.

An export can be **imported into a new household with nothing in it** (Household
settings, owner only): you choose which parent profile is you, and that
person's history becomes yours. Everyone else comes in as a profile with no
sign-in. Invite each person from the Family tab and pair each kid's device. The
file is treated as untrusted: names, sizes, file types and every reference are
checked, and nothing is stored if any part is refused. It must fit the upload
size (the household's photo space plus 21 MB) and `MEDIA_QUOTA_MB`.

For a whole-server backup instead, copy the database (`pg_dump`) and the media
folder or bucket.

## Leaving and deleting

- **Remove a member** (Family tab): parents remove kids, the owner removes
  parents. They lose access and their devices stop working. Jobs and earnings
  already recorded stay in the household's history under their name; jobs they
  were working on go back on the board, and their streaks and reward requests
  end. Money still owed to them is no longer shown, so pay out first.
- **Delete my account** (Profile): erases the person's sign-in details and
  removes them from the household. The records stay, with their name replaced
  by "Former member".
- **Owner:** only the owner promotes and demotes. The owner cannot leave or
  delete their account until they transfer ownership to another parent with an
  account, or delete the household (both under Household settings).
- **Delete household:** removes every record, photo and share link. There is
  no backup. People's own accounts remain, without a household.

Password accounts must re-enter their password for account deletion,
ownership transfer and household deletion.

## Single sign-on (optional)

An instance can offer one OpenID Connect provider (Google, Authelia, Keycloak,
Authentik and so on) next to, or instead of, email and password.

1. At the provider, register a web application with the redirect address
   `<APP_URL>/api/auth/oidc/callback` and the scopes `openid email profile`.
2. Set `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`
   (and `OIDC_NAME` for the button label).

With Google the issuer is `https://accounts.google.com`. Create the OAuth
client in Google Cloud Console and set the consent screen to **In
production**: while it says "Testing" only listed test users can sign in. An
app asking only for `openid email profile` needs no Google review, and
Google's 100-user limit applies only to apps asking for sensitive scopes.

How accounts work: a person is identified by the provider's account id, never
by email. A new person signs in, then creates a household (if the instance
allows it) or joins with an invite link. Someone who already has a password
account connects the provider from **Profile, Sign-in methods** while signed
in; the same page lets a single sign-on account add a password. Signing in with
a provider whose email matches an existing account does **not** join them; it
is refused until they connect it themselves. Connect before turning
`LOCAL_SIGN_IN` off. Accounts that sign in but never join a household are
removed after a week.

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
| `MEDIA_DRIVER` | `local` | `local`: files under `DATA_DIR/media/<household>/`. `s3`: an S3-compatible bucket (AWS, Cloudflare R2, MinIO), keyed `<household>/<file>` |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | none | Required when `MEDIA_DRIVER=s3` |
| `S3_ENDPOINT` | AWS | Address of a non-AWS store, e.g. `https://<account>.r2.cloudflarestorage.com` |
| `S3_REGION` | `auto` | Region name; `auto` suits R2, use the real one for AWS |
| `S3_PATH_STYLE` | `true` | `false` for stores that need bucket-name addresses |
| `MEDIA_QUOTA_MB` | `500` | Photos and videos one household may keep; `0` = no limit. Per-file limits stay: 4 per job and role, photos 10 MB, videos 60 MB |
| `MAX_HOUSEHOLDS` | `0` | Households this server may hold; `0` = no limit. Existing households are never affected |
| `HOUSEHOLD_CREATION` | `closed` | `closed`: only the first household. `open`: anyone can add one (on a public address only single-sign-on accounts can; password accounts need a private one). `invite`: a new household needs a single-use link from the operator (works for either sign-in method) |
| `OPERATOR_EMAILS` | none | Comma-separated e-mail addresses that may use the operator page at `/operator` |
| `TRUST_PROXY` | off | How many reverse proxies sit in front (`1` for one), or `true`, or a list of proxy addresses. Decides which address counts as the client's for rate limits; see below |
| `RATE_LIMITS` | on | `off` turns the per-address limits off |
| `PRIVACY_FILE` | none | Path to a Markdown privacy and terms page; see below |
| `LOCAL_SIGN_IN` | `true` | `false`: only single sign-on (needs the `OIDC_*` settings) |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | none | One OpenID Connect provider; all three or none |
| `OIDC_BUTTON` | none | `invite`: show the provider button only on invite and household links, on devices that used it before, and at `/#sso`. Hides it; does not restrict who can sign in |
| `MAIL_API_URL`, `MAIL_FROM` | none | Set both to email household invitations. The URL receives `POST` JSON `{from, to, subject, text, reply_to}` and any 2xx means accepted |
| `MAIL_API_TOKEN`, `MAIL_REPLY_TO` | none | Bearer token for that URL; address replies go to |
| `OIDC_NAME` | Google or "single sign-on" | Label on the sign-in button |

The household owner sets the currency symbol and time zone in the app, under
their profile.

**Share links** are off for every household until its owner turns them on in
Household settings. When on, anyone in the household can share an open job as a
public link that shows its title, description, reward and first photo (a preview
card in chats). Links are unguessable, proof photos are never shown, and turning
the setting off stops every link at once; turning it on again revives them. The time zone decides when a day ends for habit streaks.

## License

[AGPL-3.0](LICENSE).
