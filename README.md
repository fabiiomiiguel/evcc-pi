# evcc-psa-token

Renews the Stellantis (MyPeugeot) OAuth tokens evcc uses to read the e-208's
state — no website to visit, no hand-editing of `evcc.yaml`. Everything runs
on the Raspberry Pi.

## The ritual this replaces

1. open <https://stelloauth.tollet.me>, pick brand/country, log in → OAuth code
2. `sudo evcc --database /var/lib/evcc/evcc.db token e208` and paste the code
3. copy `accessToken`/`refreshToken` into `/etc/evcc.yaml`
4. `sudo systemctl restart evcc`

Now: `sudo evcc-psa-token renew`.

## Why the token kept dying

Stellantis has **two `client_id`s per brand** and evcc only knows one of them
(`vehicle/psa/oauth2.go`, hardcoded):

| client_id    | countries                                                        |
| ------------ | ---------------------------------------------------------------- |
| `1eebc2d5-…` | AT BE CH CZ DE DK **ES FR** GB GR HU IE IT LU NL NO … ← evcc's    |
| `4166e1cd-…` | BR CL LT LV PL **PT** RO RU SE SI SK TR UA ZA …                  |

Ask for the OAuth code with **country = PT** and the `refresh_token` is issued
to `4166e1cd`. evcc renews with `1eebc2d5` → `invalid_grant` → the token dies as
soon as the access token expires, and the whole ritual starts over.

The script picks a compatible country automatically (**ES** by default) — same
account, same IDP, only the login page language changes — and evcc can then
renew on its own. `--country PT` forces it, with a warning that the token will
not be renewable.

## Who does the login

The Stellantis login goes through Gigya (SAP Customer Data Cloud) and Gigya's
`accounts.login` **requires a CAPTCHA** — verified: a direct POST returns
`Invalid CaptchaType / Invalid CaptchaToken`. There is no pure-HTTP way in; a
real browser is required.

