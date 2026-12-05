# Analisi tecnica e stato di `power-saver-tuner`

**Ambito esaminato:** [`power-saver-tuner.py`](../power-saver-tuner.py), [`diagnose.py`](../diagnose.py), [`deploy.sh`](../deploy.sh), unit systemd ([`power-saver-tuner.service`](../power-saver-tuner.service)), preset in [`configs/`](../configs/) e documentazione.

**Comportamento verificato su piattaforma target (kernel 7.3.6, `amd-pstate-epp`, `power-profiles-daemon` 0.30):**
- `power-profiles-daemon` 0.30 gestisce direttamente `scaling_governor`, `energy_performance_preference`, `scaling_min_freq` (`amd_pstate_lowest_nonlinear_freq` in `balanced`/`performance`, `cpuinfo_min_freq` in `power-saver`) e il `boost` per singola policy (`0` in `power-saver`, `1` in `balanced`/`performance`). Non gestisce `scaling_max_freq` né `power_dpm_force_performance_level` di `amdgpu`.
- Quando il `boost` di una policy è `0`, `cpuinfo_max_freq` scende alla frequenza nominale base (es. `3301000` kHz sul Ryzen 7 7840U anziché `5134889` kHz); `amd_pstate_max_freq` mantiene invece il tetto turbo reale.

---

## 1. Quadro sintetico delle criticità

| ID | Area | Stato | Esito |
| :--- | :--- | :--- | :--- |
| **C1** | Parsing config fail-open e unità ambigue | **Risolto** | Modello tipizzato (`dataclasses`/`Enum`), validazione fail-closed in `load_config()`, supporto unità (`GHz`/`MHz`/`kHz`), rifiuto di interi `< 100000` ambigui |
| **C2** | `restore_all_defaults()` incoerente e dannoso su disconnect | **Risolto** | Non tocca più `scaling_governor`/EPP, ripristina GPU solo se gestita dalla config, non resetta al massimo su caduta D-Bus |
| **C3** | Stato GPU `manual` persistente tra profili | **Risolto** | Modello dichiarativo: esce da `manual` verso `auto` quando un profilo non usa maschere; rifiuta config contraddittorie al caricamento |
| **C4** | Competizione con PPD 0.30 (`ensure_epp_governors`) | **Risolto** | Rimossa `ensure_epp_governors()`; aggiunta policy `auto`/`keep` per delegare il boost a PPD dove desiderato |
| **C5** | Dipendenza implicita `cpuinfo_max_freq` dallo stato boost | **Risolto** | Ordine esplicito boost → frequenza; `ratio:` calcolato su `amd_pstate_max_freq`; `auto` in `power-saver` sganciato da `lowest_nonlinear_freq` |
| **C6** | Riconnessione D-Bus ridondante e parsing fragile | **Risolto** | Rimosso loop di riconnessione in favore di `Restart=always` di systemd; `busctl --json=short` con timeout |
| **C7** | Race condition, signal handler non sicuri, mancanza reload | **Risolto** | Lock `flock` condiviso in `/run/power-saver-tuner/`, shutdown sincrono su loop principale via `select`, reload `SIGHUP` (`ExecReload=`) |
| **C8** | Metodologia di misura in `diagnose.py` | **Risolto** | Aggiunti [`benchmark.py`](../benchmark.py), [`run-sweep.sh`](../run-sweep.sh) e [`analytics/dashboard.py`](../analytics/dashboard.py); risultati in [`benchmark-results.md`](./benchmark-results.md) |
| **C9** | `deploy.sh`: nessuna guardia hardware e restart pre-verifica | **Risolto** | Guardia CPU (`/7840U/`, `/3700X/`, `/6900HX/`, override `--force-host`), SHA-256 + `--validate-config` prima del restart, verifica salute post-restart (`SubState=running`, `NRestarts=0`), pulizia unit `resume` legacy |
| **—** | Calibrazione `configs/*.conf` e decisione `resume.service` | **Risolto** | Preset calibrati per i 3 host + [`configs/example.conf`](../configs/example.conf); rimossa `power-saver-tuner-resume.service` dopo test S3; unit migrata a `WantedBy=power-profiles-daemon.service` con `PrivateTmp=yes` |

---

## 2. Dettaglio delle criticità risolte nel demone (`power-saver-tuner.py`)

