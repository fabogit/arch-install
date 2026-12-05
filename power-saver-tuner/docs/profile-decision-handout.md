# Handout decisionale: configurazione dei profili energetici

Documento di lavoro da usare in una sessione separata per scegliere le impostazioni dei tre profili (`power-saver`, `balanced`, `performance`) su ciascuna delle tre macchine. Al termine della sessione separata, compilare il [template di ritorno](#5-template-del-report-decisionale-di-ritorno) e riportarlo nella sessione principale per applicarlo ai file in `configs/` e procedere con la Fase 3 (`deploy.sh` e suite di test).

---

## 1. Contesto e regole per la sessione separata

### Stato già completato nel repository
- [`power-saver-tuner.py`](../power-saver-tuner.py): refactored completo (validazione config fail-closed, modello GPU dichiarativo, ordine esplicito boost → frequenza, scritture idempotenti, rimozione di `ensure_epp_governors`, lock `flock`, `SIGHUP` reload, `--validate-config`, `--dry-run`).
- [`power-saver-tuner.service`](../power-saver-tuner.service) e [`power-saver-tuner-resume.service`](../power-saver-tuner-resume.service): allineati (`ExecReload`, `RuntimeDirectoryPreserve=yes`, `Wants=` sul resume, hardening systemd).
- [`docs/code-review.md`](./code-review.md): analisi tecnica aggiornata.
- [`docs/benchmark-results.md`](./benchmark-results.md): analisi completa dei 15 dataset in [`analytics/runs/`](../analytics/runs/), integrati in [`analytics/dashboard.html`](../analytics/dashboard.html).
- **Non ancora modificati:** [`configs/laptop.conf`](../configs/laptop.conf), [`configs/mini-pc.conf`](../configs/mini-pc.conf), [`configs/desktop.conf`](../configs/desktop.conf) e [`deploy.sh`](../deploy.sh).

### Cosa deve fare la sessione separata
1. **Non modificare codice o file `.conf`.** Il solo scopo della sessione è valutare i dati misurati insieme all'utente, confrontare i compromessi desiderati (silenzio, temperature, durata batteria, reattività) e compilare il report finale.
2. **Nessuna scelta assunta d'ufficio:** ogni parametro va deciso esplicitamente macchina per macchina (inclusa la decisione se mantenere o meno `power-saver-tuner-resume.service`).
3. **Prodotto finale:** il blocco compilato nella Sezione 5.

---

## 2. Vincoli tecnici e sintassi supportata (`power-saver-tuner.py`)

### Cosa gestisce già `power-profiles-daemon` 0.30 (non va duplicato)
- `scaling_governor`: `powersave` (in `power-saver` e `balanced`), `performance` (in `performance`).
- `energy_performance_preference` (EPP): `power` in `power-saver`, `balance_power` (batteria) / `balance_performance` (AC) in `balanced`, `performance` in `performance`.
- `scaling_min_freq`: minimo hardware in `power-saver`, `amd_pstate_lowest_nonlinear_freq` in `balanced`/`performance`.
- `boost` per policy: `0` in `power-saver`, `1` in `balanced` e `performance`.

### Chiavi e sintassi accettata nei file `.conf` (validazione fail-closed)
Ogni profilo `<P>` ∈ `{POWER_SAVER, BALANCED, PERFORMANCE}` ha cinque chiavi, più il filtro globale:

- **`LIMIT_FREQ_<P>`**:
  - `auto`: nel demone attuale risolve `~70%` della frequenza nominale in `power-saver` (es. `2.31 GHz` su 7840U/6900HX, `2.52 GHz` su 3700X), la frequenza nominale `base` in `balanced`, `none` (massimo post-boost) in `performance`.
  - `nonlin`: `amd_pstate_lowest_nonlinear_freq` (es. `1.10 GHz` su 7840U/6900HX, `1.76 GHz` su 3700X).
  - `base`: frequenza nominale ACPI CPPC (`3.30 GHz` su 7840U/6900HX, `3.60 GHz` su 3700X).
  - `min`: minimo hardware (`cpuinfo_min_freq`).
  - `none`: nessun limite oltre allo stato del boost (se `boost=0`, `cpuinfo_max_freq` = `base`; se `boost=1`, massimo turbo).
  - `ratio:<float>`: frazione in `(0.0, 1.0]` di `amd_pstate_max_freq` (tetto turbo hardware).
  - Valori espliciti: `<kHz>` intero `>= 100000` (es. `2800000`), oppure con unità `<N>MHz` / `<N>GHz` (es. `2800MHz`, `2.8GHz`). Numeri nudi `< 100000` vengono **rifiutati** (`ConfigError`).
- **`DISABLE_BOOST_<P>`**:
  - `yes` / `true` / `1`: forza boost disabilitato (`0`).
  - `no` / `false` / `0`: forza boost abilitato (`1`).
  - `keep` / `auto` / `ppd`: non tocca il nodo `boost`, lasciando la gestione a PPD (`0` in `power-saver`, `1` in `balanced`/`performance`).
- **`GPU_PERF_LEVEL_<P>`**: `auto`, `low`, `high`, `manual`, `none` (se un profilo precedente usava `manual`, un profilo successivo con `none` e senza maschere riporta la GPU ad `auto`).
- **`GPU_SCLK_LIMIT_<P>`** e **`GPU_MCLK_LIMIT_<P>`**: `none` oppure indici separati da spazio (es. `0 1`). **Nota:** impostare una maschera insieme a `GPU_PERF_LEVEL=auto|low|high` è rifiutato come contraddizione (`ConfigError`); usare `manual` o `none`.
- **`GPU_DEVICE_FILTER`**: `all`, `cardN`, o PCI slot (`0000:03:00.0`).

---

## 3. Schede dati e opzioni per macchina

*(Valori completi e ripetizioni individuali in [`docs/benchmark-results.md`](./benchmark-results.md) e [`analytics/dashboard.html`](../analytics/dashboard.html)).*

---

### A. Framework Laptop 13 — Ryzen 7 7840U + Radeon 780M (`configs/laptop.conf`)

**Configurazione attuale in [`configs/laptop.conf`](../configs/laptop.conf):**
- `LIMIT_FREQ`: `power-saver=auto`, `balanced=2500000`, `performance=none`
- `DISABLE_BOOST`: `power-saver=yes`, `balanced=yes`, `performance=no`
- `GPU_PERF_LEVEL`: `power-saver=low`, `balanced=auto`, `performance=auto`
- *Nota:* con il nuovo `power-saver-tuner.py`, `LIMIT_FREQ_POWER_SAVER=auto` ora significa `~2.31 GHz` (70% di `3301 MHz`), non più `1.10 GHz` (`nonlin`).

**Dati misurati a batteria (`epp=balance_power`, luminosità 35%, 2 rep su 6 punti + 3 rep su 4 finalisti):**
- *Lag EC batteria:* `bat_j` è affidabile su `idle`/`burst` (30 s, overhead extra-SoC `bat - PPT = 1.66 W`). Su `st`/`mt` brevi fa fede `RAPL` (+ `EstSys_J = rapl_J + 1.66 * dur_s`).

| Punto (Batteria, `balanced`) | `idle` RAPL / Bat | `burst` RAPL / `p95` (6-pt) | `st` RAPL (`EstSys`) / dur / `Tmax` | `mt` RAPL (`EstSys`) / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.10 GHz) | 1.24 / 6.65 W | 98.9 J / 46.4 ms | 63.4 J (82.1) / 11.25 s / 37.9 °C | 154.0 J (180.8) / 16.12 s / 40.4 °C |
| `1700MHz` | 1.20 / 6.90 W | 79.9 J / 30.5 ms | 46.1 J (58.6) / 7.54 s / 36.9 °C | 120.7 J (138.1) / 10.46 s / 41.2 °C |
| `2200MHz` (3-rep / 2-rep) | 1.05–1.20 W / 6.7–6.9 W | 53.6–79.9 J / 10.8–23.3 ms | 16.0 J / 2.60 s / 37.0 °C *(6-pt: 35.4 J / 5.82 s)* | **50.3 J** / 3.62 s / **42.4 °C** *(6-pt: 113.4 J / 127.0)* |
| `2500MHz` (3-rep) | 1.01 W / 6.11 W | 56.4 J / 10.1 ms | 15.1 J / 2.41 s / 36.9 °C | 51.2 J / 3.37 s / 43.8 °C |
| `2800MHz` (3-rep / 2-rep) | 1.06–1.23 W / 6.9–7.2 W | 55.4–74.1 J / 10.3–23.3 ms | 15.1 J / 2.40 s / 37.1 °C *(6-pt: 31.4 J / 4.90 s)* | 51.1 J / 3.27 s / **44.9 °C** *(6-pt: 116.7 J / 127.9)* |
| `base` (3.30 GHz, 3-rep / 2-rep) | 1.05–1.24 W / 6.4–7.3 W | 55.0–76.7 J / 10.4–23.1 ms | 15.0 J / 2.41 s / 37.0 °C *(6-pt: 30.9 J / 4.60 s)* | 52.4 J / 3.09 s / 46.9 °C *(6-pt: 123.6 J / 133.7)* |
| `boost` (5.13 GHz, 2-rep) | 1.20 / 6.61 W | 79.5 J / 22.1 ms | 31.5 J (37.8) / 3.78 s / 44.1 °C | 154.8 J (163.6) / 5.32 s / **73.2 °C** |

