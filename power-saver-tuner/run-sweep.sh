#!/usr/bin/env bash
# Tmux-free sweep orchestrator for power-saver-tuner.
# Runs CPU frequency and AMDGPU DPM sweeps locally (laptop) or over SSH
# (desktop, mini-pc) using a single sudo invocation, KDE/systemd inhibit,
# quiet terminal status with full file logs, and automatic result retrieval.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_SRC="${SCRIPT_DIR}/benchmark.py"
DIAG_SRC="${SCRIPT_DIR}/diagnose.py"

SSH_OPTS=(-o ServerAliveInterval=30 -o ServerAliveCountMax=10)

ALLOW_AC=0
FORCE=0
DRY_RUN=0
REPS=2
GPU_REPS=""
CAPS_OVERRIDE=""
SKIP_GPU=0
SWEEP_PROFILE="balanced"
WORKLOADS=""
COOLDOWN=""
COOL_MAX_WAIT=""

usage() {
    cat <<'EOF'
Usage: run-sweep.sh [options] <target> [ssh-host]

Run fixed-work CPU + GPU power sweeps locally or over foreground SSH (no tmux),
saving full logs remotely and copying <timestamp>-<hostname>-{cpu,gpu}-sweep.{json,log} into ./analytics/runs/.

Targets:
  laptop              Run locally (requires battery >= 70% unless --allow-ac; locks backlight ~35%)
  desktop [ssh-host]  Run over SSH using Zen 2 caps (default host: garuda)
  mini-pc [ssh-host]  Run over SSH using auto caps (default host: mini-pc)

Options:
  --allow-ac          Allow running 'laptop' while plugged into AC power
  --force             Continue despite overridable pre-flight blocks (battery < 70% or conflicting daemons)
  --caps <list>       Override CPU caps list (e.g. 2200,2500,2800,base or base,3800,4200,4600,boost)
  --profile <name>    PPD profile for CPU sweep: power-saver, balanced, performance (default: balanced)
  --workloads <list>  Comma-separated workloads for CPU sweep (e.g. st,mt or idle,burst,st,mt)
  --cooldown <sec>    Fixed cooldown seconds before each workload (default: benchmark.py 15s)
  --max-cool-wait <s> Max dynamic Tctl cooldown wait in seconds (default: benchmark.py 60s)
  --skip-gpu          Skip Phase 2 GPU isolation sweep
  --reps <N>          Repetitions for CPU sweep (default: 2)
  --gpu-reps <N>      Repetitions for GPU isolation sweep (default: 2; 3 on desktop)
  -n, --dry-run       Print planned actions, syntax-check generated runner, and preview --plan
  -h, --help          Show this help message and exit
EOF
}

die() {
    echo "[run-sweep] ERROR: $*" >&2
    exit 1
}