### C1. Configurazione fail-open e rischi silenziosi
Nella versione originale, valori malformati in `/etc/power-saver-tuner.conf` (`ratio:` fuori range, interi non validi, refusi su `DISABLE_BOOST_*` come `yse`) ricadevano silenziosamente su "nessun limite" o "boost acceso", e un valore espresso in MHz (`2800`) veniva clampato a `cpuinfo_min_freq` (~`419 MHz`).
- **Soluzione adottata:** `load_config()` valida l'intero file al caricamento tramite dataclass immutabili (`TunerConfig`, `ProfileConfig`, `FreqLimit`) e solleva `ConfigError` su righe malformate, chiavi sconosciute, valori non riconosciuti, maschere GPU non valide, config GPU contraddittorie (`GPU_PERF_LEVEL=low` + `GPU_SCLK_LIMIT=...`), o numeri nudi `< 100000` (prevenendo errori MHz/kHz). Accettate unità esplicite (`2.8GHz`, `2800MHz`, `2800000`) e nuova modalità `nonlin`.

### C2. Ripristino incoerente alla chiusura
`restore_all_defaults()` chiamava `ensure_epp_governors()` con `profile=None` (forzando `powersave` anche quando PPD era in `performance`), forzava la GPU su `auto` anche se la config aveva `GPU_PERF_LEVEL=none` su tutti i profili, e veniva invocata anche su perdita temporanea del canale D-Bus causando picchi di consumo durante profili di risparmio.
- **Soluzione adottata:** `restore_all_defaults()` ripristina il boost solo se qualche profilo lo disabilita, riporta `scaling_max_freq` al massimo post-boost, e tocca `power_dpm_force_performance_level` **solo** se `TunerConfig.manages_gpu()` è vero. I profili governor/EPP di PPD non vengono mai alterati.

### C3. Stato GPU `manual` persistente e contraddizioni
Se un profilo impostava `GPU_SCLK_LIMIT_*` / `GPU_MCLK_LIMIT_*` (portando `power_dpm_force_performance_level` a `manual`) e il profilo successivo aveva `GPU_PERF_LEVEL=none` senza maschere, la GPU restava bloccata in `manual` con le maschere precedenti.
- **Soluzione adottata:** stato GPU dichiarativo per profilo. Il demone traccia le schede portate in `manual` (e verifica il valore sysfs se la config gestisce la GPU altrove), riportandole ad `auto` al cambio verso un profilo privo di maschere.

### C4. Sovrapposizione con `power-profiles-daemon` 0.30
`ensure_epp_governors()` scriveva `scaling_governor=powersave` in competizione con PPD 0.30, rischiando di resettare la preferenza EPP in cache. Inoltre PPD 0.30 gestisce già il boost per policy (`0` in `power-saver`, `1` in `balanced`/`performance`), rendendo `DISABLE_BOOST_POWER_SAVER=yes` ridondante mentre `DISABLE_BOOST_BALANCED=yes` sovrascrive esplicitamente la scelta di PPD.
- **Soluzione adottata:** rimossa `ensure_epp_governors()`. Il boost globale `/sys/devices/system/cpu/cpufreq/boost` viene mantenuto a `1` solo quando esistono nodi per-policy `boost` e il profilo richiede un override esplicito (`yes`/`no`), evitando errori `-EINVAL` al cambio profilo di PPD; aggiunto il valore `keep` (o `auto`) per `DISABLE_BOOST_*` quando si vuole lasciare la decisione a PPD.

### C5. Ordine boost/frequenza e semantica `auto` / `ratio:`
Con `boost=0`, `cpuinfo_max_freq` scende alla frequenza nominale, rendendo dipendenti dall'ordine di esecuzione sia `ratio:` sia i fallback e il limite `none`. Inoltre i test empirici in [`benchmark-results.md`](./benchmark-results.md) mostrano che il vecchio default `auto` in `power-saver` (`amd_pstate_lowest_nonlinear_freq`, ~`1.10 GHz` su APU, `1.76 GHz` su 3700X) aumenta il consumo energetico totale dal `+35%` al `+150%` sotto carico senza ridurre i consumi in idle.
- **Soluzione adottata:**
  - Applicazione ordinata in due fasi vincolate: **1) boost**, **2) lettura bounds + frequenza**, **3) GPU**.
  - `ratio:` calcolato su `amd_pstate_max_freq` (tetto turbo reale) con fallback a `cpuinfo_max_freq`, poi clampato al tetto effettivo post-boost.
  - `auto` in `power-saver` punta a `~70%` di `acpi_cppc/nominal_freq` (mantenendo `nonlin` come keyword esplicita se richiesta); `auto` in `balanced` punta a `nominal_freq`.
  - Rimossi `get_nominal_freq()` (inutilizzata) e il ramo `base_frequency` (specifico Intel).