By default we use <https://stelloauth.tollet.me>, which does that for us in a
headless Chrome — so **the MyPeugeot password goes through it**, exactly as it
did in the manual flow. It is a third-party service; the code is open source
([tamcore/stelloauth](https://github.com/tamcore/stelloauth)).

To avoid depending on it, `install-stelloauth.py` installs the same helper on
the Pi itself (Go + headless Chromium, listening on `127.0.0.1:8099` only) —
see [Optional: local helper](#optional-local-helper).

**Since September 2026 the local helper is required**: the public instance
stopped publishing which `client_id` it uses per country, and the codes it
issues can no longer be exchanged with evcc's client (`invalid_grant`).

## Install

```bash
cp .env.example .env && chmod 600 .env   # fill in: PI, EV_USER, EV_VIN, EMMA_HOST…
./deploy.py                              # install the scripts on the Pi
```

Then, on the Pi:

```bash
sudo evcc-psa-token init     # account, country, vehicle, password
sudo evcc-psa-token renew
```

### Configuration

No versioned file holds personal data. Everything installation-specific — Pi
hostname, account email, VIN, device IPs, tokens — lives in **`.env`**, which is
in `.gitignore`. [`.env.example`](.env.example) documents every variable.

It is read by `setup-pi.py`, `deploy.py` and `evcc-fix.py`; values can also come
from the environment (`EV_VIN=VF3… sudo -E python3 setup-pi.py evcc`). Without a
`.env` the scripts fall back to neutral values and the generated `evcc.yaml`
carries `FILL-IN-…` placeholders where input is needed.

The MyPeugeot password is the exception: it never touches the repository — it
lives on the Pi in `/etc/evcc-psa-token.conf` (0600, root), written by
`evcc-psa-token init`.

## setup-pi.py

Post-install configuration of the evcc image, in idempotent sections: `system`,
`pihole`, `caddy`, `dns`, `tailscale`, `wifi`, `evcc`, `hostname`, `summary`.
Generates `/etc/evcc.yaml` from `.env`.

```bash
sudo python3 setup-pi.py            # everything, in order
sudo python3 setup-pi.py caddy dns  # only some sections
sudo python3 setup-pi.py --dry-run  # show what it would do, do nothing
python3 setup-pi.py --list
```

## Where things live

| where                           | what                                             |
| ------------------------------- | ------------------------------------------------ |
| `/usr/local/bin/evcc-psa-token` | the tool (Python 3, stdlib only), runs as root   |
| `/etc/evcc-psa-token.conf`      | account + MyPeugeot password (0600, root only)   |
| `/etc/evcc.yaml`                | where the tokens get written                     |
| `/var/backups/evcc.yaml.bak`    | backup of the last run (overwritten each time)   |
| `evcc-psa-token.timer`          | daily check, if `install-timer` was run           |
| `/usr/local/bin/evcc-watch`     | watches the EMMA and the OCPP session (1 min timer) |

That is all — nothing else is installed on the Pi.

## Commands

```bash
sudo evcc-psa-token init            # set up account and password
sudo evcc-psa-token status          # is the token alive? (changes nothing)
sudo evcc-psa-token renew           # always renew
sudo evcc-psa-token check           # renew only if actually broken
sudo evcc-psa-token install-timer   # daily automatic check + on boot
```

Options: `--country XX`, `--dry-run` (prints the tokens, writes nothing),
`--no-restart`, `-v`.

### From the Mac

```bash
./evcc-fix.py            # token status
./evcc-fix.py renew      # renew
./evcc-fix.py --watch    # latest evcc-watch messages
./deploy.py              # push changes to the Pi
./deploy.py --setup dns  # run setup-pi.py sections on the Pi
```

## What `renew` does

1. headless login through stelloauth (`POST /oauth`) → OAuth code
2. exchanges the code at `idpcvs.peugeot.com/am/oauth2/access_token`, **with the
   same `client_id` evcc uses to renew**
3. writes `accessToken`/`refreshToken` into the vehicle's block in `evcc.yaml`
   (backup first; only those two lines change, comments untouched)
4. stops evcc, deletes the `psa.peugeot.<email>` key from the database
   (`/var/lib/evcc/evcc.db`) — otherwise the token stored there overrides the
   one in the yaml — and starts evcc again
5. confirms against the Stellantis API and lists the account's vehicles

## How `status`/`check` decide

They probe the access token with a `GET /user/vehicles` against the Stellantis
API, without consuming or rotating the refresh token. But **a 401 does not mean
something is broken**: the access token lasts ~1 h and evcc renews it on demand.

The reliable signal is in evcc's `identity.go` — when the refresh fails with
`invalid_grant`, it **deletes** the `psa.<brand>.<email>` key from the database:

| key in the database | probe | verdict |
| ------------------- | ----- | ------- |
| present             | 200   | fine |
| present             | 401   | fine — access token expired, evcc renews it itself |
| missing             | 200   | fine — fresh install, no refresh yet |
| missing             | 401   | **broken** — evcc gave up, the login has to be repeated |

Treating 401 as a failure made the timer run a full renewal every single day for
no reason — and every renewal sends the account password to the login service.

## NucBox: dev server

`nucbox/` records a second machine, unrelated to the Pi: an Ubuntu x86_64 box that runs
[Orca](https://onorca.dev)'s headless runtime and the [Everon](#everon-on-the-box) viewer behind
its own Caddy, plus its own clones of `~/projects` and the dogchef `dev` stack in an LXD container. That Caddy is not the Pi's (`setup-pi.py`: internal
CA, evcc/Pi-hole/Cockpit): it gets public certificates for a wildcard through Cloudflare's DNS
challenge and puts a login page in front of Everon. Values come from the same `.env` (`NUCBOX`,
`CADDY_DOMAIN`, `PREVIEW_DOMAIN`, `ORCA_HOST`, `ORCA_PORT`, `EVERON_HOST`, `EVERON_USER`, `LAN_CIDR`; see
`.env.example`).

```bash
./nucbox/push.sh                  # Mac: copy nucbox/ to ~/nucbox on the box, with only those variables
# then on the box, in ~/nucbox:
./caddy-install.sh                # Caddy modules, environment file, service drop-in, baseline Caddyfile
./install-orca.sh                 # Orca server tarball (orca-update.sh --install); renders orca.service + update timer, linger, starts them
./caddy-orca.sh                   # adds the @orca site to the live Caddyfile (--print: render only)
./caddy-stremio.sh                # adds the @stremio site (https://stremio.CADDY_DOMAIN, for the iPad) (--print: render only)
./caddy-aiostreams.sh             # adds the @aiostreams site (https://aiostreams.CADDY_DOMAIN, the Stremio addon) (--print: render only)
./caddy-workstation.sh            # adds the @workstation site (https://workstation.CADDY_DOMAIN, the ffv0 work dashboard) (--print: render only)
./caddy-everon-login.sh           # adds the login-protected @everon site (--print: render only)
./caddy-previews.sh               # https://<port>.PREVIEW_DOMAIN -> 127.0.0.1:<port>, tailnet + LAN, shared login
./caddy-previews.sh --rotate-key  # new previews key: ends every preview session (Everon's stay)
./orca-tailnet-block.sh           # drops ORCA_PORT arriving on tailscale0
./dev-lan-access.sh               # LXD dev: firewall, key-only sshd, dev-proxy on its LAN address (no sudo)
./pihole-test-dns.sh              # Pi-hole answers *.test with LXD dev's address
./pihole-dev-dns.sh               # Pi-hole answers *.PREVIEW_DOMAIN with the box's LAN address
```

### Caddy

- Built from the distribution's `caddy` package (2.6.2 on Ubuntu 26.04) with
  `caddy add-package github.com/caddy-dns/cloudflare github.com/greenpau/caddy-security`. Measured:
  Caddy v2.11.7, `dns.providers.cloudflare` v0.2.4, `security` (caddy-security) v1.4.1. On the box
  `dpkg-divert --list` shows `/usr/bin/caddy` diverted to `caddy.default` (the stock binary) and
  `update-alternatives` points `/usr/bin/caddy` at `caddy.custom` (priority 50 over 10), so an apt
  upgrade replaces only the stock one. `add-package` rewrites the file `/usr/bin/caddy` resolves to, so
  `caddy-install.sh` copies the stock binary to `caddy.custom` and points the alternative at it first
  (stubbed dry run only, untested on a fresh box)
  and refuses to touch a live Caddyfile that is not the package default.
- `/etc/caddy/cloudflare.env` (root, 0600; shape in `cloudflare.env.example`) holds
  `CLOUDFLARE_API_TOKEN` (Zone:DNS:Edit), `AUTHP_SHARED_KEY` and `AUTHP_PREVIEW_KEY` (random, sign the
  Everon login's and the previews' login's tokens; `caddy-install.sh` generates both). `caddy-cloudflare.conf` is the drop-in
  (`/etc/systemd/system/caddy.service.d/cloudflare.conf`) that loads it into `caddy.service`.
  Fill the token with `sudoedit`; none of the values is ever copied elsewhere.
- Shape of the Caddyfile (`Caddyfile.template`): global `acme_dns cloudflare {env.CLOUDFLARE_API_TOKEN}`,
  one `*.CADDY_DOMAIN` site with a `@name host ...` matcher and `handle @name { ... }` per service, and
  a catch-all `handle { respond ... 404 }` last. `caddy-install.sh` replaces the whole file, only
  when it is the package default (it refuses otherwise); the other `caddy-*.sh` scripts only touch their
  own matcher and handle, or their own site block for the previews, plus (for the login) the global
  `security` block (`security_block` in `caddy-lib.sh`), so
  other sites stay as they are.
- Every script validates as the `caddy` user with the service's environment loaded (`setpriv`; a plain
  `caddy validate` as root misses the env and the `caddy` user's permissions), keeps
  one `Caddyfile.bak`, restarts, and rolls back if Caddy does not come up. An unchanged Caddyfile
  (after `caddy fmt`) exits without a restart.
- Measured: caddy-security's store `/var/lib/caddy/authcrunch` must be owned by `caddy`;
  root-owned files there stop the service (`lstat` permission denied).
- Sites are open to the tailnet (`TAILNET_CIDR`, default `100.64.0.0/10`) and `LAN_CIDR` only; anyone
  else gets a 403 from Caddy.

### Everon on the box

Install it as the slack repo's `electron/README.md` says (`sudo timedatectl set-timezone <zone>`, then
`EVERON_KEYBOARD=<layout> make app`). `caddy-everon-login.sh` is the login in front of its noVNC viewer
(unix sockets `/run/everon/novnc.sock`, and `novnc-pc.sock` for a PC keyboard, which only `everon` and
Caddy can open; there is no TCP port): a caddy-security local identity store with one user,
`EVERON_USER`. The password is asked once (`caddy hash-password`) and afterwards kept as it is in the
Caddyfile; no hash lives in this repo. The page at `/` opens the viewer with `path=websockify` on Apple
platforms and `websockify-pc` elsewhere, and noVNC's Disconnect button keeps noVNC's own "Disconnecting..." screen up while it calls `/auth/logout` with a background `fetch` (so text typed in the address bar does not block it); once the logout answers with its redirect it goes to the login after 300 ms, and on any failure it navigates to `/auth/logout`. If the browser blocks either navigation, after 2 s that screen shows a link to finish by hand ("Entrar novamente" or "Terminar sessão").
A page restored from the browser's back-forward cache reloads itself (so it goes through the login). When noVNC drops without the Disconnect button (Caddy restart, network), the page checks the session: gone, it goes to the login; still valid, it reloads the viewer, up to 3 tries 3 s apart (the count resets on a successful connect), after which noVNC's disconnected screen stays. A tab hidden for 5 minutes logs out and drops its viewer (the iframe is blanked, `/auth/logout` is called as the Disconnect button does) and goes to the login when visible again: wayvnc 0.9.1 lets only one client control the output's power, so a forgotten viewer starves the others of frames (grey screen; fixed upstream in 197b87e / 0.10.1, Ubuntu 26.10).

Alerts: set Everon's `alertUrl` to `https://<ha-host>/api/webhook/<webhook_id>` and add
`ha-everon-alert.yaml` to Home Assistant (webhook trigger, `notify.send_message` to your phone). The
HA companion app needs its notification permission in the phone's settings, not only inside the app,
for the message to reach the notification centre.

`ha-ac-solar-fresh-air.yaml` is a Home Assistant automation that, when PV stays above 1500 W for 10 min, or is already
above it at 09:00 or when HA starts (09:00-15:00), starts the ACs that are off: heat to 22 °C if the room is below
22 °C, otherwise dry at 20 °C (front, suite, garden and office share one multi-split outdoor unit, which cannot heat and cool at once: they all get one mode, dry if one of them already runs cool or dry, else heat if one runs heat or is below 22 °C, else dry), and records it in `input_text.ac_solar_<room>` (JSON mode, restore, since), so a restart cannot strand an AC. Every 5 min and at HA start each recorded AC still in its mode for 30 min goes to fan only (fan low, silent mode on) with its original setpoint restored; at the stop (PV below 500 W for 30 min or 16:00) a recorded AC is restored and turned off, and the ACs in fan only are turned off. A recorded AC the user changed is just unrecorded. Create the five helpers once (HA websocket `input_text/create`, names `ac_solar_front`, `_suite`, `_garden`, `_office`, `_living_room`, max 255) or in Settings > Helpers > Text. The fresh-air switch is turned on only while the
outside dew point (`weather.forecast_home`) is below 12 °C. The fan only after the dry dries the coil, which is what smells when left wet. The start runs once a day (`input_text.ac_solar_started`, the date). No AC starts while someone at home is asleep (starting is loud); the start runs when nobody is: `ha-sleeping.yaml` keeps `input_text.sleeping` (person ids, created through the websocket API `input_text/create`) from two identical Shortcuts personal automations on every phone (Sleep Focus on / off, Run Immediately, Home Assistant app action Fire Event `sleep_on` / `sleep_off`); HA knows whose phone it was from the app's login. `ha-ac-coil-dry.yaml` runs an AC that goes from cool or dry to off in fan only (fan low, silent mode on) for 30 min, then off (silent off); it records the start in the same `input_text.ac_solar_<room>` helper, so a restart cannot leave it running. `ha-dashboard-climate.yaml` is the "Climatização" dashboard (sidebar, created once with the websocket API `lovelace/dashboards/create`, url `dashboard-climate`, then `lovelace/config/save`): the two automations' toggles (off pauses one: nothing starts, changes or stops; back on, the 5-min check catches up on the recorded ACs), PV, dew point, who is asleep, today's start, each AC with mode, setpoint, fan, silent and fresh air, and the heat pump. `ha-dashboard-cars.yaml` is the "Carros" dashboard (url `dashboard-cars`, created the same way): both Peugeots (`e208_*`, `3008_*`, entity ids renamed from the VIN) with battery, range, charging (the charge end is evcc's estimate, `sensor.<car>_charge_end` below: the car keeps reporting a stale end time) and a map, and a detail view per car.
The monthly 56 °C self-clean (`switch.<room>_autolimpeza_56degc`) is not automated: the hOn integration gives no
duration or completion signal, run it by hand on a sunny day, one AC at a time. Heat/cool are never touched. The solar one reads
`sensor.evcc_pv_power` (evcc's `pvPower`, W), the first sensor of the 10 s evcc resource in the `rest:` block below:
it shares the request with home power and the charging flag, so `house_battery_discharge_limit` never mixes
a PV value from one evcc cycle with a home value from another (evcc answers on `192.168.68.53:7070`).

The "Carros" dashboard's charge end comes from evcc too (at the current charge power; unknown unless that car is
the one on the wallbox and charging), in the same `configuration.yaml` (reloaded with `rest.reload`):

```yaml
rest:
  - resource: http://192.168.68.53:7070/api/state?jq=.loadpoints[0]
    scan_interval: 60
    sensor:
      - name: e208 charge end
        unique_id: e208_charge_end
        device_class: timestamp
        value_template: >-
          {% if value_json.vehicleName == 'e208' and value_json.charging and value_json.chargeRemainingDuration > 0 %}{{ (now() + timedelta(seconds=value_json.chargeRemainingDuration)).isoformat() }}{% else %}{{ none }}{% endif %}
      - name: 3008 charge end
        unique_id: 3008_charge_end
        device_class: timestamp
        value_template: >-
          {% if value_json.vehicleName == '3008' and value_json.charging and value_json.chargeRemainingDuration > 0 %}{{ (now() + timedelta(seconds=value_json.chargeRemainingDuration)).isoformat() }}{% else %}{{ none }}{% endif %}
  # power flows for the Overview (W; grid < 0 is export, battery < 0 is charging), plus what the house
  # battery automation and the Energy price need. Polled every 10 s (evcc's minimum interval): evcc changes
  # the values once per its own interval, which paces house_battery_discharge_limit.
  - resource: "http://192.168.68.53:7070/api/state?jq={home:.homePower,grid:.grid.power,battery:.battery.power,battery_soc:.battery.soc,charge:.loadpoints[0].chargePower,charging:.loadpoints[0].charging,price:.tariffGrid,interval:.interval,residual:.residualPower,pv:.pvPower}"
    scan_interval: 10
    sensor:
      - name: evcc PV power
        unique_id: evcc_pv_power
        value_template: "{{ value_json.pv | float(0) }}"
        unit_of_measurement: W
        device_class: power
        state_class: measurement
      - name: evcc home power
        unique_id: evcc_home_power
        value_template: "{{ value_json.home }}"
        unit_of_measurement: W
        device_class: power
        state_class: measurement
      # evcc grid power (.grid), evcc battery power (.battery), evcc charge power (.charge): the same, W;
      # evcc battery soc (.battery_soc): unit %, device_class battery
      # evcc interval (.interval, s), evcc residual power (.residual, W), evcc grid price (.price, EUR/kWh)
    binary_sensor:
      - name: evcc charging
        unique_id: evcc_charging
        value_template: "{{ value_json.charging }}"
  # lifetime meters for the Energy dashboard (kWh, evcc's counters from the EMMA and the wallbox).
  # availability: a 0 or missing value while evcc restarts would count as a meter reset
  - resource: "http://192.168.68.53:7070/api/state?jq={grid_import:.grid.energy,grid_export:.grid.returnEnergy,pv:.pvEnergy,charge:.loadpoints[0].chargeTotalImport}"
    scan_interval: 60
    sensor:
      - name: evcc grid import energy
        unique_id: evcc_grid_import_energy
        value_template: "{{ value_json.grid_import }}"
        availability: "{{ value_json.grid_import | float(0) > 0 }}"
        unit_of_measurement: kWh
        device_class: energy
        state_class: total_increasing
      # evcc grid export energy (.grid_export), evcc pv energy (.pv), evcc charge energy (.charge): the same

# the house battery has no lifetime counter in evcc: split its power (W, < 0 charging) and integrate each side
template:
  - sensor:
      - name: evcc battery charge power
        unique_id: evcc_battery_charge_power
        unit_of_measurement: W
        device_class: power
        state_class: measurement
        state: "{{ [0 - states('sensor.evcc_battery_power') | float(0), 0] | max }}"
        availability: "{{ has_value('sensor.evcc_battery_power') }}"
      # evcc battery discharge power: the same with states(...) | float(0) instead of 0 - ...
      # grid price (EUR/kWh, incl. VAT): evcc's current tariff (rest sensor evcc_grid_price, .tariffGrid),
      # so evcc.yaml's tariffs are the single place to change it
      - name: electricity price
        unique_id: electricity_price
        unit_of_measurement: EUR/kWh
        state: "{{ states('sensor.evcc_grid_price') }}"
        availability: "{{ has_value('sensor.evcc_grid_price') }}"

sensor energy:   # a second sensor: key; the integration platform needs an HA restart, not a reload
  - platform: integration
    name: evcc battery charge energy
    unique_id: evcc_battery_charge_energy
    source: sensor.evcc_battery_charge_power
    unit_prefix: k
    round: 3
    method: left
  # evcc battery discharge energy: the same from sensor.evcc_battery_discharge_power
```

The Energy dashboard (`/energy`, saved with the websocket API `energy/save_prefs`): grid "Rede" with import
`sensor.evcc_grid_import_energy`, export `sensor.evcc_grid_export_energy`, price `sensor.electricity_price` and
power `sensor.evcc_grid_power`; solar `sensor.evcc_pv_energy` (power `sensor.evcc_pv_power`); battery discharge /
charge `sensor.evcc_battery_discharge_energy` / `_charge_energy` (power `sensor.evcc_battery_power`, SoC
`sensor.evcc_battery_soc`, 5 kWh); device "Wallbox" `sensor.evcc_charge_energy` (power `sensor.evcc_charge_power`).
No export price: the selling tariff is not known.

`ha-dashboard-home.yaml` is the "Casa" dashboard (url `dashboard-home`), HA's default panel in place of the
generated "Visão geral": energy now (those sensors and a 12 h graph), both cars (battery, range, charging, charge end)
and every AC with the solar automation's toggle; each heading opens the detailed dashboard.

### Previews of local dev servers

Any dev server on the box opens at `https://<port>.PREVIEW_DOMAIN` (e.g. `https://4321.dev.example.com`) from
the tailnet and the LAN, after one shared login, for ports 3000-9999 except the denylist: start it on `127.0.0.1:<port>`
or `[::1]:<port>` (Caddy tries `127.0.0.1` first and `[::1]` when nothing listens there) and open the URL.
`caddy-previews.sh` adds the `*.PREVIEW_DOMAIN` site. The dogchef `.test` apps are a separate
path ([below](#dogchef-dev-stack-in-lxd): they live in the container `dev`, not on `127.0.0.1` here).

- Who gets in: Caddy answers 403 to any source outside `TAILNET_CIDR` and `LAN_CIDR`; everyone else
  goes through the login at `https://login.PREVIEW_DOMAIN/` (the Everon user, `EVERON_USER`). One login opens
  every preview for 30 days, and the cookie lasts as long, so closing the browser keeps it (Everon's is 12 h);
  logout: `https://login.PREVIEW_DOMAIN/logout`.
  The previews' portal signs with its own key (`AUTHP_PREVIEW_KEY`) and sets its cookie for
  `PREVIEW_DOMAIN` only, never the parent domain: every dev server sees that cookie, and a token it copies
  is not valid on Everon (and Everon's is not valid here). Orca and Everon stay on `CADDY_DOMAIN`.
- The catch: a token is a signed bearer token checked only against the key. Code running in any dev server
  (your own, or a bad npm dependency) receives it and, from the tailnet or the LAN, can replay it on every
  other preview until it expires, up to 30 days. Logout only deletes the cookie in your browser; a copied
  token stays valid. The only way to end every session at once is `./caddy-previews.sh --rotate-key`
  (sudo): it writes a new random `AUTHP_PREVIEW_KEY` into `/etc/caddy/cloudflare.env` (old file kept as
  `cloudflare.env.bak`, root, 0600; no key is printed), validates, restarts Caddy and restores the old file
  if Caddy does not come up. Every preview needs the login again; Everon's sessions stay. Rotate after running
  code you do not trust in a dev server, after a device that was logged in is lost or shared, and when a
  session should not outlive its use. It is manual, there is no timer.
- Names: `pihole-dev-dns.sh` (sudo) adds `address=/PREVIEW_DOMAIN/<the box's LAN address>` to Pi-hole, like
  `CADDY_DOMAIN`. Tailnet devices reach it through the split DNS route `PREVIEW_DOMAIN` -> the box's
  tailnet address (Tailscale admin console) and the box's subnet route for `LAN_CIDR`. No public DNS record.
- Bind to `127.0.0.1` or `::1`, not `0.0.0.0`: tailscale accepts tailnet traffic before ufw (see Orca), so a
  server on `0.0.0.0` is open to the tailnet and the LAN directly, on any port, denylist or not.
- Caddy rewrites `Host` to `localhost:<port>`: Vite (`server.allowedHosts`) and webpack-dev-server
  (`allowedHosts`) refuse other hosts, `localhost` passes; `X-Forwarded-Host` keeps the real name.
  A server that builds absolute URLs from `Host` (redirects) points at `localhost:<port>`; set its
  public URL to the preview's. Websockets (HMR) pass through.
- Certificate: one `*.PREVIEW_DOMAIN` certificate through the same Cloudflare DNS challenge. With
  `PREVIEW_DOMAIN` in the same Cloudflare zone as `CADDY_DOMAIN` (e.g. `dev.example.com` and `casa.example.com`, both
  under the zone `example.com`: `dig SOA <name>` shows it), the token that got `*.CADDY_DOMAIN` covers it (Cloudflare token permissions are
  per zone).
- Refused with a 404: any label that is not a port in 3000-9999 (`abc`, `2999`, `10000`,
  `04321`) and the denylist (`DENY` in `caddy-previews.sh`), ports that are never a dev server:

  | Port | What | Source |
  |---|---|---|
  | 3000 | stellantis-worker (uvicorn, podman with host network, root) | `ps`: `uvicorn main:app --port 3000`; `stellantis-worker.container` |
  | 3306 | MySQL (dogchef `dev-mysql`, in the container) | well-known; `docker-proxy` in LXD dev |
  | 5252 | Tailscale web client (off now) | `tailscale debug prefs`: `RunWebClient false` |
  | 5900 | VNC/SPICE of the `haos` VM when libvirt gives it a display (first autoport) | libvirt default; `haos.xml` needs sudo |
  | 6379 | Redis (dogchef, in the container) | well-known; `docker-proxy` in LXD dev |
  | 6768 | Orca runtime (`0.0.0.0`) | `ss -ltnp`: `node` (`orcad-server.js` under `~/.local/opt/orca/current`) |
  | 7070 | evcc's default UI port | well-known (evcc runs in the HA VM / on the Pi) |
  | 8080 | Pi-hole web admin (`127.0.0.1`) | `curl`: `302 /admin/login`; `PIHOLE_WEB_PORT_HTTP` |
  | 8123 | Home Assistant's well-known port; in the `haos` VM it serves on port 80 | probe 2026-10-23: 192.168.68.53 port 80 open, 8123 closed |
  | 8443 | Pi-hole HTTPS admin / LXD API (both off now) | `PIHOLE_WEB_PORT_HTTPS`; `lxc config get core.https_address` empty |
  | 8887 | OCPP from the wallbox, DNATed to the HA VM | `/etc/nucbox-nat.nft` |
  | 9090 | Cockpit | `systemctl list-sockets`: `cockpit.socket` |

  A new service on the box in that range: add its port to `DENY`, then `./caddy-previews.sh`.
- Check (no sudo, the box's caddy): `node --test nucbox/tests/previews.test.mjs` runs Caddy as you on a
  high port with the rendered config (over the Everon render) and test upstreams, logs in through both
  portals and checks that their tokens do not cross; `node --test nucbox/tests/pihole-dns.test.mjs`
  runs `pihole-dev-dns.sh` against stubs.
- Undo: `sudo cp -p /etc/caddy/Caddyfile.bak /etc/caddy/Caddyfile && sudo systemctl restart caddy`
  (right after the run), or delete the `*.PREVIEW_DOMAIN { ... }` block by hand and restart; Pi-hole:
  remove the `address=/PREVIEW_DOMAIN/...` line (`sudo pihole-FTL --config misc.dnsmasq_lines '[...]'`).

### Orca

- `./install-orca.sh` installs the server-only tarball (`orca-server-linux-x64.tar.gz`, no Electron, no sandbox
  flag) under `~/.local/opt/orca/<version>/` with a `current` symlink, renders `orca.service`
  (`serve --supervise`, `KillMode=process`, `TimeoutStopSec=90`), `orca-update.service` and `orca-update.timer`
  into `~/.config/systemd/user`, turns linger on and starts the unit and the timer. Run it again any time: it
  re-renders and enables, and does not restart a running `orca.service`. The data stays in `~/.config/orca`
  (the runtime's default, the same as the old `.deb`), so pairings are kept in principle; not yet confirmed on a
  client.
- **Updates** (`orca-update.timer`, daily about 04:30, `Persistent=true`, so a missed run happens at boot):
  `orca-update.sh` takes the newest stable release that has the server asset and is at least
  `ORCA_UPDATE_DELAY_DAYS` (3) days old, so a quick hotfix replaces a bad build before the box sees it. It checks the
  sha256 against the release's `orca-server-sha256sums.txt` (same release, so it catches a bad download, not a
  compromised release), extracts to `<version>.tmp`, requires `bin/orca-ide --version` to print the version,
  flips `current` atomically and restarts `orca.service`, then waits (120 s) for the unit to be active and
  `ORCA_PORT` to answer. If it does not, it flips back to `previous` and restarts, and that build is never tried
  again (`bad-versions`). It refuses the rollback when a live terminal daemon speaks a protocol the old build
  cannot attach (that would strand its terminals): the new build stays and the run exits non-zero. Pruning keeps
  `current`, `previous` and any version dir a running process executes from (the terminal daemon keeps running from
  the dir it started in; with no terminal open it exits by itself within seconds).
  - Check: `systemctl --user list-timers orca-update.timer`, `journalctl --user -u orca-update`, `readlink
    ~/.local/opt/orca/current`. Run now: `systemctl --user start orca-update.service`.
  - Restarting the unit is what activates a new build: the supervisor resolves `current` once at start and keeps
    respawning its server from that directory (measured: flipping the link and killing the server child brought
    it back on the old build). Terminals survive the restart (`KillMode=process`; the daemon runs in its own
    `orca-daemon-*` scope); a restart takes about 2 s.
  - Test: `node --test nucbox/tests/orca-update.test.mjs` (fake releases and a stub `systemctl`, no network, never the
    live service).
- Moving from the old `.deb`: the tarball unit replaces the deb's `orca.service` in place (same name). Keep the
  deb installed until the Mac is confirmed paired, then `sudo apt remove orca-ide`.
- **Pairing** codes are secrets: create them in a terminal on the box, never paste or commit them. The supervised
  server does not print a Pairing URL. Pair through Caddy, since LAN and tailnet get no answer on `ORCA_PORT` (below):
  `orca pair --mobile --address wss://$ORCA_HOST` (phone) or `orca pair --address wss://$ORCA_HOST` (another Orca,
  Settings → Remote Orca Servers → Add Server). `--rotate` replaces an unused offer. Measured 2026-11-15 (endpoint
  decoded from the code): without `--address` it is `ws://nucbox.<domain>:6768` and the phone never connected; with
  `--address wss://$ORCA_HOST` it is `wss://$ORCA_HOST` and it did.
- The runtime is orcad (`[serve] running on orcad ...`), and it binds `0.0.0.0` unless `--bind` is given.
- **Measured: tailscale comes before ufw.** Its `ts-input` chain is jumped first in `INPUT`
  and accepts everything on `tailscale0`, so `ufw deny in on tailscale0` does nothing (the port
  still answered over the tailnet). `orca-tailnet-block.sh` drops the port in the raw table from
  `/etc/ufw/before.init` (marked `orca-tailnet` section; other content is kept, a non-shell file is
  refused), which ufw runs on `start`/`stop`/`flush-all`. A `*raw` block in `before.rules` is not
  used: `ufw reload` re-applies those files without flushing, so it added one more copy per reload.
  The script also removes an older block from `before.rules`/`before6.rules` and duplicate live
  rules, then prints the raw table (one rule each). Afterwards tailnet and LAN get no answer on the
  port and Caddy still does.
- Changing `ORCA_PORT` later: no hand edit needed, the script replaces its `orca-tailnet` section (BEGIN/END markers). The old port's live raw rule stays until a reboot, or run `sudo /etc/ufw/before.init stop` before the change (harmless).

### Claude Code and GitHub on the box

Claude Code is the only agent. Install it with the official installer (`curl -fsSL https://claude.ai/install.sh | bash`,
it lands in `~/.local/bin/claude`, which the Orca unit has on its `PATH`) and log in yourself
(`claude auth login`). For GitHub, make a key on the box (`ssh-keygen -t ed25519`), add the public key
to your account, and check it with `ssh -T git@github.com`. Clones with an `https://` remote need
`gh auth setup-git` once (after `gh auth login`); without it `git push` fails with "unable to get
password from user".

### Claude business account for dogchef

`bash nucbox/claude-business.sh` makes Claude Code use the business account in dogchef and the personal one
everywhere else. The rule is the wrapper `nucbox/claude-wrap`, installed as `~/.local/claude-wrap/claude` and put
first on PATH (a line in `~/.bashrc` for interactive shells, a marked block at the end of `~/.profile` because non-interactive login shells skip `~/.bashrc` and `~/.profile` itself prepends `~/.local/bin`, which Orca's agents inherit, and in `orca.service`): when `CLAUDE_CONFIG_DIR` is not set and the directory is under
`~/projects/dogchef` or a git repo whose `origin` is in `dogchef-be/` (so Orca worktrees too), it sets
`CLAUDE_CONFIG_DIR=~/.claude-business`, then execs the real `~/.local/bin/claude`. The script also creates
`~/.claude-business` with `CLAUDE.md`, `settings.json`, `skills` and `plugins` symlinked to `~/.claude` (an existing
real file there is left alone) and cleans the old direnv setup (the hook line in `~/.bashrc`, the export in
`~/projects/dogchef/.envrc`, the file itself if nothing else is in it; the `direnv` package stays, remove it with
`sudo apt remove direnv`). Safe to run again. Then, in a new shell, `cd ~/projects/dogchef/dev && claude`, `/login`
with the business account, `/status` to confirm. Orca only gets the wrapper after its unit is re-rendered and
restarted (ends running agents): `bash nucbox/install-orca.sh && systemctl --user restart orca.service`. Undo: remove
the PATH line in `~/.bashrc`, the marked block in `~/.profile`, `~/.local/claude-wrap`, `~/.claude-business`, the
`UserPromptSubmit` entry whose command is `CLAUDE_WRAP_HOOK=1 ~/.local/claude-wrap/claude` in `~/.claude/settings.json`
(the first run saved `settings.json.bak-claude-business` next to it), and re-render the unit.

Account guard: a `UserPromptSubmit` hook (the wrapper itself run with `CLAUDE_WRAP_HOOK=1`, which never starts claude; needs `jq`)
applies the wrapper's own rule to the session's `cwd`. When the session's account
(`CLAUDE_CONFIG_DIR` pointing at `~/.claude-business`, or unset/`~/.claude`) is not the one expected, it blocks the prompt
with a message; exit and start `claude` from a bash terminal in that folder. Any internal error lets the prompt through.
Bypass: `CLAUDE_WRAP_GUARD=0 claude` keeps the personal account in any folder and the hook, which inherits the
variable, lets every prompt through, even for a business session (preset `CLAUDE_CONFIG_DIR`) in a personal folder.
Children inherit it on purpose: every agent or `claude` the bypassed session launches runs unguarded too. Set it only
by starting a session with it, never from a profile, bashrc or unit; it is read when the session starts, so turning it
on or off means a new session (or a resume). Do not export `CLAUDE_WRAP_GUARD=1` by hand: hook mode is `CLAUDE_WRAP_HOOK=1`.
The hook used to be `CLAUDE_WRAP_GUARD=1 …`; a re-run of the script replaces that entry, and the wrapper still treats the
old name as the hook for sessions started before, which keep the hooks they started with.
Tests: `node --test nucbox/tests/claude-business.test.mjs nucbox/tests/claude-wrap.test.mjs nucbox/tests/claude-guard.test.mjs`.

### Projects on the box

The box keeps its own clones under `~/projects/<org>/` and works on them itself; code moves
between the Mac and the box through GitHub (push on one side, pull on the other), never by copying
folders, which would overwrite unpushed work. Files outside git (`.env`, `dev/.config`) are copied
by hand when they change.

### dogchef `dev` stack in LXD

The `dev` repo's compose binds `127.0.0.1:80/443`, which the box's Caddy already holds on every
address, and the repo is shared, so it runs unchanged in an LXD system container `dev` with its own
Docker and its own LAN address. Everything dogchef (repos of the `dogchef-be` org) goes through
`devbox`; nothing of it runs on the host. The apps open inside the box and, through the tailnet,
from the Mac ([below](#dogchef-apps-and-db-from-the-mac)).

```bash
lxd init --preseed <<'EOF'          # dir pool, no managed network (no lxdbr0, whose dnsmasq would want :53)
storage_pools: [{name: default, driver: dir}]
profiles: [{name: default, devices: {root: {path: /, pool: default, type: disk}}}]
EOF
lxc init ubuntu:26.04 dev -c security.nesting=true -c limits.cpu=10 -c limits.memory=16GiB -c boot.autostart=true
lxc config device add dev eth0 nic nictype=bridged parent=br0 name=eth0
lxc start dev && lxc exec dev -- cloud-init status --wait
lxc exec dev -- bash -c 'usermod -l fabio -d /home/fabio -m ubuntu && groupmod -n fabio ubuntu'
nucbox/lxd-dev-mounts.sh            # the dogchef disks, see below
lxc exec dev -- bash -c 'apt-get install -y docker.io docker-compose-v2 git make curl && usermod -aG docker fabio'
install -m 755 nucbox/box ~/.local/claude-wrap/box && ln -sfn ~/.local/claude-wrap/box ~/.local/bin/devbox
# the rule for Claude Code (Orca) is nucbox/claude-devbox.md, kept as a block in ~/.claude/CLAUDE.md
cd ~/projects/dogchef/dev && devbox make setup && devbox make start
```

- `lxd-dev-mounts.sh` (lxc only, safe to run again, works on a stopped container) gives `dev` one disk per dogchef
  folder, same path inside: `~/projects/dogchef` (`m-p-dogchef`) and each `~/orca/workspaces/*` whose worktrees are
  dogchef (`m-o-<workspace>`, `is-business-dir.sh`). It removes the old whole-tree
  `projects` and `orca` disks and stale `m-*` ones and no other device. **Re-run it after creating a dogchef
  Orca workspace.** On a stopped container it prints the `install -d` for the mount parents to run after `lxc start`.
- Create the user before adding the disks: the mount creates `/home/fabio` as root and
  `usermod -m` then fails. Copy `~/.gitconfig`, the GitHub key and its `known_hosts` lines into the
  container's home; the mkcert CA comes from the Mac's `dev/.config/mkcert`.
- `devbox` uses `lxc exec`, not ssh. The container's sshd (key-only) and dev-proxy's LAN ports exist
  for the Mac and are reachable from the NucBox's and the Raspberry Pi's addresses only
  (`dev-lan-access.sh`, below).
- `devbox` (`box` reached by that name; `lxc exec … sudo -u fabio -H bash -l`, instance `DEVBOX_INSTANCE`, default `dev`) runs in the current directory as fabio with the
  `docker` group, and refuses a folder that is not dogchef (exit 2, "devbox runs dogchef folders only", `is-business-dir.sh`, the rule `claude-wrap` uses): every other project runs on the host; `lxc exec --user` alone gives gid 0 and no supplementary groups.
- `br0` traffic does not go through ufw only because `br_netfilter` is not loaded
  (`lsmod | grep br_netfilter` empty). Loaded later, it would cut the container and the `haos` VM off;
  `/etc/sysctl.d/99-br0.conf` sets `net.bridge.bridge-nf-call-ip{,6}tables=0` at boot, and an
  `install br_netfilter` line in `/etc/modprobe.d/br0.conf` applies it whenever the module is loaded
  later (Ubuntu ships no udev rule for that, and the keys do not exist until the module is in).
- Inside the container `*.test` is the stack's own dnsmasq (127.0.0.1). The host's glibc asks
  Pi-hole and never reads systemd-resolved (`hosts: files mymachines dns`, stub listener off), so on
  the host and the Mac `*.test` is Pi-hole's answer: the container's LAN address (`pihole-test-dns.sh`).
- The dev DB cluster is private AWS (172.31.x), reached through Cloudflare WARP, org `dogchef`,
  installed and registered inside the container only (`pkg.cloudflareclient.com`, then
  `warp-cli registration new dogchef`). The login token from `https://dogchef.cloudflareaccess.com/warp`
  lasts about a minute: copy the "Open Cloudflare WARP" link instead of clicking it (the Mac's own
  WARP would take it) and pass it to `warp-cli registration token "<link>"`, then `warp-cli connect`.
  `make reset-db-{dogchef,vetchef,erp}` needs it.
- After a reboot the container comes back but the stack does not (no restart policy in the compose):
  `cd ~/projects/dogchef/dev && devbox make start`.
- The `dev` repo's MCP servers run on the host with Claude Code: `uv`, the AWS CLI and the Google Cloud
  SDK live under `~/.local` and `~/google-cloud-sdk` (no sudo), `~/.bashrc` exports
  `GITHUB_PERSONAL_ACCESS_TOKEN` from `gh auth token`, and the AWS/gcloud logins are yours.

### Renaming `~/Projects` to `~/projects` (window script)

`nucbox/rename-projects.sh` is the one-time window: the rename, `devbox` becoming the guarded box and `dev` getting the dogchef
folders only. Close every Claude session and the Orca app, open a plain terminal (ssh or tty, not Orca, not Claude, cwd outside
`~/Projects`) and run `bash ~/Projects/personal/evcc-pi/nucbox/rename-projects.sh --dry-run --slot <tree>...` first (prints every action, changes nothing),
then without `--dry-run`. `--slot <worktree>` (repeatable) names the dev worktrees whose `dev-apps` replica is recreated after the
restart, `--no-slots` says none. The window takes the dev stack and `dev` down for about half an hour. Steps, each verified, the
first failure stops with its rollback: stop Orca; back up to `~/backup-projects-rename` (a fixed name: a re-run on another day
reuses it; json, histories, `CLAUDE.md`, the old `devbox` one-liner and any `dogchefbox`, wrapper dir, Orca DB, `lxc config show dev`,
git links before-state, docker volumes and their mounts, open factory `task.md` files); stop the stack and `dev`; `mv` + the compat
symlink `~/Projects -> projects`; rewrite the git worktree links; Claude state (project dirs, json paths, history `project` fields);
install the wrapper and box, point `~/.local/bin/devbox` at it and remove `~/.local/bin/dogchefbox`; LXD disks (`dev` dogchef
only, `lxd-dev-mounts.sh`); restart, `devbox make start` and the slots (named volumes kept and checked: the same containers must
mount the same volumes); `~/.claude/CLAUDE.md`: old paths rewritten, and the devbox block swapped for `claude-devbox.md` only
when it still differs beyond paths and whitespace (the dry-run prints the diff); handoffs: old paths, and any `dogchefbox` back to
`devbox`; the `Folder:` line of open factory records under `~/.factory/tasks` (an explicit `Status:` not starting with done or
stopped; a record without one is history; every old path on the line); the Orca registry (payload and its sha256 `content_hash`).
A re-run continues where it stopped.

Whole rollback: stop sessions, Orca and `dev`; `rm ~/Projects && mv ~/projects ~/Projects`; restore the files from the backup
folder (`cp -a` keeps the full paths); sed the git links back from `git-links.tsv`; rename the `-home-fabio-projects-*` Claude dirs back;
`lxc config device` back from `lxc-dev.txt`; `devbox make start` from the old path. After a week, with nothing
naming it, `rm ~/Projects` (the symlink). Test: `node --test nucbox/tests/rename-projects.test.mjs`.

After the window, with every Claude session still closed, `bash ~/projects/personal/evcc-pi/nucbox/claude-prune-projects.sh --dry-run`
lists, then without the flag removes, the `projects` keys of `~/.claude.json` and `~/.claude-business/.claude.json` and the
`~/.claude*/projects/<dir>` whose folder no longer exists (a dir with no recorded cwd is kept). It backs up to
`~/backup-claude-prune` (json copies; removed dirs are moved there). Test: `node --test nucbox/tests/claude-prune-projects.test.mjs`.

### Projects folder in the scripts

- The scripts take the projects folder from `PROJECTS_DIR` (default `~/projects`, or `~/Projects` while only that exists, i.e. until the rename; set in `is-business-dir.sh`, which `claude-business.sh` and `dev-lan-access.sh` source). `is_business_dir` compares physical paths, so the `~/Projects` compat symlink still counts.

### Host ufw rules

From the audit of `ufw status numbered`, 2026-10-23; default input and forward DROP (`/etc/default/ufw`):

| Rule | Why |
|---|---|
| SSH from the LAN | remote login |
| Caddy ports from the LAN | the box's Caddy (Everon, previews) |
| 3000 from 192.168.68.53 | one LAN client (the Mac) to the host's stellantis-worker |
| 53 from the LAN | Pi-hole |
| 53 from 172.16.0.0/12 | Docker containers reach Pi-hole: they inherit the host's resolver (192.168.68.50, the host itself), and without it `docker build` fails with "Temporary failure in name resolution". Added 2026-11-12: `sudo ufw allow from 172.16.0.0/12 to any port 53 comment 'Docker -> Pi-hole DNS'` |
| `tailscale0` in (v4 and v6) | tailnet clients reach the host |
| `tailscale0` forward to `br0` (v4 and v6) | the subnet router: tailnet to the LAN and `dev` |
| 8887 forward to 192.168.68.53 | DNAT target of the port-8887 forward |

The two `lxdpersonal0` rules of the former `personal` container were removed on 2026-10-29.

### dogchef apps and DB from the Mac

The apps open by their own `https://<app>.test` names (they call each other by those names, e.g.
`APP_URL=https://backend.test`), and the dev MySQL through an SSH tunnel. Not the same guard as
Everon: the LAN is shut out except the NucBox and the Raspberry Pi, and the key covers only ssh and
the DB. The web apps have no login in front of them; they rely on the Tailscale ACL below and on the
apps' own login.

```bash
./dev-lan-access.sh     # on the box, no sudo (lxc exec): container firewall, sshd, dev-proxy on the LAN address
./pihole-test-dns.sh    # on the box, sudo: Pi-hole answers *.test with the container's address
```

- **Path**: Mac → tailnet (split DNS `test` → the NucBox's Pi-hole, set in the Tailscale admin) →
  the Raspberry Pi as subnet router, which SNATs tailnet clients to its own LAN address, 192.168.68.50
  (`tailscale debug prefs`: `"NoSNAT": false`) → the container's `eth0`.
- **Firewall** (inside the container): table `inet dev_lan`, hook prerouting at priority -150, accepts
  tcp 22/80/443 on `eth0` from the NucBox's address and 192.168.68.50 (the Pi) and drops them from
  anything else (IPv6 included).
  Prerouting, because Docker DNATs its published ports there and they never reach an input chain. Its
  own unit `dev-lan-filter.service` (enabled, before `network-pre.target`) loads
  `/etc/nftables-dev-lan.nft`; the stock `nftables.service` stays off because its stop flushes the
  whole ruleset, Docker's and WARP's included. Measured: from a throwaway LXD container on `br0`
  80/443/22 time out and the drop counter rises, while the box gets through.
- **dev-proxy** keeps `127.0.0.1:80/443` and also publishes on the container's LAN address, from
  `docker-compose.override.yml` in the `dev` repo: written by the script, listed in the repo's
  `.git/info/exclude`, never committed, and read by `make start` (compose loads an override next to
  `docker-compose.yml` by itself). MySQL and Redis stay on 127.0.0.1.
- **sshd** (inside): `/etc/ssh/sshd_config.d/10-dev-lan.conf` (publickey only, no root,
  `AllowUsers fabio`, TCP forwards to `127.0.0.1:3306` only, no socket forwards, no X11),
  `ssh.service` enabled and `ssh.socket` off. The key also gives a shell as fabio, who is in the
  docker group, so whoever holds it is root in the container in effect: the forward limits are only a
  second layer. sshd listens on every address, but the same table drops 22 arriving on any interface
  but `eth0` and `lo` (the Docker bridges, `CloudflareWARP`). The script adds the box's own key (`~/.ssh/id_ed25519.pub`) to the container's
  `~fabio/.ssh/authorized_keys` with `from="<box address>"`; the Mac's key is added from the Mac (below).
- **IPv6**: the drop rule matches no address family, so 22/80/443 over IPv6 time out on any
  address `eth0` has or gets (today only a link-local one).
- **After a reboot** the filter and sshd come up with the container (`boot.autostart`), the LAN ports
  with `devbox make start`, and Pi-hole keeps its line. The container gets its address by DHCP (it was
  `.69` before `.54`): reserve it in the router for its MAC (`lxc config get dev volatile.eth0.hwaddr`).
  If it changes anyway, dev-proxy still starts (`net.ipv4.ip_nonlocal_bind=1` in the container lets it
  bind the old address), but the apps are only reachable from the Mac again after running **both**
  scripts: `dev-lan-access.sh` (new address in the override, filter and key) and `pihole-test-dns.sh`
  (new `*.test` answer).
- **Tailscale ACL**: the subnet route makes the container reachable by every device in the tailnet. If
  the policy still has the default `{"action": "accept", "src": ["*"], "dst": ["*:*"]}`, replace that
  rule with these two (the second is the same reach for everyone else, minus the container's address):

  ```json
  {"action": "accept", "src": ["<your login, e.g. you@github>"], "dst": ["*:*"]},
  {"action": "accept", "src": ["*"], "dst": [
    "autogroup:internet:*", "100.64.0.0/10:*", "fd7a:115c:a1e0::/48:*",
    "192.168.68.0/27:*", "192.168.68.32/28:*", "192.168.68.48/30:*", "192.168.68.52/31:*",
    "192.168.68.55/32:*", "192.168.68.56/29:*", "192.168.68.64/26:*", "192.168.68.128/25:*",
    "192.168.69.0/24:*", "192.168.70.0/23:*"]}
  ```

On the Mac, once:

```bash
# the Mac's key into the container (password login is off)
ssh <nucbox> "lxc exec dev -- sudo -u fabio -H sh -c 'k=\$(cat); grep -qxF \"\$k\" ~/.ssh/authorized_keys || echo \"\$k\" >> ~/.ssh/authorized_keys'" < ~/.ssh/id_ed25519.pub
dig +short backend.test        # with Tailscale on: the container's address
```

Then open `https://<app>.test` and accept the certificate warning (the stack's mkcert CA is not on
the Mac). Do it once per host the page calls too, e.g. open `https://backend.test` directly first:
a page's own calls to another `.test` host fail silently until that host's warning is accepted.
With Cloudflare WARP on, the Mac's DNS skips Pi-hole; turn WARP off or put the hosts in `/etc/hosts`.

The DB:

```bash
ssh -N -L 3306:127.0.0.1:3306 fabio@192.168.68.54   # 13306:127.0.0.1:3306 if the Mac has its own MySQL
```

and point the client at host `127.0.0.1`, port `3306`, user `root`, with the password from the `dev`
repo's `docker-compose.yml` (`MYSQL_ROOT_PASSWORD`).

Rollback, in this order (the LAN ports close before the filter goes, so 80/443 are never open to the LAN):

```bash
cd ~/projects/dogchef/dev && rm docker-compose.override.yml && devbox docker compose -p fresh-chef up -d --no-deps proxy
lxc exec dev -- systemctl disable --now dev-lan-filter.service ssh.service
lxc exec dev -- rm /etc/systemd/system/dev-lan-filter.service /etc/nftables-dev-lan.nft /etc/ssh/sshd_config.d/10-dev-lan.conf /etc/sysctl.d/60-dev-lan.conf
lxc exec dev -- sysctl -w net.ipv4.ip_nonlocal_bind=0
lxc exec dev -- systemctl mask ssh.socket ssh.service
sudo pihole-FTL --config misc.dnsmasq_lines   # then set the list again without the address=/test/ line
```

### Orca clients

Every client pairs with the box itself, with a code from `orca pair` on the box (see Orca): on a computer
(Mac, Windows) `orca pair --address wss://$ORCA_HOST`, then Settings → Remote Orca Servers → Add Server; on the
iPhone `orca pair --mobile --address wss://$ORCA_HOST`, scanned in the Orca app (measured 2026-11-15: before
pairing this way the phone saw the box's terminals but not its chats; after it, both). All of them reach `wss://ORCA_HOST`,
which only Pi-hole resolves, so away from home the client needs the tailnet with Pi-hole as its DNS.

### On the Mac: WARP

With Cloudflare WARP on, the Mac's DNS goes to WARP and ignores the box's names. Put each
`*.CADDY_DOMAIN` host you use (`ORCA_HOST`, `EVERON_HOST`) in `/etc/hosts` pointing at the box's LAN
IP. Tailscale stays on demand: the tailnet addresses are only needed away from home.

## Tuning the control loop

Measured on a Pi 3B+ against a Huawei EMMA, with evcc stopped so the probe
could hold the Modbus connection (register 31657, the one evcc reads for grid
power):

```
45 reads, 36 distinct values
value changes every 2.0 s   (2.0 s was the polling period — the floor was mine)
read latency: min 5 ms | avg 23 ms | max 227 ms
sample: -1075, -1074, -1057, -1111, -1085, -1074, -1063, -1090
```

Two things follow, and the second is the useful one.

**The meter is not the bottleneck.** It refreshes at least every 2 s and
answers in 23 ms, so at a 30 s interval evcc decides on a reading more than
ten generations old. If the meter were the only consideration, a shorter
interval would be obvious.

**But the signal is noisy.** With the house idle the reading swings ~55 W
peak-to-peak. That is measurement, not load.

So: **keep `interval` at 30 s**, because the limit is the wallbox, not the
meter — each cycle can push an OCPP `SetChargingProfile` to a Pulsar that takes
seconds to apply and whose session has dropped more than once. 20 s is as low
as is worth going; not the 10 s the web UI allows.

And **keep `residualPower` at 150-200 W**. The 100 W the UI suggests sits
inside that 55 W noise band, so some corrections would be chasing the meter
rather than the house.

> The EMMA accepts a **single Modbus TCP client** at a time. A second one is
> reset with `connection reset by peer` while the first keeps working — pointing
> Home Assistant at port 502 as well means one of them loses, intermittently.

**Keep the house battery out of the car.** The inverter sees the wallbox as one
more house load, so while the car charged, the LUNA battery discharged into it
(2.4 kW of a 4.4 kW charge). evcc's own answer, `batteryDischargeControl`, only
knows "free" or "hold" (max discharge 0 W): the house then ran on the grid too.
And after an evcc restart, evcc forgot it had set hold, so the battery stayed
stuck at 0 W. So evcc only reads the battery (`huawei-emma`, the EMMA's unit 0),
and Home Assistant sets the inverter's max discharge power (register 47077):

- While the car charges (`binary_sensor.evcc_charging`, evcc's own flag), the
  limit is what the house still needs after the solar: the house's consumption
  (`sensor.evcc_home_power`) minus the PV power (`sensor.evcc_pv_power`), never
  below 0. With enough solar for the house the limit is 0 W and the battery is
  not used at all; with less, the battery covers only the shortfall. The grid
  covers the car. An unreadable PV counts as 0 W (the limit is then the house's
  consumption). Otherwise the limit is the inverter's rated max (2500 W,
  register 37048). The PV value comes from the same 10 s evcc request as home
  power, so both are one evcc snapshot.
- The automation `house_battery_discharge_limit` runs
  `shell_command.inverter_discharge_limit` on every evcc cycle (each new
  `sensor.evcc_home_power`, so it follows evcc's update interval; the REST
  sensors poll evcc every 10 s), when charging starts or stops, and every 5
  min. That command is
  [`nucbox/ha-inverter-discharge-limit.py`](nucbox/ha-inverter-discharge-limit.py),
  copied to `/homeassistant/scripts/inverter_discharge_limit.py`. The 5 min run
  also undoes any other writer.
- The EMMA accepts a single Modbus client (evcc). The script goes through
  evcc's `modbusproxy` (port 5020, `readonly: false`, `timeout: 10s`: inverter
  writes through the EMMA take seconds).
- The EMMA assigns the inverter's unit id itself (5 today; 0 is the EMMA, 2 the
  SmartGuard), and FusionSolar cannot pin it. The script finds the inverter by
  serial number (register 30015). The serial is the shell_command's argument
  on HA, not in this repo. The script caches the id.
- The register may live in flash. The script writes only when the value is off
  by more than evcc's residual power (150 W, UI "Comportamento de controlo",
  `sensor.evcc_residual_power`), writes 0 and the rated max exactly, and reads the value
  back.
- Each confirmed run stamps `input_datetime.inverter_limit_last_ok`. After 10
  min without one, the iPhone gets one notification. While evcc's readings are
  unavailable, the last value stays.
- During a Huawei firmware update the inverter answers reads but rejects
  writes with exception 4. Wait for the update to finish.

**Keep the house battery for outages only.** `input_boolean.battery_backup_only`
("Bateria só para backup" on the Casa dashboard; yaml helper in
`configuration.yaml`) sets the inverter's backup power SOC (register 47102, in
0.1 %): on is 100 %, off is 30 %. At 100 % the battery never discharges while
the grid is up and the EMMA tops it up from the grid (measured: ~1 kW of grid
charge, gone 30 s after writing 0). Off is 30 % and not 0 % so a grid outage
always finds some charge: 30 % down to the 10 % discharge cutoff is ~0.9 kWh,
about 3 h of the house's night base load (median ~290 W; the climate load is
shed after 10 min of outage, see below), and it costs ~0.05 EUR a day (up to
~0.25 EUR on a day the battery would otherwise be emptied to the cutoff). Raising
the value above the current SOC makes the EMMA charge from the grid up to it
right away, at whatever price is current. The EMMA's own reading (unit 0, register
30373, read-only) follows the inverter's. The automation
`house_battery_backup_only` runs `shell_command.inverter_backup_soc` (the same
script, `<serial> backup <percent>`) on each change, at HA start and every
5 min, so a value set in FusionSolar is overwritten; the script writes only
when the register differs. A failed write is retried on the next run, without
a notification.

**Shed the climate load in a long outage.** The automation `grid_outage_load_shedding`
([`nucbox/ha-grid-outage.yaml`](nucbox/ha-grid-outage.yaml)) waits until the grid has
been down for `input_number.grid_outage_shed_delay` minutes (default 10: rides
out the blips) and the battery is supplying the house (`sensor.evcc_battery_power`
above 100 W). Then it turns off the five ACs and the heat pump and pauses the two
automations that drive them, `ac_solar_fresh_air` and `ac_coil_dry` (the coil-dry
one first, or the ACs going off would start its 30 min fan run); the iPhone is told.
When the grid is back it turns on again only the automations it paused (recorded in
`input_text.grid_outage_disabled`), leaves the ACs and the heat pump off, and tells
the iPhone. Two helpers live only in `.storage` (not in the repo's yaml), created
through the websocket API: `input_number.grid_outage_shed_delay` (`input_number/create`,
1 to 120 min, step 1, box, no `initial`) and `input_text.grid_outage_disabled`
(`input_text/create`, max 255; empty means not shedding). The delay was set to 10
once; with no `initial` a value changed in the UI survives an HA restart (`initial`
would reset it to 10 every time). The automation re-reads the delay each time the
trigger arms, so a change applies from the next outage. Recreate both with the same
calls if they are ever lost. The signal is `binary_sensor.grid_outage`, a `command_line`
sensor in `configuration.yaml` that runs the script with `--grid` every minute: the
grid voltage of the EMMA's built-in energy sensor (unit 0, register 31639, 0.01 V,
220 V with the grid up) below 100 V is an outage. A failed read leaves the sensor
unknown and never sheds. Untested: what the register reads in a real outage (it
assumes the sensor sits on the grid side of the SmartGuard) and the whole shed path
on the real house; it needs the HA host, the router and the NucBox on the backed-up
side of the SmartGuard.

```yaml
command_line:
  - binary_sensor:
      name: Grid outage
      unique_id: grid_outage
      command: python3 /config/scripts/inverter_discharge_limit.py --grid
      scan_interval: 60
      command_timeout: 40
      payload_on: outage
      payload_off: up
```

Leave the EMMA's AI energy optimisation in FusionSolar off, so HA is the only
system scheduling the battery.

## evcc-watch

Runs every minute and only speaks up when something changes:

```
OCPP wallbox: DOWN (was up for 20h25m) — no established session on 8887
OCPP wallbox: BACK after 1m01s down (session from 192.0.2.52)
meter (192.0.2.51): DOWN (was up for 3d04h) — icmp no answer, tcp/502 refused
```

Each target gets the check that actually means something: ICMP plus a Modbus
connect for the EMMA; for the wallbox, the presence of the established OCPP
session — since the wallbox is the one dialling evcc, pinging it proves nothing.

```bash
ssh <pi> "sudo journalctl -t evcc-watch -o cat"
```

### Safety net

Off unless `OCPP_RESTART_AFTER` is set in the unit. When it is, evcc gets
restarted if the OCPP session has been missing for that long —
[evcc-io/evcc#27203](https://github.com/evcc-io/evcc/issues/27203) documents
that the connection sometimes only recovers that way. Two guards keep it from
doing harm:

- it only fires **while the wallbox still answers ICMP**. No ping means the box
  is off or off-network, restarting evcc would not bring it back, and we would
  just be restarting a healthy service in a loop.
- at most `OCPP_MAX_RESTARTS` (3) per outage, then it goes quiet and keeps
  warning — a problem that survives three restarts needs a human.

A successful session resets the budget. `evcc-watch --dry-run` shows what it
would do without restarting anything or touching the state file.

```
OCPP wallbox: down for 11m40s while 192.0.2.52 still answers ICMP
              — restarting evcc (attempt 1/3)
OCPP wallbox: down for 11m40s but 192.0.2.52 does not answer ICMP
              — the wallbox is away, not evcc. Not restarting.
```

## Certificate warnings that keep coming back

Caddy's `tls internal` issues leaf certificates that live for **12 hours** by
default. A browser exception is pinned to one specific certificate, so every
time Caddy rotates the leaf the exception stops matching and
`SEC_ERROR_UNKNOWN_ISSUER` comes back.

The fix is in the `(common)` snippet:

```
tls {
  issuer internal {
    lifetime 8760h
    sign_with_root
  }
}
```

`sign_with_root` is not optional here. Without it the leaf is signed by the
intermediate and capped by *its* lifetime — measured on the Pi: 7 days, no
matter what `lifetime` asks for. Signed straight by the root, the cap becomes
the root's own lifetime (ten years) and a full year comes through:

```
notBefore=<issued>    notAfter=<issued + 1 year>
issuer=CN=Caddy Local Authority - <year> ECC Root
```

Changing the config is not enough on its own: Caddy keeps serving the
certificates already in its storage, so a freshly configured year-long
lifetime does nothing until the old ones are gone. `setup-pi.py caddy` handles
that — but only for certificates that actually predate the policy:

```
[+] certificates already issued for ~365 days, leaving them alone
[i] evcc.home.arpa.crt is only valid for 0.5 days, policy asks for 365
    -> backing up and reissuing
```

Wiping the store on every run would mint new certificates each time, and a new
browser warning with them — which is the very thing the long lifetime is meant
to stop. The old certificates are kept in `/var/backups/caddy-certs/` (replaced on each wipe).

One exception per browser per year, instead of two per day. Trusting the root
in each device's OS keychain would remove the warning altogether, at the cost
of one install per device.

## Optional: local helper

If you would rather the password did not go through the third-party site:

```bash
./deploy.py --stelloauth      # install chromium + stelloauth on the Pi
./deploy.py --no-stelloauth   # undo and go back to the public site
```

The installer creates two services: `stelloauth-browser` (the distro chromium,
headless, exposing CDP on `127.0.0.1:9222` — stelloauth does not launch a
browser itself) and `stelloauth` (metrics on `127.0.0.1:8098`, since 9090 is
cockpit's). It points `STELLO_URL` at `http://127.0.0.1:8099`; `--no-stelloauth`
sends it back to the public site and removes the services, the binary and chromium.

Measured cost on a **Pi 3B+ (903 MB RAM)**: ~280 MB of disk for chromium, ~60 s
per login, ~630 MB RAM peak (no OOM, but tight). It works — it is just a lot of
software for something that runs once a month.

## Notes

- **All Python 3, stdlib only** (`urllib`, `json`, `sqlite3`, `tarfile`,
  `hashlib`, `subprocess`) — the Pi has 3.13, macOS has 3.12. Not a single
  shell script in the repository.
- If `STELLO_URL` points at `127.0.0.1` and the service is down, the script
  **fails** instead of falling back to the public service — the password must
  not leave the network by accident.
- The password sits in plain text in `/etc/evcc-psa-token.conf` (0600, root) —
  that is what allows unattended renewal. Leaving `PASSWORD=""` makes the script
  ask every time (but then `install-timer` is pointless).

## Credits and references

This exists because other people did the hard parts first.

**[evcc](https://github.com/evcc-io/evcc)** — the charging controller everything
here serves. Reading its source is what made the token problem solvable:
[`vehicle/psa/oauth2.go`](https://github.com/evcc-io/evcc/blob/master/vehicle/psa/oauth2.go)
is where the single hardcoded `client_id` per brand lives, and
[`vehicle/psa/identity.go`](https://github.com/evcc-io/evcc/blob/master/vehicle/psa/identity.go)
is where it deletes the stored token on `invalid_grant` — the signal `status`
and `check` rely on to tell a stale access token from a broken chain.
[Issue #27203](https://github.com/evcc-io/evcc/issues/27203) documents the OCPP
instability the safety net exists for, and
[`ocpp-wallbox-fw5.yaml`](https://github.com/evcc-io/evcc/blob/master/templates/definition/charger/ocpp-wallbox-fw5.yaml)
is where the `metervalues` fix for "charger out of sync" comes from.

**[tamcore/stelloauth](https://github.com/tamcore/stelloauth)** — the Stellantis
OAuth helper. Gigya requires a CAPTCHA, so a real browser is unavoidable; this
does it in headless Chromium and hands back the code. Itself built on
[benbox69/stellantis-oauth-helper](https://github.com/benbox69/stellantis-oauth-helper).
The public instance used by default is <https://stelloauth.tollet.me>.

**[flobz/psa_car_controller](https://github.com/flobz/psa_car_controller)** —
[discussion #779](https://github.com/flobz/psa_car_controller/discussions/779)
is the reference evcc itself points at for the Stellantis authorisation flow.

**[andreadegiovine/homeassistant-stellantis-vehicles](https://github.com/andreadegiovine/homeassistant-stellantis-vehicles)**
— the Home Assistant integration the OAuth helper was originally written for.

**[Pi-hole](https://pi-hole.net/)**, **[Caddy](https://caddyserver.com/)**,
**[Tailscale](https://tailscale.com/)** and
**[Cockpit](https://cockpit-project.org/)** — DNS filtering with local records,
reverse proxy with its own CA, remote access as a subnet router, and the
system console. `setup-pi.py` wires them together; it did not invent any of them.

**[HaGeZi's DNS blocklists](https://github.com/hagezi/dns-blocklists)** and
**[StevenBlack/hosts](https://github.com/StevenBlack/hosts)** — the blocklists
Pi-hole is seeded with.

Hardware talked to, for the record: a Wallbox Pulsar Plus over OCPP 1.6J, a
Huawei EMMA over Modbus TCP, and a Peugeot e-208 through the Stellantis API.
Nothing here is endorsed by, or affiliated with, any of them.

## License

[MIT](LICENSE). The credited projects above keep their own licences.