is_pos_int() {
    [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

is_nonneg_num() {
    [[ "$1" =~ ^[0-9]+([.][0-9]+)?$ ]]
}

validate_sources() {
    local path
    for path in "$BENCH_SRC" "$DIAG_SRC"; do
        [[ -r "$path" ]] || die "Required source file missing or unreadable: $path"
    done
}

# Generate a self-contained root runner script executed in a single sudo session.
generate_runner() {
    local out_path="$1"
    cat <<'RUNNER_EOF' > "$out_path"
#!/usr/bin/env bash
set -euo pipefail

TARGET="$1"
BENCH_DIR="$2"
RUN_DIR="$3"
ORIG_USER="$4"
ORIG_UID="$5"
ORIG_GID="$6"
CPU_CAPS="$7"
REPS="$8"
GPU_REPS="$9"
ALLOW_AC="${10}"
FORCE="${11}"
SKIP_GPU="${12}"
SWEEP_PROFILE="${13:-balanced}"
WORKLOADS="${14:-}"
COOLDOWN="${15:-}"
COOL_MAX_WAIT="${16:-}"

KDE_INHIBIT_PID=""
SAVED_BL_PATH=""
SAVED_BL_VAL=""
CPU_LOG=""
CPU_JSON=""
GPU_LOG=""
GPU_JSON=""

log() {
    printf '[run-sweep] %s\n' "$*"
}

fmt_duration() {
    local secs="$1"
    printf '%dm%02ds' $((secs / 60)) $((secs % 60))
}

cleanup() {
    if [[ -n "$KDE_INHIBIT_PID" ]]; then
        kill "$KDE_INHIBIT_PID" >/dev/null 2>&1 || true
        wait "$KDE_INHIBIT_PID" >/dev/null 2>&1 || true
    fi
    if [[ -n "$SAVED_BL_PATH" && -n "$SAVED_BL_VAL" ]]; then
        printf '%s\n' "$SAVED_BL_VAL" > "$SAVED_BL_PATH" 2>/dev/null || true
        log "Restored backlight brightness (${SAVED_BL_VAL}) on ${SAVED_BL_PATH}"
    fi
    if [[ -d "$RUN_DIR" ]]; then
        chown "${ORIG_UID}:${ORIG_GID}" "$RUN_DIR" >/dev/null 2>&1 || true
    fi
    local f
    for f in "$CPU_LOG" "$CPU_JSON" "$GPU_LOG" "$GPU_JSON"; do
        if [[ -n "$f" && -e "$f" ]]; then
            chown "${ORIG_UID}:${ORIG_GID}" "$f" >/dev/null 2>&1 || true
        fi
    done
}
trap cleanup EXIT

preflight() {
    local cmd
    for cmd in python3 powerprofilesctl systemd-inhibit; do
        command -v "$cmd" >/dev/null 2>&1 || {
            echo "[run-sweep] ERROR: Required command not found: $cmd" >&2
            exit 2
        }
    done

    local block_reasons=()

    if [[ "$TARGET" == "laptop" && "$ALLOW_AC" -eq 0 ]]; then
        local ps_dir ps_type ps_online
        for ps_dir in /sys/class/power_supply/*; do
            [[ -d "$ps_dir" ]] || continue
            ps_type="$(cat "${ps_dir}/type" 2>/dev/null || true)"
            if [[ "$ps_type" == "Mains" ]]; then
                ps_online="$(cat "${ps_dir}/online" 2>/dev/null || echo 0)"
                if [[ "$ps_online" == "1" ]]; then
                    echo "[run-sweep] ERROR: AC adapter (${ps_dir##*/}) is plugged in. Unplug AC before running laptop sweep, or pass --allow-ac." >&2
                    exit 2
                fi
            fi
        done

        local bat_dir cap
        for bat_dir in /sys/class/power_supply/BAT*; do
            [[ -d "$bat_dir" ]] || continue
            if [[ -r "${bat_dir}/capacity" ]]; then
                cap="$(cat "${bat_dir}/capacity" 2>/dev/null || echo 100)"
                if [[ "$cap" =~ ^[0-9]+$ && "$cap" -lt 70 ]]; then
                    block_reasons+=("Battery ${bat_dir##*/} capacity is ${cap}% (< 70%); charge first or pass --force")
                fi
            fi
        done
    fi

    local svc
    for svc in tlp.service auto-cpufreq.service tuned.service; do
        if systemctl is-active --quiet "$svc" 2>/dev/null; then
            block_reasons+=("Conflicting power daemon is active: ${svc}")
        fi
    done

    if [[ "${#block_reasons[@]}" -gt 0 ]]; then
        local reason
        for reason in "${block_reasons[@]}"; do
            echo "[run-sweep] BLOCKED: ${reason}" >&2
        done
        if [[ "$FORCE" -eq 0 ]]; then
            echo "[run-sweep] Re-run with --force to ignore these blocks." >&2
            exit 2
        fi
        log "Continuing despite pre-flight blocks (--force)."
    fi

    # Non-blocking informational checks
    local load1
    load1="$(awk '{print $1}' /proc/loadavg 2>/dev/null || echo 0)"
    if awk -v l="$load1" 'BEGIN { exit !(l > 1.5) }'; then
        log "Info: 1-min load average is ${load1} (> 1.5)."
    fi

    if command -v pgrep >/dev/null 2>&1; then
        local procs
        procs="$(pgrep -x 'firefox|chromium|chrome|brave|steam|code|electron|yay|pacman|paru' -a 2>/dev/null | awk '{print $2}' | xargs -r -n1 basename 2>/dev/null | sort -u | tr '\n' ' ' || true)"
        if [[ -n "${procs// /}" ]]; then
            log "Info: background apps detected: ${procs}"
        fi
    fi
}

lock_environment() {
    local user_bus="/run/user/${ORIG_UID}/bus"
    if command -v kde-inhibit >/dev/null 2>&1 && [[ -S "$user_bus" ]]; then
        sudo -u "$ORIG_USER" env "DBUS_SESSION_BUS_ADDRESS=unix:path=${user_bus}" \
            kde-inhibit --power --screenSaver --notifications sleep infinity >/dev/null 2>&1 &
        KDE_INHIBIT_PID=$!
        log "Inhibited KDE screenSaver/power/notifications for user ${ORIG_USER}."
    else
        log "Note: kde-inhibit skipped (headless or no active user session bus)."
    fi

    if [[ "$TARGET" == "laptop" ]]; then
        local bl_dir max_b cur_b target_b
        for bl_dir in /sys/class/backlight/*; do
            [[ -d "$bl_dir" ]] || continue
            if [[ -r "${bl_dir}/brightness" && -w "${bl_dir}/brightness" && -r "${bl_dir}/max_brightness" ]]; then
                cur_b="$(cat "${bl_dir}/brightness")"
                max_b="$(cat "${bl_dir}/max_brightness")"
                if [[ "$max_b" =~ ^[0-9]+$ && "$max_b" -gt 0 ]]; then
                    target_b=$(( max_b * 35 / 100 ))
                    [[ "$target_b" -lt 1 ]] && target_b=1
                    SAVED_BL_PATH="${bl_dir}/brightness"
                    SAVED_BL_VAL="$cur_b"
                    printf '%s\n' "$target_b" > "$SAVED_BL_PATH"
                    log "Locked backlight to ~35% (${target_b}/${max_b}); will restore (${cur_b}) on exit."
                    break
                fi
            fi
        done
    fi
}

print_log_summary() {
    local title="$1"
    local logfile="$2"
    echo
    echo "=== ${title} ==="
    if [[ ! -r "$logfile" ]]; then
        echo "(log file missing: ${logfile})"
        return 0
    fi
    if grep -q '^=== SWEEP SUMMARY:' "$logfile"; then
        sed -n '/^=== SWEEP SUMMARY:/,$p' "$logfile"
    else
        echo "(no summary found; last 20 lines of ${logfile})"
        tail -n 20 "$logfile"
    fi
}

run_phase_logged() {
    local logfile="$1"
    shift
    local rc=0
    set +e
    # Ignore INT/HUP in tee/awk so benchmark.py can flush its finally: summary without BrokenPipeError.
    "$@" 2>&1 \
        | ( trap '' INT HUP; tee "$logfile" ) \
        | ( trap '' INT HUP; awk '/^\[benchmark\] (Calibration:|\[[0-9]+\/[0-9]+\])/{ print "      " $0; fflush() }' )
    rc="${PIPESTATUS[0]}"
    set -e
    return "$rc"
}

mkdir -p "$RUN_DIR"
preflight
lock_environment

HOST_RAW="$(uname -n 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null || printf '%s' "$TARGET")"
HOST_RAW="${HOST_RAW%%.*}"
HOST_SAFE="$(printf '%s' "$HOST_RAW" | tr -cd 'A-Za-z0-9._-')"
[[ -n "$HOST_SAFE" ]] || HOST_SAFE="$TARGET"

log "Host: ${HOST_SAFE} | Target: ${TARGET} | Output dir: ${RUN_DIR}"

# Phase 1: CPU frequency sweep
PHASE1_LABEL="[1/2]"
[[ "$SKIP_GPU" -eq 1 ]] && PHASE1_LABEL="[1/1]"

CPU_EXTRA_ARGS=()
[[ -n "$WORKLOADS" ]] && CPU_EXTRA_ARGS+=(--workloads "$WORKLOADS")
[[ -n "$COOLDOWN" ]] && CPU_EXTRA_ARGS+=(--cooldown "$COOLDOWN")
[[ -n "$COOL_MAX_WAIT" ]] && CPU_EXTRA_ARGS+=(--cool-max-wait "$COOL_MAX_WAIT")

CPU_STAMP="$(date +%Y%m%d-%H%M%S)"
CPU_LOG="${RUN_DIR}/${CPU_STAMP}-${HOST_SAFE}-cpu-sweep.log"
CPU_JSON="${RUN_DIR}/${CPU_STAMP}-${HOST_SAFE}-cpu-sweep.json"
PLAN1="$(python3 "${BENCH_DIR}/benchmark.py" --mode sweep --sweep-profile "${SWEEP_PROFILE}" --sweep-caps "${CPU_CAPS}" --reps "${REPS}" "${CPU_EXTRA_ARGS[@]}" --plan | awk 'NR==1' || true)"
log "${PHASE1_LABEL} Running CPU sweep (profile=${SWEEP_PROFILE}, caps=${CPU_CAPS}, reps=${REPS}${WORKLOADS:+, workloads=${WORKLOADS}}${COOLDOWN:+, cooldown=${COOLDOWN}s}${COOL_MAX_WAIT:+, max_wait=${COOL_MAX_WAIT}s})..."
[[ -n "$PLAN1" ]] && echo "      ${PLAN1}"

t1_start="$(date +%s)"
rc1=0
run_phase_logged "$CPU_LOG" \
    systemd-inhibit --what=sleep:idle:handle-lid-switch --why="power-saver-tuner cpu sweep" \
    python3 "${BENCH_DIR}/benchmark.py" \
    --mode sweep \
    --sweep-profile "${SWEEP_PROFILE}" \
    --sweep-caps "${CPU_CAPS}" \
    --reps "${REPS}" \
    "${CPU_EXTRA_ARGS[@]}" \
    --out "$CPU_JSON" || rc1=$?
t1_elapsed=$(( $(date +%s) - t1_start ))
log "${PHASE1_LABEL} CPU sweep finished (rc=${rc1}, elapsed $(fmt_duration "$t1_elapsed"))."

if [[ "$rc1" -eq 130 || "$SKIP_GPU" -eq 1 ]]; then
    print_log_summary "CPU SWEEP SUMMARY (${TARGET})" "$CPU_LOG"
    exit "$rc1"
fi

# Phase 2: AMDGPU DPM isolation sweep on power-saver
GPU_STAMP="$(date +%Y%m%d-%H%M%S)"
GPU_LOG="${RUN_DIR}/${GPU_STAMP}-${HOST_SAFE}-gpu-sweep.log"
GPU_JSON="${RUN_DIR}/${GPU_STAMP}-${HOST_SAFE}-gpu-sweep.json"
PLAN2="$(python3 "${BENCH_DIR}/benchmark.py" --mode sweep --sweep-profile power-saver --sweep-caps base --sweep-gpu auto,low --workloads idle,burst --reps "${GPU_REPS}" --plan | awk 'NR==1' || true)"
log "[2/2] Running GPU isolation sweep (power-saver, auto vs low, reps=${GPU_REPS})..."
[[ -n "$PLAN2" ]] && echo "      ${PLAN2}"

t2_start="$(date +%s)"
rc2=0
run_phase_logged "$GPU_LOG" \
    systemd-inhibit --what=sleep:idle:handle-lid-switch --why="power-saver-tuner gpu sweep" \
    python3 "${BENCH_DIR}/benchmark.py" \
    --mode sweep \
    --sweep-profile power-saver \
    --sweep-caps base \
    --sweep-gpu auto,low \
    --workloads idle,burst \
    --reps "${GPU_REPS}" \
    --out "$GPU_JSON" || rc2=$?
t2_elapsed=$(( $(date +%s) - t2_start ))
log "[2/2] GPU sweep finished (rc=${rc2}, elapsed $(fmt_duration "$t2_elapsed"))."

print_log_summary "CPU SWEEP SUMMARY (${TARGET})" "$CPU_LOG"
print_log_summary "GPU SWEEP SUMMARY (${TARGET})" "$GPU_LOG"

if [[ "$rc1" -ne 0 ]]; then
    exit "$rc1"
fi
exit "$rc2"
RUNNER_EOF
    chmod 700 "$out_path"
}

run_local() {
    local cpu_caps="$1"
    local gpu_reps="$2"
    local run_dir="${SCRIPT_DIR}/analytics/runs"
    local local_host
    local_host="$(uname -n 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null || printf 'laptop')"
    local_host="${local_host%%.*}"
    local_host="$(printf '%s' "$local_host" | tr -cd 'A-Za-z0-9._-')"
    [[ -n "$local_host" ]] || local_host="laptop"

    local tmp_dir runner_local
    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/pst-sweep-local.XXXXXX")"
    trap "rm -rf $(printf '%q' "$tmp_dir"); trap - RETURN" RETURN
    runner_local="${tmp_dir}/sweep-runner.sh"
    generate_runner "$runner_local"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        local plan_extra=()
        [[ -n "$WORKLOADS" ]] && plan_extra+=(--workloads "$WORKLOADS")
        [[ -n "$COOLDOWN" ]] && plan_extra+=(--cooldown "$COOLDOWN")
        [[ -n "$COOL_MAX_WAIT" ]] && plan_extra+=(--cool-max-wait "$COOL_MAX_WAIT")
        bash -n "$runner_local"
        echo "[dry-run] Target: laptop (local)"
        echo "[dry-run]   CPU caps  : ${cpu_caps} (reps=${REPS}, profile=${SWEEP_PROFILE}${WORKLOADS:+, workloads=${WORKLOADS}}${COOLDOWN:+, cooldown=${COOLDOWN}s}${COOL_MAX_WAIT:+, max_wait=${COOL_MAX_WAIT}s})"
        if [[ "$SKIP_GPU" -eq 1 ]]; then
            echo "[dry-run]   GPU sweep : skipped (--skip-gpu)"
            echo "[dry-run]   Files     : <YYYYMMDD-HHMMSS>-${local_host}-cpu-sweep.{json,log}"
        else
            echo "[dry-run]   GPU sweep : base + auto,low (reps=${gpu_reps}, profile=power-saver, workloads=idle,burst)"
            echo "[dry-run]   Files     : <YYYYMMDD-HHMMSS>-${local_host}-{cpu-sweep,gpu-sweep}.{json,log}"
        fi
        echo "[dry-run]   Output dir: ${run_dir}/"
        echo "[dry-run]   Runner OK : bash -n passed"
        echo "[dry-run]   Phase 1   : $(python3 "$BENCH_SRC" --mode sweep --sweep-profile "$SWEEP_PROFILE" --sweep-caps "$cpu_caps" --reps "$REPS" "${plan_extra[@]}" --plan | awk 'NR==1')"
        if [[ "$SKIP_GPU" -eq 0 ]]; then
            echo "[dry-run]   Phase 2   : $(python3 "$BENCH_SRC" --mode sweep --sweep-profile power-saver --sweep-caps base --sweep-gpu auto,low --workloads idle,burst --reps "$gpu_reps" --plan | awk 'NR==1')"
        fi
        return 0
    fi

    echo "=== Starting local sweep (laptop) ==="
    local run_rc=0
    sudo bash "$runner_local" \
        "laptop" "$SCRIPT_DIR" "$run_dir" \
        "$USER" "$(id -u)" "$(id -g)" \
        "$cpu_caps" "$REPS" "$gpu_reps" "$ALLOW_AC" "$FORCE" "$SKIP_GPU" \
        "$SWEEP_PROFILE" "$WORKLOADS" "$COOLDOWN" "$COOL_MAX_WAIT" || run_rc=$?

    echo
    echo "[run-sweep] DONE (laptop, rc=${run_rc}). Results saved in: ${run_dir}/"
    ls -lht "$run_dir" 2>/dev/null | head -n 10 || true
    [[ -t 1 ]] && printf '\a'
    return "$run_rc"
}

run_remote() {
    local target="$1"
    local ssh_host="$2"
    local cpu_caps="$3"
    local gpu_reps="$4"
    local run_id="${target}-$(date +%Y%m%d-%H%M%S)"
    local local_results_root="${SCRIPT_DIR}/analytics/runs"

    local tmp_dir runner_local
    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/pst-sweep-remote.XXXXXX")"
    trap "rm -rf $(printf '%q' "$tmp_dir"); trap - RETURN" RETURN
    runner_local="${tmp_dir}/sweep-runner.sh"
    generate_runner "$runner_local"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        bash -n "$runner_local"
        echo "[dry-run] Target: ${target} (ssh:${ssh_host})"
        echo "[dry-run]   CPU caps   : ${cpu_caps} (reps=${REPS}, profile=${SWEEP_PROFILE}${WORKLOADS:+, workloads=${WORKLOADS}}${COOLDOWN:+, cooldown=${COOLDOWN}s}${COOL_MAX_WAIT:+, max_wait=${COOL_MAX_WAIT}s})"
        if [[ "$SKIP_GPU" -eq 1 ]]; then
            echo "[dry-run]   GPU sweep  : skipped (--skip-gpu)"
            echo "[dry-run]   Files      : <YYYYMMDD-HHMMSS>-<remote-host>-cpu-sweep.{json,log}"
        else
            echo "[dry-run]   GPU sweep  : base + auto,low (reps=${gpu_reps}, profile=power-saver, workloads=idle,burst)"
            echo "[dry-run]   Files      : <YYYYMMDD-HHMMSS>-<remote-host>-{cpu-sweep,gpu-sweep}.{json,log}"
        fi
        echo "[dry-run]   Remote dir : ~/pst-bench/runs/${run_id}/"
        echo "[dry-run]   Local dir  : ${local_results_root}/"
        echo "[dry-run]   Runner OK  : bash -n passed"
        return 0
    fi

    command -v ssh >/dev/null 2>&1 || die "'ssh' command not found"
    command -v scp >/dev/null 2>&1 || die "'scp' command not found"

    echo "=== Starting remote sweep (${target} via ${ssh_host}) ==="
    local remote_info remote_home remote_user remote_uid remote_gid
    # Use bash -c with single-quoted syntax so remote login shells like fish work cleanly.
    remote_info="$(ssh "${SSH_OPTS[@]}" "$ssh_host" 'bash -c '\''printf "%s\n%s\n%s\n%s\n" "$HOME" "$USER" "$(id -u)" "$(id -g)"'\''')"
    remote_info="${remote_info//$'\r'/}"

    mapfile -t info_lines <<< "$remote_info"
    [[ "${#info_lines[@]}" -ge 4 ]] || die "Failed to query remote identity on ${ssh_host}"
    remote_home="${info_lines[0]}"
    remote_user="${info_lines[1]}"
    remote_uid="${info_lines[2]}"
    remote_gid="${info_lines[3]}"

    [[ "$remote_home" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "Invalid remote HOME from ${ssh_host}: '${remote_home}'"
    [[ "$remote_user" =~ ^[A-Za-z0-9._-]+$ ]] || die "Invalid remote USER from ${ssh_host}: '${remote_user}'"
    [[ "$remote_uid" =~ ^[0-9]+$ && "$remote_gid" =~ ^[0-9]+$ ]] || die "Invalid remote uid/gid from ${ssh_host}"

    local remote_bench_dir="${remote_home}/pst-bench"
    local remote_run_dir="${remote_bench_dir}/runs/${run_id}"

    ssh "${SSH_OPTS[@]}" "$ssh_host" "bash -c 'mkdir -p \"${remote_bench_dir}\" \"${remote_run_dir}\"'"
    scp "${SSH_OPTS[@]}" "$BENCH_SRC" "$DIAG_SRC" "${ssh_host}:${remote_bench_dir}/"
    scp "${SSH_OPTS[@]}" "$runner_local" "${ssh_host}:${remote_run_dir}/sweep-runner.sh"

    local run_rc=0
    ssh -t "${SSH_OPTS[@]}" "$ssh_host" \
        "sudo bash '${remote_run_dir}/sweep-runner.sh' '${target}' '${remote_bench_dir}' '${remote_run_dir}' '${remote_user}' '${remote_uid}' '${remote_gid}' '${cpu_caps}' '${REPS}' '${gpu_reps}' '${ALLOW_AC}' '${FORCE}' '${SKIP_GPU}' '${SWEEP_PROFILE}' '${WORKLOADS}' '${COOLDOWN}' '${COOL_MAX_WAIT}'" || run_rc=$?

    mkdir -p "$local_results_root"
    echo
    echo "[run-sweep] Fetching results from ${ssh_host}:${remote_run_dir}..."
    local fetch_rc=0
    scp "${SSH_OPTS[@]}" "${ssh_host}:${remote_run_dir}/*-sweep.*" "${local_results_root}/" || fetch_rc=$?

    if [[ "$fetch_rc" -eq 0 ]]; then
        echo "[run-sweep] DONE (${target}, rc=${run_rc}). Local results copied to: ${local_results_root}/"
        ls -lht "${local_results_root}" 2>/dev/null | head -n 10 || true
    else
        echo "[run-sweep] WARNING: Failed to fetch remote results (rc=${fetch_rc}); files remain on ${ssh_host}:${remote_run_dir}" >&2
        [[ "$run_rc" -eq 0 ]] && run_rc="$fetch_rc"
    fi
    [[ -t 1 ]] && printf '\a'
    return "$run_rc"
}

parse_args() {
    local positional=()
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --allow-ac)
                ALLOW_AC=1
                shift
                ;;
            --force)
                FORCE=1
                shift
                ;;
            --caps)
                [[ $# -ge 2 && -n "$2" ]] || { echo "[run-sweep] ERROR: --caps requires a non-empty argument" >&2; exit 2; }
                CAPS_OVERRIDE="$2"
                shift 2
                ;;
            --profile)
                [[ $# -ge 2 ]] || { echo "[run-sweep] ERROR: --profile requires an argument" >&2; exit 2; }
                case "$2" in
                    power-saver|balanced|performance) SWEEP_PROFILE="$2" ;;
                    *) echo "[run-sweep] ERROR: --profile must be power-saver, balanced, or performance" >&2; exit 2 ;;
                esac
                shift 2
                ;;
            --workloads)
                [[ $# -ge 2 && "$2" =~ ^(idle|burst|st|mt)(,(idle|burst|st|mt))*$ ]] || {
                    echo "[run-sweep] ERROR: --workloads must be a comma-separated list of idle,burst,st,mt" >&2
                    exit 2
                }
                WORKLOADS="$2"
                shift 2
                ;;
            --cooldown)
                [[ $# -ge 2 ]] || { echo "[run-sweep] ERROR: --cooldown requires an argument" >&2; exit 2; }
                is_nonneg_num "$2" || { echo "[run-sweep] ERROR: --cooldown must be a non-negative number" >&2; exit 2; }
                COOLDOWN="$2"
                shift 2
                ;;
            --max-cool-wait)
                [[ $# -ge 2 ]] || { echo "[run-sweep] ERROR: --max-cool-wait requires an argument" >&2; exit 2; }
                is_nonneg_num "$2" || { echo "[run-sweep] ERROR: --max-cool-wait must be a non-negative number" >&2; exit 2; }
                COOL_MAX_WAIT="$2"
                shift 2
                ;;
            --skip-gpu)
                SKIP_GPU=1
                shift
                ;;
            --reps)
                [[ $# -ge 2 ]] || { echo "[run-sweep] ERROR: --reps requires an argument" >&2; exit 2; }
                is_pos_int "$2" || { echo "[run-sweep] ERROR: --reps must be a positive integer" >&2; exit 2; }
                REPS="$2"
                shift 2
                ;;
            --gpu-reps)
                [[ $# -ge 2 ]] || { echo "[run-sweep] ERROR: --gpu-reps requires an argument" >&2; exit 2; }
                is_pos_int "$2" || { echo "[run-sweep] ERROR: --gpu-reps must be a positive integer" >&2; exit 2; }
                GPU_REPS="$2"
                shift 2
                ;;
            -n|--dry-run)
                DRY_RUN=1
                shift
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            -*)
                echo "[run-sweep] ERROR: Unknown option: $1" >&2
                usage >&2
                exit 2
                ;;
            *)
                positional+=("$1")
                shift
                ;;
        esac
    done

    if [[ "${#positional[@]}" -lt 1 || "${#positional[@]}" -gt 2 ]]; then
        echo "[run-sweep] ERROR: Expected <target> [ssh-host]" >&2
        usage >&2
        exit 2
    fi

    TARGET="${positional[0]}"
    SSH_HOST_OVERRIDE="${positional[1]:-}"
}

main() {
    parse_args "$@"
    validate_sources

    case "$TARGET" in
        laptop)
            if [[ -n "$SSH_HOST_OVERRIDE" ]]; then
                echo "[run-sweep] ERROR: 'laptop' is local and does not accept [ssh-host]" >&2
                usage >&2
                exit 2
            fi
            run_local "${CAPS_OVERRIDE:-auto}" "${GPU_REPS:-2}"
            ;;
        desktop)
            if [[ "$ALLOW_AC" -eq 1 ]]; then
                echo "[run-sweep] Note: --allow-ac only applies to 'laptop' (ignored)."
            fi
            run_remote "desktop" "${SSH_HOST_OVERRIDE:-garuda}" "${CAPS_OVERRIDE:-nonlin,2200,2800,3200,base,boost}" "${GPU_REPS:-3}"
            ;;
        mini-pc)
            if [[ "$ALLOW_AC" -eq 1 ]]; then
                echo "[run-sweep] Note: --allow-ac only applies to 'laptop' (ignored)."
            fi
            run_remote "mini-pc" "${SSH_HOST_OVERRIDE:-mini-pc}" "${CAPS_OVERRIDE:-auto}" "${GPU_REPS:-2}"
            ;;
        *)
            echo "[run-sweep] ERROR: Invalid target: $TARGET" >&2
            usage >&2
            exit 2
            ;;
    esac
}

main "$@"
