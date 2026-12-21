# Paianjenul

Paianjenul answers questions about Romanian companies from public registers: who runs a firm, which firms a person runs, turnover and profit, VAT state, court cases, public contracts and sanctions matches. The hosted service is at [paianjenul.ro](https://paianjenul.ro). This repository is the same product, for running on your own server.

It has two parts:

| Folder | What it is | Needs |
| --- | --- | --- |
| `api/` | The data service. It builds SQLite databases from the open data that ONRC and ANAF publish on data.gov.ro and serves them over HTTP. Python standard library only. | Python 3.12 or newer (run on 3.12 and 3.14), `curl`, about 5 GB of free disk |
| `web/` | The website and the assistant tools (MCP). Next.js 14. Accounts, saved investigations and requests are kept in MongoDB. | Node 18 or newer, MongoDB 7 |

No data file is included. The first run downloads the newest public files and builds the databases, and a monthly run keeps them current (see "Keep the data current").

## 1. Run the data service

```bash
cd api
cp .env.example .env        # then fill in the two secrets
set -a; . ./.env; set +a

# First build: downloads the newest ONRC files and builds onrc.db.
PAIANJENUL_API_UNIT="" python3 refresh.py --no-archive

python3 server.py           # listens on 127.0.0.1:8117
curl -s localhost:8117/health
```

- `PAIANJENUL_API_KEY` is the shared secret the website sends in `X-Api-Key`. With no key set, every `/api` call answers 401.
- `PERSON_KEY_SECRET` keys the identifier that tells two people with the same name apart. Choose it once and keep it: changing it changes every person identifier.
- `refresh.py` checks the build before it replaces the live file. It refuses a build where roles are missing or birth dates are not dates, so a changed column layout at the source cannot reach users.
- The first build took about 6 minutes on a laptop and produced a 1.5 GB `onrc.db` (December 2026 files). With only this build the company card, both searches, the person graph and the history work. Features whose builder has not run answer `503 ... index not built`.
- A new install does not know when a firm was struck off: ONRC publishes no such date, so `blocking.py` counts from the first month it saw the firm struck off. Run `python3 blocking.py seed-ckan` once before the first build to load the older strike-off lists that data.gov.ro still holds; without it, the rules that hide people 10 years after a strike-off, and sole traders after 1 year, only start to act from your first month on. (The seeding step was not test-run for this release.)
- `PAIANJENUL_API_UNIT` names the systemd unit that `refresh.py` restarts after a swap. Leave it empty when you run the server another way, and restart it yourself.

### More data

The other builders are optional. Each adds one feature; the top of each file says what it reads and how to run it. Run for this release: `financials.py` (about 4 minutes, a 0.8 GB `financials.db` with the years 2020 to 2025) and `sanctions.py` (under a minute). The others were not test-run on a fresh install.

| Script | Adds | The hosted service runs it |
| --- | --- | --- |
| `financials.py` | yearly financial statements for every filer | monthly |
| `caen.py` | authorised activities (CAEN) per company, for listings by county and activity | monthly, after `refresh.py` |
| `registers.py` | members of family enterprises and branches in other EU states | monthly, after `refresh.py` |
| `sanctions.py` | EU, UN and OFAC consolidated sanctions lists | daily |
| `procurement.py` | public procurement contracts (SEAP) | monthly |
| `courts.py` | court cases a company is party to (portal.just.ro) | on demand, when a card is opened |
| `ngos.py` | associations and foundations | monthly |
| `geo_build.py` | town coordinates, for the satellite view of the office locality | once |
| `anaf_status.py` | VAT registration and inactive state | weekly |
| `public_index.py` | the list of indexable firms the sitemaps read | run by `refresh.py` |

### Keep the data current

ONRC publishes a new set of files early every month. The same command that made the first build makes the update:

```bash
./run-builder.sh refresh.py      # loads .env, then runs the script
```

- It downloads the newest files, builds a new index next to the live one, checks it, and only then swaps it in. A failed download or a failed check leaves the live data as it was.
- An update run took about 11 minutes on a laptop (December 2026 files), and the service kept answering from the old index until the swap.
- Without `--no-archive` it first keeps a compressed copy of the outgoing month in `PJ_ARCHIVE_DIR`, which the history features read.
- `crontab.example` holds the schedule the hosted service uses for every builder.
- `paianjenul-api.service.example` is the systemd unit of the hosted service. With it, the update restarts the data service by itself.

Tests: `python3 -m unittest` inside `api/`. The tests that need a built `onrc.db` are skipped until one exists.

## 2. Run the website

```bash
cd web
cp .env.example .env.local   # set MONGO_URL, DB_NAME, ANAF_UPSTREAM_BASE, ANAF_UPSTREAM_KEY
npm ci
npm run build
cp -R public .next/standalone/ && cp -R .next/static .next/standalone/.next/
set -a; . ./.env.local; set +a      # the production server does not read .env files itself
PORT=3000 node .next/standalone/server.js
```

- `ANAF_UPSTREAM_BASE=http://127.0.0.1:8117/api` points the site at your data service, and `ANAF_UPSTREAM_KEY` must equal the service's `PAIANJENUL_API_KEY`. With neither set the site calls a third-party API that needs its own paid key.
- Payments (Stripe) and satellite imagery are optional: with their keys unset the site runs and billing answers "not configured".
- Sign-in works by an emailed link, so accounts need `RESEND_API_KEY` and `EMAIL_FROM`. Without them the site runs, and no email is sent.
- `OAUTH_ORIGIN` is the address the assistant connector trusts: the public address of your site.
- Visit statistics are off unless you set `NEXT_PUBLIC_UMAMI_SRC` and `NEXT_PUBLIC_UMAMI_ID`.
- `docker-compose.yml` is a starting point for MongoDB plus the site. It has not been test-run for this release.
- `.env.example` lists every setting the site reads.
- Tests: `node --test tests/js/*.test.js` inside `web/`.

## Licence

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a network service, you must offer its users the source of your version.

The data comes from public sources under their own terms: ONRC and ANAF open data on data.gov.ro, the courts portal, SEAP, the EU, UN and OFAC sanctions lists, GeoNames.

Bundled third-party material keeps its own licence:

- Fonts under the SIL Open Font License: Geist, Geist Mono, Inter, JetBrains Mono and Newsreader (`web/app/fonts/licences/`), Noto Sans (`web/lib/server/fonts/OFL.txt`).
- The list of disposable email domains: CC0, credited in `web/lib/server/disposable-email.js`.