*(Nota: la corsa 2-rep e la 3-rep usano unità di lavoro calibrate separatamente; i valori `2-rep` e `3-rep` vanno confrontati entro la propria serie).*

**Dati misurati su AC (`epp=balance_performance`, 3 rep, 0 warning):**

| Punto (AC, `balanced`) | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `2200MHz` | 5.87 W | 192.0 J / 11.6 ms | 24.1 J / 2.55 s / 46.9 °C | 63.3 J / 3.58 s / 53.0 °C |
| `2500MHz` | 5.89 W | 195.9 J / 9.6 ms | 22.5 J / 2.26 s / 47.2 °C | 62.6 J / 3.20 s / 55.2 °C |
| `2800MHz` | 6.07 W | 194.6 J / 8.5 ms | 20.2 J / 2.00 s / 47.0 °C | **62.6 J / 2.86 s / 57.1 °C** |
| `base` (3.30 GHz) | 6.07 W | 197.7 J / 7.7 ms | **19.0 J / 1.70 s** / 47.5 °C | 65.9 J / 2.43 s / 62.1 °C |
| `boost` (5.13 GHz) | 6.14 W | 195.0 J / 7.5 ms | 24.3 J / 1.13 s / **65.9 °C** | 94.2 J / 1.86 s / **83.9 °C** |

