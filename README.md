# Paianjenul

Paianjenul răspunde la întrebări despre firmele din România, din registre publice: cine conduce o firmă, ce firme conduce o persoană, cifra de afaceri și profitul, starea de TVA, dosarele din instanță, contractele publice și potrivirile cu listele de sancțiuni. Serviciul găzduit este la [paianjenul.ro](https://paianjenul.ro). Acest depozit este același produs, ca să îl rulezi pe serverul tău.

Făcut cu [freeapp.ai](https://freeapp.ai).

## Cum arată

Capturile sunt de pe [paianjenul.ro](https://paianjenul.ro), făcute la 22 decembrie 2026, cu date publice din ONRC și ANAF.

**Căutarea.** O singură casetă pentru firme, CUI și persoane.

![Caseta de căutare](docs/screenshots/cautare.png)

**Fișa firmei.** Stare, cod CAEN, număr ONRC, data înregistrării și sediu, apoi cifrele din ultimul bilanț.

![Fișa firmei](docs/screenshots/fisa-firma.png)

![Cifra de afaceri, profitul, angajații și persoanele din conducere](docs/screenshots/cifre.png)

**Rețeaua.** Firma și oamenii care o conduc. De la fiecare persoană ajungi la celelalte firme în care apare.

![Rețeaua unei firme](docs/screenshots/retea.png)

**Explorare avansată.** Filtre după județ, CAEN, cifră de afaceri și angajați, cu export Excel.

![Explorare avansată cu filtre](docs/screenshots/explorare-avansata.png)

**Bilanț pe 6 ani.**

![Bilanț pe 6 ani](docs/screenshots/bilant.png)

**Stare fiscală și sancțiuni.** Starea de TVA din registrele ANAF și verificarea pe listele UE, ONU și OFAC.

![Stare fiscală ANAF și verificare de sancțiuni](docs/screenshots/verificari.png)

Are două părți:

| Folder | Ce este | Ce îi trebuie |
| --- | --- | --- |
| `api/` | Serviciul de date. Construiește baze de date SQLite din datele deschise pe care ONRC și ANAF le publică pe data.gov.ro și le servește prin HTTP. Folosește doar biblioteca standard Python. | Python 3.12 sau mai nou (rulat pe 3.12 și 3.14), `curl`, cam 5 GB de spațiu liber pe disc |
| `web/` | Site-ul și uneltele pentru asistenți (MCP). Next.js 14. Conturile, investigațiile salvate și cererile sunt ținute în MongoDB. | Node 18 sau mai nou, MongoDB 7 |

Depozitul nu conține niciun fișier de date. Prima rulare descarcă cele mai noi fișiere publice și construiește bazele de date, iar o rulare lunară le ține la zi (vezi „Ține datele la zi”).

## 1. Pornește serviciul de date

```bash
cd api
cp .env.example .env        # apoi completează cele două secrete
set -a; . ./.env; set +a

# Prima construire: descarcă cele mai noi fișiere ONRC și construiește onrc.db.
PAIANJENUL_API_UNIT="" python3 refresh.py --no-archive

python3 server.py           # ascultă pe 127.0.0.1:8117
curl -s localhost:8117/health
```

- `PAIANJENUL_API_KEY` este secretul comun pe care site-ul îl trimite în `X-Api-Key`. Fără o cheie setată, orice apel `/api` răspunde 401.
- `PERSON_KEY_SECRET` este cheia identificatorului care deosebește două persoane cu același nume. Alege-o o singură dată și păstreaz-o: dacă o schimbi, se schimbă toți identificatorii de persoane.
- `refresh.py` verifică baza construită înainte să înlocuiască fișierul live. Refuză o construire în care lipsesc funcțiile sau în care datele de naștere nu sunt date, așa că o schimbare de coloane la sursă nu poate ajunge la utilizatori.
- Prima construire a durat cam 6 minute pe un laptop și a produs un `onrc.db` de 1,5 GB (fișierele din decembrie 2026). Doar cu această construire funcționează fișa firmei, ambele căutări, graful persoanelor și istoricul. Funcțiile al căror script de construire nu a rulat răspund `503 ... index not built`.
- O instalare nouă nu știe când a fost radiată o firmă: ONRC nu publică această dată, așa că `blocking.py` numără din prima lună în care a văzut firma radiată. Rulează `python3 blocking.py seed-ckan` o singură dată, înainte de prima construire, ca să încarci listele mai vechi de radieri pe care data.gov.ro încă le ține. Fără acest pas, regulile care ascund persoanele la 10 ani după radiere, și persoanele fizice autorizate după 1 an, încep să acționeze abia din prima ta lună. (Pasul de încărcare nu a fost rulat de probă pentru această versiune.)
- `PAIANJENUL_API_UNIT` este numele unității systemd pe care `refresh.py` o repornește după înlocuire. Las-o goală când pornești serverul altfel și repornește-l tu.

### Mai multe date

Celelalte scripturi de construire sunt opționale. Fiecare adaugă o funcție; începutul fiecărui fișier spune ce citește și cum se rulează. Rulate pentru această versiune: `financials.py` (cam 4 minute, un `financials.db` de 0,8 GB cu anii 2020 până la 2025) și `sanctions.py` (sub un minut). Celelalte nu au fost rulate de probă pe o instalare nouă.

| Script | Ce adaugă | Serviciul găzduit îl rulează |
| --- | --- | --- |
| `financials.py` | situațiile financiare anuale ale tuturor firmelor care le depun | lunar |
| `caen.py` | activitățile autorizate (CAEN) ale fiecărei firme, pentru liste pe județ și activitate | lunar, după `refresh.py` |
| `registers.py` | membrii întreprinderilor familiale și sucursalele din alte state UE | lunar, după `refresh.py` |
| `sanctions.py` | listele consolidate de sancțiuni UE, ONU și OFAC | zilnic |
| `procurement.py` | contractele de achiziții publice (SEAP) | lunar |
| `courts.py` | dosarele în care o firmă este parte (portal.just.ro) | la cerere, când se deschide o fișă |
| `ngos.py` | asociații și fundații | lunar |
| `geo_build.py` | coordonatele localităților, pentru vederea din satelit a localității sediului | o singură dată |
| `anaf_status.py` | înregistrarea în scopuri de TVA și starea de inactivitate | săptămânal |
| `public_index.py` | lista firmelor indexabile pe care o citesc sitemap-urile | rulat de `refresh.py` |

### Ține datele la zi

ONRC publică un set nou de fișiere la începutul fiecărei luni. Aceeași comandă care a făcut prima construire face și actualizarea:

```bash
./run-builder.sh refresh.py      # încarcă .env, apoi rulează scriptul
```

- Descarcă cele mai noi fișiere, construiește un index nou lângă cel live, îl verifică și abia apoi îl pune în locul celui vechi. O descărcare eșuată sau o verificare eșuată lasă datele live așa cum erau.
- O actualizare a durat cam 11 minute pe un laptop (fișierele din decembrie 2026), iar serviciul a răspuns din indexul vechi până la înlocuire.
- Fără `--no-archive`, păstrează mai întâi o copie comprimată a lunii care iese, în `PJ_ARCHIVE_DIR`, din care citesc funcțiile de istoric.
- `crontab.example` conține programul pe care serviciul găzduit îl folosește pentru fiecare script de construire.
- `paianjenul-api.service.example` este unitatea systemd a serviciului găzduit. Cu ea, actualizarea repornește singură serviciul de date.

Teste: `python3 -m unittest` în `api/`. Testele care au nevoie de un `onrc.db` construit sunt sărite până când există unul.

## 2. Pornește site-ul

```bash
cd web
cp .env.example .env.local   # setează MONGO_URL, DB_NAME, ANAF_UPSTREAM_BASE, ANAF_UPSTREAM_KEY
npm ci
npm run build
cp -R public .next/standalone/ && cp -R .next/static .next/standalone/.next/
set -a; . ./.env.local; set +a      # serverul de producție nu citește singur fișierele .env
PORT=3000 node .next/standalone/server.js
```

- `ANAF_UPSTREAM_BASE=http://127.0.0.1:8117/api` îndreaptă site-ul spre serviciul tău de date, iar `ANAF_UPSTREAM_KEY` trebuie să fie egal cu `PAIANJENUL_API_KEY` al serviciului. Fără niciuna setată, site-ul apelează un API extern care cere propria cheie, cu plată.
- Plățile (Stripe) și imaginile din satelit sunt opționale: fără cheile lor, site-ul rulează, iar facturarea răspunde „not configured”.
- Autentificarea se face printr-un link trimis pe email, așa că pentru conturi trebuie `RESEND_API_KEY` și `EMAIL_FROM`. Fără ele site-ul rulează și nu se trimite niciun email.
- `OAUTH_ORIGIN` este adresa în care are încredere conectorul pentru asistenți: adresa publică a site-ului tău.
- Statisticile de vizitare sunt oprite dacă nu setezi `NEXT_PUBLIC_UMAMI_SRC` și `NEXT_PUBLIC_UMAMI_ID`.
- `docker-compose.yml` este un punct de pornire pentru MongoDB plus site. Nu a fost rulat de probă pentru această versiune.
- `.env.example` conține toate setările pe care le citește site-ul.
- Teste: `node --test tests/js/*.test.js` în `web/`.

## Licență

[GNU Affero General Public License v3.0](LICENSE). Dacă rulezi o versiune modificată ca serviciu în rețea, trebuie să oferi utilizatorilor ei codul sursă al versiunii tale.

Datele vin din surse publice, fiecare cu termenii ei: datele deschise ONRC și ANAF de pe data.gov.ro, portalul instanțelor, SEAP, listele de sancțiuni UE, ONU și OFAC, GeoNames.

Materialele terțe incluse își păstrează propria licență:

- Fonturi sub SIL Open Font License: Geist, Geist Mono, Inter, JetBrains Mono și Newsreader (`web/app/fonts/licences/`), Noto Sans (`web/lib/server/fonts/OFL.txt`).
- Lista domeniilor de email de unică folosință: CC0, cu sursa menționată în `web/lib/server/disposable-email.js`.
