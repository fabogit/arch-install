# Risultati benchmark energetici (`power-saver-tuner`)

Raccolta completa delle campagne sperimentali eseguite su tre macchine AMD con [`benchmark.py`](../benchmark.py) e [`run-sweep.sh`](../run-sweep.sh). Tutti i dataset grezzi risiedono in [`analytics/runs/`](../analytics/runs/) e sono esplorabili nella dashboard interattiva [`analytics/dashboard.html`](../analytics/dashboard.html).

---

## 1. Metodologia e inventario dei dataset

### Perché carichi a lavoro fisso
Un campionamento di potenza a durata fissa (come quello di [`diagnose.py`](../diagnose.py)) premia sempre qualsiasi limite di frequenza più basso perché riduce i Watt istantanei ignorando il tempo di esecuzione. [`benchmark.py`](../benchmark.py) usa quindi carichi **a lavoro fisso** (`st`, `mt`) e **a cadenza fissa** (`burst`), riportando l'energia totale consumata in **Joule (J)** insieme a durata (`s`) o latenza 95° percentile (`p95_ms`):

- `idle`: finestra a riposo da 30 s (`W` medi).
- `burst`: chunk periodici a cadenza fissa (default 15 ms ogni 100 ms per 30 s) per simulare uso interattivo (`J`, `W`, `p95_ms`, slot mancati).
- `st`: lavoro fisso calibrato su 1 processo (`J`, `dur_s`, temperatura massima, frequenza picco core).
- `mt`: lavoro fisso calibrato su `N` processi paralleli (`N` = thread logici).

### Note sui sensori
- **APU (`7840U`, `6900HX`) vs dGPU (`RX 9070`):** su entrambe le APU il sensore `amdgpu` hwmon è etichettato `PPT` e misura l'intero socket SoC (CPU + iGPU). Sulla `RX 9070` misura invece la sola scheda grafica dedicata, indipendente da RAPL CPU.
- **Lag EC batteria sul Framework 13:** sui carichi brevi (`st`/`mt`, 2–16 s), il controller EC riporta `current_now` attraverso una media mobile lenta (~15–30 s), producendo valori `bat_j` fisicamente inferiori al solo RAPL (`52–59 J` contro `155 J` in `mt boost`). [`benchmark.py`](../benchmark.py) e [`analytics/dashboard.py`](../analytics/dashboard.py) scartano `bat_j` quando `bat_j < 0.98 * rapl_j`. Sulle finestre stazionarie da 30 s (`idle`/`burst`), il consumo fisso extra-SoC mediano (`bat - PPT`) è **`1.66 W`** (`1.14–2.58 W`), usato per stimare l'energia di sistema reale `EstSys_J = rapl_J + 1.66 * dur_s`.

### Inventario completo (`analytics/runs/`)