### C6 e C7. Resilienza D-Bus, segnali, concorrenza e scritture idempotenti
- **D-Bus e supervisione:** rimosso il loop di respawn + `restore_all_defaults()` in `run_daemon()`. `gdbus monitor` gestisce già la riconnessione di PPD; se `gdbus` termina per errore di bus, il demone esce con codice `1` delegando il restart a systemd (`Restart=always`). `get_current_profile()` usa `busctl --json=short` con `timeout=10` (fallback regex se necessario) e `stderr` di `gdbus` è indirizzato a `DEVNULL`.
- **Concorrenza e segnali:** lock `fcntl.flock` su `/run/power-saver-tuner/tuner.lock` condiviso tra demone (`--daemon`) e invocazioni manuali `--apply`/`--reapply`, con `RuntimeDirectoryPreserve=yes` in [`power-saver-tuner.service`](../power-saver-tuner.service). Handler di `SIGTERM`, `SIGINT` e `SIGHUP` registrati prima del reapply iniziale; nessun I/O dentro gli handler (il loop usa `select.select` con timeout di 1 s per servire shutdown e `SIGHUP` config-reload in sicurezza sul thread principale).
- **Scoperte sysfs e idempotenza:** preferenza per `/sys/devices/system/cpu/cpufreq/policy[0-9]*` (fallback `cpu*/cpufreq`), filtro GPU esteso agli slot PCI (`PCI_SLOT_NAME`), scritture idempotenti (salta la scrittura sysfs se il valore corrente coincide già), controllo `euid == 0` (tranne `--validate-config` e `--dry-run`).

---

## 3. Chiusura della Fase 3 (Deploy, test automatici e documentazione)

### C9. Hardening e pulizia di `deploy.sh` (`Risolto`)
- Aggiunta verifica dell'identità CPU target (`/7840U/`, `/3700X/`, `/6900HX/` in `/proc/cpuinfo`, bypassabile esplicitamente con `--force-host`) prima di qualsiasi `sudo install`, e timeout SSH/SCP espliciti (`ConnectTimeout=10`, `ServerAliveInterval=15`).
- Verifica SHA-256 e `power-saver-tuner.py --validate-config` eseguite **prima** di `sudo install` sui file in staging e ri-verificate a destinazione **prima** di riavviare systemd; controllo reale post-restart dopo `2 s` (`ActiveState=active`, `SubState=running`, `MainPID > 0`, `NRestarts=0`).
- Rimozione automatica dell'eventuale unit legacy `/etc/systemd/system/power-saver-tuner-resume.service` (`disable --now` + `rm -f`), avviso su servizi in conflitto (`tlp`, `tuned`, `auto-cpufreq`), reset a `auto` di eventuali `low` residui se la config non gestisce la GPU (`not manages_gpu()`), `trap ... EXIT` unico, ed esecuzione di `all` tramite processi figli isolati (`bash "$0" <target>`) per preservare `set -euo pipefail` e il riepilogo finale.
- Risolto il ciclo di ordinamento boot di [`power-saver-tuner.service`](../power-saver-tuner.service) migrando da `WantedBy=multi-user.target` a `WantedBy=power-profiles-daemon.service` (con verifica `systemd-analyze verify --recursive-errors=no`).

### Test automatici e documentazione (`Risolto`)
- Aggiunta la suite [`tests/test_tuner.py`](../tests/test_tuner.py) (`unittest` su sysfs simulata, zero dipendenze esterne): copre preset in `configs/`, validazione fail-closed/unità/maschere/filtri, ordine boost→frequenza e `ratio:` su `amd_pstate_max_freq`, `--dry-run` con predizione boost, scritture idempotenti, transizioni GPU dichiarative (preservando `high` esterno su `none`), ripristino coerente con PPD (`active_profile`), `get_current_profile()`, `run_daemon()` (`PropertiesChanged`, `SIGHUP`, `SIGTERM`, EOF `gdbus`), blocco non-root e lock.
- Allineamento completo di [`README.md`](../README.md) (tabelle profili calibrate, rimozione riferimenti a `power-saver-tuner-resume.service` e vecchio loop D-Bus/governor, documentazione flag CLI, sintassi config, test e `.gitignore`).