**Isolamento GPU Radeon 780M (batteria, `power-saver`, `base`):** `gpu:auto` vs `gpu:low` → `idle` `1.19` vs `1.19 W` RAPL (`4.75` vs `4.69 W` PPT); `burst` `123.4` vs `122.1 J` RAPL (`202.3` vs `208.2 J` Bat). Nessun guadagno dal `low`.

**Opzioni neutre su cui scegliere (Laptop):**
- **`power-saver` CPU:**
  - `2200MHz` (o `auto` = `~2.31 GHz`): minima temperatura e ventola ferma anche sotto carico multi-core (`42.4 °C` bat / `53.0 °C` AC), minima energia `mt`, nessuna lentezza su `burst`, più lento in `st` su AC (`2.55` vs `1.70 s` di `base`).
  - `2500MHz` / `2800MHz`: intermedio.
  - `none` (`3.30 GHz`, con boost off da PPD): miglior `st` su AC (`19.0 J`), `mt` sale a `62.1 °C` su AC (`46.9 °C` batteria).
  - *(Sconsigliato `nonlin` / `1.10 GHz`: +44%..+150% energia, +190% tempo).*
- **`power-saver` Boost:** `keep` (lascia a PPD che mette `0`) oppure `yes` (forza `0`).
- **`power-saver` GPU:** `auto` (stesso consumo, zero rischio compositor/video) oppure `low` (forza clock minimi senza risparmi misurati).
- **`balanced` CPU + Boost:**
  - `2800MHz` + boost `yes` (off): su AC batte `2500MHz` su velocità e `st` a parità di energia `mt` (`62.6 J`, `57.1 °C`), su batteria identico a `base` in `st` e più fresco in `mt`.
  - `none` (`3.30 GHz`) + boost `yes` (off): privilegia reattività `st` su AC (`1.70 s`) accettando `62.1 °C` su `mt`.
  - `none` + boost `keep`/`no` (on): massima reattività single-thread (`1.13 s`), ma sotto carico `mt` su AC sale a `83.9 °C` (`94.2 J`).