| File | Macchina | Modalità | Stato | Ripetizioni / Config | Note |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [`20261204-074818-Arch-ab.json`](../analytics/runs/20261204-074818-Arch-ab.json) | Laptop (7840U) | `ab` | AC | 3 rep (`power-saver`, `balanced`) | 0 warning |
| [`20261204-122612-Arch-cpu-sweep.json`](../analytics/runs/20261204-122612-Arch-cpu-sweep.json) | Laptop (7840U) | `sweep` | Batteria | 2 rep (`auto`: `nonlin..boost`) | 1 picco idle `base` (`1.63 W`); 14 run `bat_j` filtrati per lag EC |
| [`20261204-125511-Arch-gpu-sweep.json`](../analytics/runs/20261204-125511-Arch-gpu-sweep.json) | Laptop (7840U) | `sweep` | Batteria | 2 rep (`base` + GPU `auto,low`) | 0 warning |
| [`20261204-140543-Arch-cpu-sweep.json`](../analytics/runs/20261204-140543-Arch-cpu-sweep.json) | Laptop (7840U) | `sweep` | Batteria | 3 rep (`2200,2500,2800,base`) | 0 warning di varianza (17 run `bat_j` lag EC filtrati) |
| [`20261204-160819-Arch-cpu-sweep.json`](../analytics/runs/20261204-160819-Arch-cpu-sweep.json) | Laptop (7840U) | `sweep` | AC | 3 rep (`2200,2500,2800,base,boost`) | 0 warning |
| [`20261204-190020-Arch-cpu-sweep.json`](../analytics/runs/20261204-190020-Arch-cpu-sweep.json) | Laptop (7840U) | `sweep` | AC | 2 rep (`performance`: `base,3800,4200,4600,boost`; `st,mt`) | 0 warning |
| [`20261205-015940-Arch-cpu-sweep.json`](../analytics/runs/20261205-015940-Arch-cpu-sweep.json) | Laptop (7840U) | `sweep` | Batteria | 2 rep (`performance`: `base,3800,4200,4600,boost`; `st,mt`) | 20 run `bat_j` lag EC filtrati |
| [`20261204-111923-fabo-um690-cpu-sweep.json`](../analytics/runs/20261204-111923-fabo-um690-cpu-sweep.json) | Mini PC (6900HX) | `sweep` | AC | 2 rep (`auto`: `nonlin..boost`) | 0 warning |
| [`20261204-115035-fabo-um690-gpu-sweep.json`](../analytics/runs/20261204-115035-fabo-um690-gpu-sweep.json) | Mini PC (6900HX) | `sweep` | AC | 2 rep (`base` + GPU `auto,low`) | 0 warning |
| [`20261204-134804-fabo-um690-cpu-sweep.json`](../analytics/runs/20261204-134804-fabo-um690-cpu-sweep.json) | Mini PC (6900HX) | `sweep` | AC | 2 rep (`auto`: `nonlin..boost`) | 0 warning |
| [`20261204-141854-fabo-um690-gpu-sweep.json`](../analytics/runs/20261204-141854-fabo-um690-gpu-sweep.json) | Mini PC (6900HX) | `sweep` | AC | 2 rep (`base` + GPU `auto,low`) | 0 warning |
| [`20261204-165316-fabo-um690-cpu-sweep.json`](../analytics/runs/20261204-165316-fabo-um690-cpu-sweep.json) | Mini PC (6900HX) | `sweep` | AC | 3 rep (`2200,2800,base`) | 0 warning |
| [`20261204-184440-fabo-um690-cpu-sweep.json`](../analytics/runs/20261204-184440-fabo-um690-cpu-sweep.json) | Mini PC (6900HX) | `sweep` | AC | 2 rep (`performance`: `base,3800,4200,4600,boost`; `st,mt`) | `amdgpu` PPT anomalo a ~65 W `mt` (vedi sez. 3) |
| [`20261204-100009-garuda-ab.json`](../analytics/runs/20261204-100009-garuda-ab.json) | Desktop (3700X+9070) | `ab` | AC | 3 rep (`power-saver`, `balanced`) | Rep 3 `balanced` sporcata da risveglio schermo/background (`~45–54 W` GPU) |
| [`20261204-111933-garuda-cpu-sweep.json`](../analytics/runs/20261204-111933-garuda-cpu-sweep.json) | Desktop (3700X+9070) | `sweep` | AC | 2 rep (`nonlin,2200,2800,3200,base,boost`) | 0 warning, monitor stabile (~40–43 W GPU) |
| [`20261204-115205-garuda-gpu-sweep.json`](../analytics/runs/20261204-115205-garuda-gpu-sweep.json) | Desktop (3700X+9070) | `sweep` | AC | 3 rep (`base` + GPU `auto,low`) | 0 warning |
| [`20261204-143106-garuda-cpu-sweep.json`](../analytics/runs/20261204-143106-garuda-cpu-sweep.json) | Desktop (3700X+9070) | `sweep` | AC | 2 rep (`nonlin..boost`) | 12 warning di varianza idle (cambio stato display tra rep 1 e rep 2) |
| [`20261204-145918-garuda-gpu-sweep.json`](../analytics/runs/20261204-145918-garuda-gpu-sweep.json) | Desktop (3700X+9070) | `sweep` | AC | 3 rep (`base` + GPU `auto,low`) | 0 warning |
| [`20261204-184459-garuda-cpu-sweep.json`](../analytics/runs/20261204-184459-garuda-cpu-sweep.json) | Desktop (3700X+9070) | `sweep` | AC | 2 rep (`performance`: `base,3800,4000,4200,boost`; `st,mt`) | 0 warning |

> **Comportamento verificato di PPD 0.30:** in tutti i run `OFF` (solo PPD), `power-profiles-daemon` 0.30 gestisce già autonomamente `boost=0` in `power-saver` e `boost=1` in `balanced`/`performance`. L'intervento del tuner su `power-saver` riguarda quindi solo `scaling_max_freq` e `amdgpu` DPM, mentre su `balanced` l'impostazione `DISABLE_BOOST_BALANCED=yes` scavalca PPD.

### Integrazione con la Dashboard Interattiva

Tutti i 19 dataset sopra sono aggregati nella dashboard HTML autonoma [`analytics/dashboard.html`](../analytics/dashboard.html) (documentazione completa in [`analytics/README.md`](../analytics/README.md)), rigenerabile con `./analytics/dashboard.py`:
- **Fleet Summary:** sintesi comparativa tra `Arch`, `fabo-um690` e `garuda` (sweet spot EDP, differenza batteria/AC, guadagni GPU DPM).
- **Run Overview & Efficiency / Pareto:** frontiera di Pareto energia-tempo, curve per cap CPU e trade-off termico.
- **GPU & Idle:** confronto isolato `gpu:auto` vs `gpu:low` su idle e latenza `p50`/`p95` dei burst.
- **Battery Lab:** simulatore del consumo di piattaforma esterno (`P_ext`, con `1.66 W` misurati su Framework 13) per proiettare l'energia di sistema reale anche sui run brevi filtrati dal lag EC.
- **Compare & Diagnostics:** confronto multi-run tra host, strip plot delle ripetizioni, audit delle anomalie (lag EC, varianza idle, drift sysfs) ed esportazione CSV.

---

## 2. Framework Laptop 13 (Ryzen 7 7840U + Radeon 780M)

### Confronto iniziale A/B su AC ([`20261204-074818-Arch-ab.json`](../analytics/runs/20261204-074818-Arch-ab.json), 3 rep)

| Profilo | Carico | OFF (solo PPD) | ON (config attuale: PS `1.1 GHz`, Bal `2.5 GHz`) | Δ energia | Δ tempo/latenza |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `power-saver` | `idle` | 5.97 W | 6.07 W | +1.7% (nullo) | — |
| `power-saver` | `burst` | 247.4 J, p95 70.3 ms | 262.2 J, p95 90.9 ms | **+6.0%** | +29.3% |
| `power-saver` | `st` | 82.9 J, 7.80 s | 207.7 J, 22.62 s | **+150.5%** | +189.9% |
| `power-saver` | `mt` | 299.7 J, 10.96 s | 432.0 J, 31.48 s | **+44.2%** | +187.3% |
| `balanced` | `idle` | 6.16 W | 5.93 W | −3.7% (rumore) | — |
| `balanced` | `burst` | 270.7 J, p95 24.3 ms | 236.0 J, p95 40.2 ms | **−12.8%** | +65.9% |
| `balanced` | `st` | 111.0 J, 4.98 s | 98.2 J, 9.98 s | **−11.5%** | +100.4% |
| `balanced` | `mt` | 373.8 J, 8.97 s | 278.2 J, 14.04 s | **−25.6%** | +56.5% |

- Il cap a `1.10 GHz` (`lowest_nonlinear_freq`) in `power-saver` peggiora l'energia su ogni carico attivo fino al `+150.5%` e non porta alcun risparmio in `idle`.
- In `balanced` il taglio del boost e il cap riducono i consumi (`−11.5%` / `−25.6%`) e contengono la temperatura massima da `84–98 °C` a `50–64 °C`.

### Sweep completo a batteria — `epp=balance_power`, luminosità ~35% ([`20261204-122612-Arch-cpu-sweep.json`](../analytics/runs/20261204-122612-Arch-cpu-sweep.json), 2 rep)

| Punto (`balanced`) | `idle` RAPL / Bat | `burst` RAPL / `p95` | `st` RAPL (`EstSys_J`) / dur / `Tmax` | `mt` RAPL (`EstSys_J`) / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.10 GHz) | 1.24 / 6.65 W | 98.9 J / 46.4 ms | 63.4 J (82.1) / 11.25 s / 37.9 °C | 154.0 J (180.8) / 16.12 s / 40.4 °C |
| `1700MHz` | 1.20 / 6.90 W | 79.9 J / 30.5 ms | 46.1 J (58.6) / 7.54 s / 36.9 °C | 120.7 J (138.1) / 10.46 s / 41.2 °C |
| `2200MHz` | 1.20 / 6.86 W | 79.9 J / 23.3 ms | 35.4 J (45.1) / 5.82 s / 36.3 °C | **113.4 J (127.0)** / 8.16 s / 43.7 °C |
| `2800MHz` | 1.23 / 7.15 W | **74.1 J** / 23.3 ms | **31.4 J (39.6)** / 4.90 s / 36.3 °C | **116.7 J (127.9)** / 6.74 s / 48.9 °C |
| `base` (3.30 GHz) | 1.24* / 7.30 W | 76.7 J / 23.1 ms | **30.9 J (38.5)** / 4.60 s / 36.8 °C | 123.6 J (133.7) / 6.01 s / 54.3 °C |
| `boost` (5.13 GHz) | 1.20 / 6.61 W | 79.5 J / 22.1 ms | 31.5 J (37.8) / 3.78 s / 44.1 °C | 154.8 J (163.6) / 5.32 s / **73.2 °C** |