- **`balanced` GPU:** `auto` (o `none` per non toccare).
- **`performance`:** `none` + `boost=no` (on) + `GPU=auto` (salvo volontà di porre un tetto termico).

---

### B. Minisforum UM690 Mini PC — Ryzen 9 6900HX + Radeon 680M (`configs/mini-pc.conf`)

**Configurazione attuale in [`configs/mini-pc.conf`](../configs/mini-pc.conf):**
- `LIMIT_FREQ`: `power-saver=1100000`, `balanced=2800000`, `performance=none`
- `DISABLE_BOOST`: `power-saver=yes`, `balanced=yes`, `performance=no`
- `GPU_PERF_LEVEL`: `power-saver=low`, `balanced=auto`, `performance=auto`

**Dati misurati (`balanced`, AC — serie completa 2-rep `11:19` e serie finalisti 3-rep `16:53`):**

| Punto | Serie | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.12 GHz) | 2-rep | 3.15 W | 174.9 J / 82.9 ms | 108.5 J / 22.46 s / 31.2 °C | 241.4 J / 28.91 s / 33.2 °C |
| `1700MHz` | 2-rep | 3.14 W | 168.4 J / 54.6 ms | 73.5 J / 14.79 s / 31.1 °C | 205.7 J / 18.80 s / 34.0 °C |
| `2200MHz` | 2-rep / 3-rep | 3.14 / 3.84 W | 146.5 / 160.9 J (43.3 ms) | 50.4 / 59.9 J (11.6 s) / 30 °C | **185.8 / 190.4 J** (14.8 s) / **34 °C** |
| `2800MHz` | 2-rep / 3-rep | 3.13 / 3.90 W | 143.3 / 162.7 J (34.1 ms) | 47.9 / 52.0 J (8.8 s) / 30–31 °C | 211.4 / 215.5 J (11.5 s) / 36.5–37.8 °C |
| `base` (3.30 GHz) | 2-rep / 3-rep | 3.14 / 3.88 W | 143.2 / 156.8 J (30.1 ms) | **44.0 / 48.4 J** (7.6 s) / 30–31 °C | 240.8 / 240.8 J (9.8–9.9 s) / 39.5–41.2 °C |
| `boost` (4.94 GHz) | 2-rep | 3.13 W | 142.2 J / 30.5 ms | 79.2 J / 5.46 s / 47.4 °C | 460.2 J / 7.82 s / **61.8 °C** |

**Isolamento GPU Radeon 680M (`power-saver`, `base`, 2+2 rep):**
- `gpu:auto`: `idle` `3.16–3.23 W`, `burst` `162.6–163.3 J` (`p95 66.4–67.0 ms`).
- `gpu:low`: `idle` `3.10–3.11 W`, `burst` **`110.8–110.9 J`** (`p95 67.1 ms`) → **`-32%` energia sui burst su 4/4 rep**.

**Opzioni neutre su cui scegliere (Mini PC):**
- **`power-saver` GPU:** **`low`** è chiaramente vantaggioso (`-32%` su burst).
- **`power-saver` CPU + Boost:**
  - `2200MHz` (o `auto` = `~2.31 GHz`): minimo `mt` (`190.4 J`, `34.0 °C`), `st` `59.9 J`.
  - `2800MHz`: compromesso più veloce in `st` (`52.0 J`), `+25 J` su `mt`.
  - *(Sconsigliato `1100000`/`nonlin`: spreca energia su `st`/`burst` ed è molto lento).*
- **`balanced` CPU + Boost:**
  - `2800MHz` + boost `yes` (off): `-10.5%` J su `mt` rispetto a `base`, `36.5 °C`, buona reattività `st`.
  - `none` (`3.30 GHz`) + boost `yes` (off): miglior `st` (`48.4 J`, `7.56 s`), `mt` `240.8 J` / `39.5 °C`.
  - `2200MHz` + boost `yes` (off): minimo assoluto `mt`, se usato soprattutto in parallelo/server.
  - `none` + boost `keep`/`no` (on): `st` `5.46 s`, ma `+80%` `st` e `+91%` `mt` (`61.8 °C`, ventola alta).