*\* In rep 1 di `base` idle si è verificato un picco isolato a `1.63 W` (rep 2: `1.24 W`).*

### Sweep mirato a batteria — 3 rep ([`20261204-140543-Arch-cpu-sweep.json`](../analytics/runs/20261204-140543-Arch-cpu-sweep.json))

| Punto | `idle` RAPL / Bat | `burst` RAPL / Bat / `p95` | `st` RAPL / dur / `Tmax` / `pk` | `mt` RAPL / dur / `Tmax` / `pk` |
| :--- | :--- | :--- | :--- | :--- |
| `2200MHz` | 1.05 / 6.68 W | 53.6 J / 197.3 J / 10.8 ms | 16.0 J / 2.60 s / 37.0 °C / 2023 MHz | **50.3 J** / 3.62 s / 42.4 °C / 2166 MHz |
| `2500MHz` | 1.01 / 6.11 W | 56.4 J / 183.9 J / 10.1 ms | 15.1 J / 2.41 s / 36.9 °C / 2096 MHz | 51.2 J / 3.37 s / 43.8 °C / 2220 MHz |
| `2800MHz` | 1.06 / 6.87 W | 55.4 J / 184.1 J / 10.3 ms | 15.1 J / 2.40 s / 37.1 °C / 2096 MHz | 51.1 J / 3.27 s / 44.9 °C / 2454 MHz |
| `base` | 1.05 / 6.38 W | 55.0 J / 180.3 J / 10.4 ms | 15.0 J / 2.41 s / 37.0 °C / 2096 MHz | 52.4 J / 3.09 s / 46.9 °C / 2514 MHz |

A batteria (`epp=balance_power`), lo scheduler limita già `st` intorno a `~2.1 GHz`: `2500MHz`, `2800MHz` e `base` risultano indistinguibili su `st`.

### Sweep mirato su AC — `epp=balance_performance`, 3 rep ([`20261204-160819-Arch-cpu-sweep.json`](../analytics/runs/20261204-160819-Arch-cpu-sweep.json), 0 warning)

| Punto | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` / `pk` | `mt` RAPL / dur / `Tmax` / `pk` |
| :--- | :--- | :--- | :--- | :--- |
| `2200MHz` | 5.87 W | 192.0 J / 11.6 ms | 24.1 J / 2.55 s / 46.9 °C / 2028 MHz | 63.3 J / 3.58 s / 53.0 °C / 2133 MHz |
| `2500MHz` | 5.89 W | 195.9 J / 9.6 ms | 22.5 J / 2.26 s / 47.2 °C / 2470 MHz | 62.6 J / 3.20 s / 55.2 °C / 2475 MHz |
| **`2800MHz`** | 6.07 W | 194.6 J / 8.5 ms | **20.2 J** / 2.00 s / **47.0 °C** / 2461 MHz | **62.6 J** / **2.86 s** / **57.1 °C** / 2482 MHz |
| `base` | 6.07 W | 197.7 J / 7.7 ms | **19.0 J** / 1.70 s / 47.5 °C / 2652 MHz | 65.9 J / 2.43 s / 62.1 °C / 2793 MHz |
| `boost` | 6.14 W | 195.0 J / 7.5 ms | 24.3 J / 1.13 s / 65.9 °C / 3852 MHz | 94.2 J / 1.86 s / **83.9 °C** / 3521 MHz |

Con `epp=balance_performance` su AC, `2800MHz` domina `2500MHz`: stessa energia `mt` (`62.6 J`), `-11%` tempo `mt` (`2.86` vs `3.20 s`), `-10%` energia `st` (`20.2` vs `22.5 J`), contenendo `Tmax` a `57.1 °C` contro gli `83.9 °C` (`94.2 J`) del boost.

### Sweep fascia boost (`performance`, `st,mt`, 2 rep) — AC ([`20261204-190020`](../analytics/runs/20261204-190020-Arch-cpu-sweep.json)) e Batteria ([`20261205-015940`](../analytics/runs/20261205-015940-Arch-cpu-sweep.json))

| Punto | AC `st` RAPL / dur / `Tmax` / `pk` | AC `mt` RAPL / dur / `Tmax` / `pk` | Batteria `st` RAPL / dur / `Tmax` / `pk` | Batteria `mt` RAPL / dur / `Tmax` / `pk` |
| :--- | :--- | :--- | :--- | :--- |
| `base` (3.30 GHz) | 19.3 J / 1.72 s / 50.1 °C / 3269 MHz | 67.3 J / 2.45 s / 64.6 °C / 3244 MHz | 12.9 J / 1.73 s / 29.8 °C / 3268 MHz | 57.8 J / 2.42 s / 42.9 °C / 3258 MHz |
| `3800MHz` | **17.4 J** / 1.47 s / 52.6 °C / 3792 MHz | 76.3 J / 2.11 s / 72.9 °C / 3778 MHz | **12.0 J** / 1.47 s / 32.4 °C / 3792 MHz | 65.8 J / 2.12 s / 49.9 °C / 3746 MHz |
| `4200MHz` | 18.2 J / 1.37 s / 55.8 °C / 4191 MHz | 92.7 J / 1.92 s / 84.6 °C / 4163 MHz | 12.6 J / 1.36 s / 35.1 °C / 4192 MHz | 77.6 J / 1.96 s / 58.1 °C / 4130 MHz |
| **`4600MHz`** | **19.5 J** / **1.23 s** / **60.9 °C** / 4590 MHz | 97.5 J / **1.86 s** / 88.5 °C / 4459 MHz | 13.2 J / 1.27 s / 37.7 °C / 4466 MHz | 81.9 J / 1.89 s / 61.6 °C / 4208 MHz |
| `boost` (5.13 GHz) | 25.1 J (+30.2%) / 1.14 s / 72.3 °C / 4908 MHz | 97.7 J (+45.3%) / 1.88 s / 89.8 °C / 4715 MHz | 13.2 J / 1.25 s / 38.7 °C / 4467 MHz | 82.0 J / 1.92 s / 61.7 °C / 4383 MHz |

Su AC il vero ginocchio `performance` è **`4600MHz`**: elimina il cliff di tensione tra `4.6` e `5.1 GHz` (`-22.3%` energia `st` e `-11.4 °C` rispetto a `boost`, perdendo solo `7.9%` di durata `st` e migliorando `mt` di `0.02 s`), mentre a batteria l'EC limita comunque ST a ~`4.47 GHz`.

### Isolamento GPU 780M ([`20261204-125511-Arch-gpu-sweep.json`](../analytics/runs/20261204-125511-Arch-gpu-sweep.json), batteria, 2 rep)

| Condizione (`power-saver`, `base`) | `idle` RAPL / PPT / Bat | `burst` RAPL / Bat / `p95` |
| :--- | :--- | :--- |
| `gpu:auto` | 1.19 W / 4.75 W / 6.46 W | 123.4 J / 202.3 J / 63.6 ms |
| `gpu:low` | 1.19 W / 4.69 W / 6.15 W | 122.1 J / 208.2 J / 63.7 ms |

Nessun beneficio energetico misurabile dal forcing `GPU=low` su Radeon 780M.

---

## 3. Minisforum UM690 Mini PC (Ryzen 9 6900HX + Radeon 680M)

### Sweep CPU completo — 2 rep + replica ([`20261204-111923`](../analytics/runs/20261204-111923-fabo-um690-cpu-sweep.json) e [`20261204-134804`](../analytics/runs/20261204-134804-fabo-um690-cpu-sweep.json))

Valori della prima corsa (`20261204-111923`; la replica delle 13:48 conferma gli stessi rapporti entro ~1–3%):

| Punto (`balanced`) | `idle` RAPL / PPT | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.12 GHz) | 3.15 / 3.93 W | 174.9 J / 82.9 ms | 108.5 J / 22.46 s / 31.2 °C | 241.4 J / 28.91 s / 33.2 °C |
| `1700MHz` | 3.14 / 4.01 W | 168.4 J / 54.6 ms | 73.5 J / 14.79 s / 31.1 °C | 205.7 J / 18.80 s / 34.0 °C |
| `2200MHz` | 3.14 / 3.99 W | 146.5 J / 43.4 ms | 50.4 J / 11.66 s / 30.4 °C | **185.8 J** / 14.83 s / **34.8 °C** |
| `2800MHz` | 3.13 / 4.02 W | 143.3 J / 34.2 ms | 47.9 J / 8.82 s / 31.1 °C | 211.4 J / 11.54 s / 37.8 °C |
| `base` (3.30 GHz) | 3.14 / 3.89 W | 143.2 J / 30.6 ms | **44.0 J** / 7.58 s / 31.4 °C | 240.8 J / 9.90 s / 41.2 °C |
| `boost` (4.94 GHz) | 3.13 / 3.86 W | 142.2 J / 30.5 ms | 79.2 J / 5.46 s / 47.4 °C | 460.2 J / 7.82 s / **61.8 °C** |

### Sweep CPU mirato finalisti — 3 rep ([`20261204-165316-fabo-um690-cpu-sweep.json`](../analytics/runs/20261204-165316-fabo-um690-cpu-sweep.json), 0 warning)

| Punto | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` / `pk` | `mt` RAPL / dur / `Tmax` / `pk` |
| :--- | :--- | :--- | :--- | :--- |
| `2200MHz` | 3.84 W | 160.9 J / 43.3 ms | 59.9 J / 11.60 s / 30.1 °C / 2108 MHz | **190.4 J** / 14.87 s / **34.0 °C** / 2122 MHz |
| `2800MHz` | 3.90 W | 162.7 J / 34.1 ms | 52.0 J / 8.87 s / 29.6 °C / 2653 MHz | 215.5 J / 11.53 s / 36.5 °C / 2695 MHz |
| `base` | 3.88 W | 156.8 J / 30.1 ms | **48.4 J** / 7.56 s / 29.8 °C / 3044 MHz | 240.8 J / 9.82 s / 39.5 °C / 3086 MHz |