- **`performance`:** `none` + `boost=no` (on) + `GPU=auto`.

---

### C. Garuda Desktop — Ryzen 7 3700X + Radeon RX 9070 (`configs/desktop.conf`)

**Configurazione attuale in [`configs/desktop.conf`](../configs/desktop.conf):**
- `LIMIT_FREQ`: `power-saver=1760000`, `balanced=none`, `performance=none`
- `DISABLE_BOOST`: `power-saver=yes`, `balanced=yes`, `performance=no`
- `GPU_PERF_LEVEL`: `power-saver=low`, `balanced=auto`, `performance=auto`

**Dati misurati CPU (`balanced`, monitor fisso acceso, 2 rep, 0 warning):**

| Punto | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.76 GHz) | 22.86 W | 704.3 J / 39.4 ms | 247.8 J / 10.25 s / 42.4 °C | 543.1 J / 15.30 s / 46.1 °C |
| `2200MHz` | 22.85 W | 714.4 J / 31.0 ms | 203.2 J / 8.11 s / 43.4 °C | 468.1 J / 11.92 s / 48.0 °C |
| `2800MHz` | 22.46 W | 691.7 J / 24.6 ms | 159.7 J / 6.38 s / 44.0 °C | 398.6 J / 9.21 s / 50.2 °C |
| `3200MHz` | 22.51 W | 685.8 J / 21.5 ms | 157.3 J / 6.24 s / 44.6 °C | **372.3 J** / 7.99 s / 51.8 °C |
| `base` (3.60 GHz) | **22.53 W** | 703.4 J / **18.9 ms** | **129.2 J / 4.94 s** / 46.1 °C | 387.2 J / **7.12 s** / 55.5 °C |
| `boost` (4.43 GHz) | 24.68 W | 747.8 J / 17.3 ms | 143.1 J / 4.27 s / 57.1 °C | 549.5 J / 6.39 s / **71.6 °C** |

**Isolamento GPU RX 9070 (`power-saver`, `base`, 3+3 rep, 0 warning):**
- `gpu:auto`: `idle` `40.65–40.94 W`, `burst` `41.00–43.26 W` (`p95 22.8–23.2 ms`).
- `gpu:low`: `idle` **`33.00–33.03 W`**, `burst` **`33.00 W`** (`p95 22.9–23.7 ms`) → **`-7.7` a `-10.3 W` fissi** senza penalità.

**Opzioni neutre su cui scegliere (Desktop):**
- **`power-saver` GPU:** **`low`** (risparmio netto misurato su 6/6 rep).
- **`power-saver` CPU + Boost:**
  - `none` (`3.60 GHz`, boost off da PPD): miglior `st` (`129.2 J`), `idle` `22.5 W`, latenza burst `18.9 ms`. *(Il vecchio `1760000` peggiora `st` del +92% e `mt` del +40% senza risparmiare in idle).*
  - `3200MHz` (o `2800MHz`): risparmia `~15 J` (`-3.9%`) su `mt` ma costa `+28 J` (`+22%`) su `st`.
- **`balanced` CPU + Boost:**
  - `none` (`3.60 GHz`) + boost `yes` (off): ottimo complessivo vs boost (`-2.1 W` idle, `-10%` `st`, `-30%` `mt`, `55.5` vs `71.6 °C`).
  - `3200MHz` + boost `yes` (off): piccola riduzione su `mt` (`-3.9%`), peggiora `st` (`+22%`).
  - `none` + boost `keep`/`no` (on): massima reattività `st` (`4.27 s`), ma `idle` `+2.1 W` e `mt` `549.5 J` (`71.6 °C`).
- **`balanced` / `performance` GPU:** `auto` (oppure `none` se gestita esternamente da LACT/CoreCtrl, ricordando che `restore_all_defaults()` rispetta `none` solo se nessun profilo tocca la GPU).
- **`performance`:** `none` + `boost=no` (on) + `GPU=auto`.

---

## 4. Punto accessorio: `power-saver-tuner-resume.service`