### Sweep fascia boost — `performance`, `st,mt`, 2 rep ([`20261204-184440-fabo-um690-cpu-sweep.json`](../analytics/runs/20261204-184440-fabo-um690-cpu-sweep.json))

| Punto | `st` RAPL / dur / `Tmax` / `pk` | `mt` RAPL / dur / `Tmax` / `pk` |
| :--- | :--- | :--- |
| `base` (3.30 GHz) | 47.7 J / 7.62 s / 33.0 °C / 3263 MHz | 239.9 J / 9.92 s / 41.8 °C / 3256 MHz |
| `3800MHz` | **42.5 J** / 6.56 s / 35.1 °C / 3767 MHz | 299.4 J / 8.58 s / 47.7 °C / 3760 MHz |
| `4200MHz` | 53.0 J / 5.88 s / 38.8 °C / 4191 MHz | 415.0 J / 7.72 s / 57.1 °C / 4145 MHz |
| **`4600MHz`** | **58.6 J** / **5.39 s** / 43.3 °C / 4567 MHz | 487.0 J / **7.55 s** / 63.6 °C / 4304 MHz |
| `boost` (4.94 GHz) | 87.6 J (+83.7%) / 5.14 s / 51.9 °C / 4907 MHz | 485.4 J (+102.3%) / 7.51 s / 64.4 °C / 4410 MHz |

*Nota sensore Rembrandt:* in `mt` a ~`64.6 W` RAPL (`4600MHz` e `boost`), il nodo `amdgpu` `power1_input` (`PPT`) ha riportato letture erratiche (`18.51–39.75 W`), mentre RAPL è rimasto costante (`64.39–64.67 W`).

### Isolamento GPU 680M ([`20261204-115035`](../analytics/runs/20261204-115035-fabo-um690-gpu-sweep.json) e [`20261204-141854`](../analytics/runs/20261204-141854-fabo-um690-gpu-sweep.json), 2+2 rep)

| Corsa | `gpu:auto` `idle` / `burst` / `p95` | `gpu:low` `idle` / `burst` / `p95` | Δ `burst` |
| :--- | :--- | :--- | :--- |
| Run 1 (`11:50`) | 3.16 W / 163.3 J / 66.4 ms | 3.11 W / **110.9 J** / 67.1 ms | **−32.1%** |
| Run 2 (`14:18`) | 3.23 W / 162.6 J / 67.0 ms | 3.10 W / **110.8 J** / 67.1 ms | **−31.9%** |

Su Rembrandt (6900HX + 680M) forzare `GPU=low` in `power-saver` abbatte di circa un terzo i consumi sui burst intermittenti su 4/4 ripetizioni senza penalizzare la latenza.

---

## 4. Garuda Desktop (Ryzen 7 3700X + Radeon RX 9070)

### Confronto iniziale A/B ([`20261204-100009-garuda-ab.json`](../analytics/runs/20261204-100009-garuda-ab.json), 3 rep)
- In `power-saver`: il cap CPU a `1.76 GHz` lascia invariato l'idle CPU (`15.99` vs `15.91 W`) e aumenta l'energia CPU del `+95.3%` su `st` e `+35.0%` su `mt`. `GPU=low` porta il consumo RX 9070 da `28.0` a `25.1 W` (a monitor fermo/spento; nella corsa a monitor attivo scende fino a `-7` / `-10 W`).
- In `balanced`: lo spegnimento del boost riduce `mt` del `−27.7%` J (`489.1` vs `676.6 J`) a fronte di `+11.5%` durata (`8.70` vs `7.81 s`) e `Tmax` inferiore di ~`16 °C`.

### Sweep CPU completo — 2 rep, monitor attivo stabile ([`20261204-111933-garuda-cpu-sweep.json`](../analytics/runs/20261204-111933-garuda-cpu-sweep.json), 0 warning)

| Punto (`balanced`) | `idle` RAPL / GPU | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.76 GHz) | 22.86 / 40.47 W | 704.3 J / 39.4 ms | 247.8 J / 10.25 s / 42.4 °C | 543.1 J / 15.30 s / 46.1 °C |
| `2200MHz` | 22.85 / 42.87 W | 714.4 J / 31.0 ms | 203.2 J / 8.11 s / 43.4 °C | 468.1 J / 11.92 s / 48.0 °C |
| `2800MHz` | 22.46 / 42.23 W | 691.7 J / 24.6 ms | 159.7 J / 6.38 s / 44.0 °C | 398.6 J / 9.21 s / 50.2 °C |
| `3200MHz` | 22.51 / 42.35 W | 685.8 J / 21.5 ms | 157.3 J / 6.24 s / 44.6 °C | **372.3 J** / 7.99 s / 51.8 °C |
| **`base` (3.60 GHz)** | **22.53** / 40.94 W | 703.4 J / **18.9 ms** | **129.2 J** / **4.94 s** / 46.1 °C | **387.2 J** / **7.12 s** / 55.5 °C |
| `boost` (4.43 GHz) | 24.68 / 39.60 W | 747.8 J / 17.3 ms | 143.1 J / 4.27 s / 57.1 °C | 549.5 J / 6.39 s / **71.6 °C** |

*(La replica [`20261204-143106-garuda-cpu-sweep.json`](../analytics/runs/20261204-143106-garuda-cpu-sweep.json) presenta 12 warning per variazione di stato del display tra rep 1 e rep 2, ma conferma gli stessi rapporti relativi: `base` batte tutti i cap inferiori su `st` e risparmia ~`74 J` su `mt` rispetto a `boost`.)*

### Isolamento GPU RX 9070 ([`20261204-115205`](../analytics/runs/20261204-115205-garuda-gpu-sweep.json) e [`20261204-145918`](../analytics/runs/20261204-145918-garuda-gpu-sweep.json), 3+3 rep, 0 warning)

| Corsa | `gpu:auto` `idle` / `burst` (GPU W) | `gpu:low` `idle` / `burst` (GPU W) | Risparmio GPU |
| :--- | :--- | :--- | :--- |
| `Run 1 (`11:52`)` | 40.65 W / 43.26 W (`p95 23.2 ms`) | **33.00 W / 33.00 W** (`p95 23.7 ms`) | **−7.65 W idle / −10.26 W burst** |
| `Run 2 (`14:59`)` | 40.94 W / 41.00 W (`p95 22.8 ms`) | **33.03 W / 33.00 W** (`p95 22.9 ms`) | **−7.91 W idle / −8.00 W burst** |

### Sweep fascia boost — `performance`, `st,mt`, 2 rep ([`20261204-184459-garuda-cpu-sweep.json`](../analytics/runs/20261204-184459-garuda-cpu-sweep.json), 0 warning)

| Punto | `st` RAPL / dur / `Tmax` / `pk` | `mt` RAPL / dur / `Tmax` / `pk` |
| :--- | :--- | :--- |
| `base` (3.60 GHz) | 145.7 J / 6.15 s / 37.1 °C / 3575 MHz | 465.0 J / 8.80 s / 47.0 °C / 3576 MHz |
| `3800MHz` | 143.5 J / 5.88 s / 38.6 °C / 3771 MHz | 529.1 J / 8.23 s / 53.1 °C / 3774 MHz |
| `4000MHz` | 143.2 J / 5.49 s / 41.4 °C / 3974 MHz | 631.8 J / 7.88 s / 61.0 °C / 3975 MHz |
| **`4200MHz`** | **142.1 J** / **5.22 s** / **44.2 °C** / 4172 MHz | 675.6 J / **7.74 s** / 64.6 °C / 4054 MHz |
| `boost` (4.40 GHz) | 166.3 J (+14.1%) / 5.00 s / 53.1 °C / 4347 MHz | 682.5 J (+46.8%) / 7.80 s / 64.4 °C / 4087 MHz |