- Sul **Laptop**, nel test alle `17:15` con `power-saver-tuner-resume.service` mascherata (`mask --runtime`), i valori prima della sospensione erano `boost=0 / 3301000 / auto` (perché `power-saver` era già attivo e `powerprofilesctl set` non ha emesso segnali D-Bus), mentre al risveglio alle `17:16` risultavano riapplicati (`boost=0 / 1100334 / low`) — probabilmente per un cambio profilo emesso da KDE PowerDevil/PPD sul D-Bus al risveglio.
- Su sistemi headless (es. **Mini PC**) o in casi in cui PPD non riemette `PropertiesChanged` al risveglio, il kernel può resettare `amdgpu` DPM o `scaling_max_freq`.
- **Opzioni per `resume.service`:**
  1. **Mantenerla abilitata** sui sistemi che usano sospensione/ibernazione (ora con lock `flock` condiviso e `Wants=`, senza race condition).
  2. **Disabilitarla/rimuoverla** su macchine che non sospendono o dopo verifica `journalctl -u power-saver-tuner.service` post-risveglio su ciascun host.

---

## 5. Template del report decisionale di ritorno

Compilare questo blocco nella sessione separata (sostituendo i segnaposto `<...>`) e incollarlo nella sessione principale:

```ini
# === DECISIONI FINALI POWER-SAVER-TUNER ===

[laptop] # configs/laptop.conf
LIMIT_FREQ_POWER_SAVER=<2200000 | 2500000 | 2800000 | auto | none | ...>
LIMIT_FREQ_BALANCED=<2800000 | 2500000 | none | ...>
LIMIT_FREQ_PERFORMANCE=<none | ...>
DISABLE_BOOST_POWER_SAVER=<keep | yes | no>
DISABLE_BOOST_BALANCED=<yes | no | keep>
DISABLE_BOOST_PERFORMANCE=<no | yes | keep>
GPU_PERF_LEVEL_POWER_SAVER=<auto | low | none>
GPU_PERF_LEVEL_BALANCED=<auto | none>
GPU_PERF_LEVEL_PERFORMANCE=<auto | none>
# opzionale: motivazione / priorità scelta

[mini-pc] # configs/mini-pc.conf
LIMIT_FREQ_POWER_SAVER=<2200000 | 2800000 | auto | none | ...>
LIMIT_FREQ_BALANCED=<2800000 | none | 2200000 | ...>
LIMIT_FREQ_PERFORMANCE=<none | ...>
DISABLE_BOOST_POWER_SAVER=<keep | yes | no>
DISABLE_BOOST_BALANCED=<yes | no | keep>
DISABLE_BOOST_PERFORMANCE=<no | yes | keep>
GPU_PERF_LEVEL_POWER_SAVER=<low | auto>
GPU_PERF_LEVEL_BALANCED=<auto | none>
GPU_PERF_LEVEL_PERFORMANCE=<auto | none>
# opzionale: motivazione / priorità scelta

[desktop] # configs/desktop.conf
LIMIT_FREQ_POWER_SAVER=<none | 3200000 | 2800000 | ...>
LIMIT_FREQ_BALANCED=<none | 3200000 | ...>
LIMIT_FREQ_PERFORMANCE=<none | ...>
DISABLE_BOOST_POWER_SAVER=<keep | yes | no>
DISABLE_BOOST_BALANCED=<yes | no | keep>
DISABLE_BOOST_PERFORMANCE=<no | yes | keep>
GPU_PERF_LEVEL_POWER_SAVER=<low | auto | none>
GPU_PERF_LEVEL_BALANCED=<auto | none>
GPU_PERF_LEVEL_PERFORMANCE=<auto | none>
# opzionale: motivazione / priorità scelta

[resume-service]
# KEEP_ALL | KEEP_LAPTOP_ONLY | REMOVE (con eventuale verifica journalctl)
ACTION=<...>
```

---

## 6. Riferimenti rapidi nel repository

- [`docs/benchmark-results.md`](./benchmark-results.md) — Tabelle complete di tutti i 15 run e dettagli sul lag EC batteria.
- [`docs/code-review.md`](./code-review.md) — Stato della codebase, audit C1–C9 e punti aperti (`deploy.sh`, test).
- [`analytics/dashboard.html`](../analytics/dashboard.html) — Dashboard interattiva (Pareto, GPU & Idle, Battery Lab `P_ext`, Compare & Diagnostics).
- [`configs/`](../configs/) — Preset attuali da aggiornare dopo la decisione.