Sul 3700X, `4200MHz` supera `boost` su durata `mt` (`7.74` vs `7.80 s`) e taglia l'energia `st` del `−14.6%` (`142.1` vs `166.3 J`, `−8.9 °C`).

---

## 5. Test sospensione / resume e decisione `resume.service`

1. **Laptop (`15:58`, `systemctl stop power-saver-tuner-resume.service`):** `Type=oneshot` su `WantedBy=suspend.target` è comunque partita al risveglio (`journalctl`: applicazione di `power-saver` alle `15:58:50–51`).
2. **Laptop (`17:15`, `systemctl mask --runtime power-saver-tuner-resume.service`):**
   - Prima della sospensione (`powerprofilesctl set power-saver` con profilo già su `power-saver`): `policy0/boost=0`, `scaling_max_freq=3301000`, `gpu=auto` (PPD non ha emesso `PropertiesChanged` su un profilo già attivo).
   - Al risveglio alle `17:16:00` (con `resume.service` mascherata): `boost=0`, `scaling_max_freq=1100334`, `gpu=low` (evento D-Bus gestito dal demone principale su KDE).
3. **Mini PC (`mini-pc`) e Desktop (`garuda`) via [`test-resume-remote.sh`](../test-resume-remote.sh):** test S3 (`rtcwake -m mem -s 15`) con `power-saver-tuner-resume.service` runtime-masked ha confermato che `amd-pstate-epp` e `amdgpu` preservano nativamente `policy_boost=0`, `scaling_max_freq` e `amdgpu_dpm=low` senza segnali D-Bus né drift.
4. **Decisione applicata:** rimossa `power-saver-tuner-resume.service` dal repository. *(Nota tecnica: le verifiche coprono S3 `mem`; in caso di futuro utilizzo di S4/ibernazione cold-boot su sistemi headless sarà necessario riaggiungere una unit o un listener D-Bus `PrepareForSleep` in [`power-saver-tuner.py`](../power-saver-tuner.py).)*

---

## 6. Preset finali calibrati (`configs/*.conf`)

| Sistema (`config`) | Profilo | `LIMIT_FREQ_*` | `DISABLE_BOOST_*` | `GPU_PERF_LEVEL_*` | Motivazione sperimentale sintetica |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Framework 13** ([`laptop.conf`](../configs/laptop.conf)) | `power-saver` | `2200000` | `yes` | `none` | Minimo termico/energetico `mt` (`42.4 °C`), 780M `low` a guadagno 0% |
| **Framework 13** ([`laptop.conf`](../configs/laptop.conf)) | `balanced` | `2800000` | `yes` | `none` | Domina `2500MHz` su AC (`-11%` tempo `mt`, `-10%` J `st`, `57.1 °C`) |
| **Framework 13** ([`laptop.conf`](../configs/laptop.conf)) | `performance` | `4600000` | `no` | `none` | Taglia il cliff ST `4.6→5.1 GHz` (`-22.3%` J, `-11.4 °C`) mantenendo reattività ST |
| **UM690** ([`mini-pc.conf`](../configs/mini-pc.conf)) | `power-saver` | `2200000` | `yes` | `low` | Minimo `mt` (`190.4 J`, `34.0 °C`) + GPU `low` (`-32%` burst) |
| **UM690** ([`mini-pc.conf`](../configs/mini-pc.conf)) | `balanced` | `2800000` | `yes` | `auto` | Compromesso ST/MT (`-10.5%` J `mt` rispetto a `base`, `36.5 °C`) |
| **UM690** ([`mini-pc.conf`](../configs/mini-pc.conf)) | `performance` | `4600000` | `no` | `auto` | Taglia il cliff ST `4.6→4.9 GHz` (`-33%` J vs boost, stessa velocità `mt`) |
| **Desktop** ([`desktop.conf`](../configs/desktop.conf)) | `power-saver` | `3200000` | `yes` | `low` | Distingue `power-saver` con minimo `mt` (`372.3 J`) + `~8–10 W` risparmiati su RX 9070 |
| **Desktop** ([`desktop.conf`](../configs/desktop.conf)) | `balanced` | `none` | `yes` | `auto` | Risolve a `base` (`3.60 GHz` con `boost=0`: `-2.1 W` idle, `-30%` J `mt` vs boost) |
| **Desktop** ([`desktop.conf`](../configs/desktop.conf)) | `performance` | `4200000` | `no` | `auto` | Batte `boost` su `mt` (`7.74` vs `7.80 s`) e riduce `st` del `-14.6%` (`-8.9 °C`) |
