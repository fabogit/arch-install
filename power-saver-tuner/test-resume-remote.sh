#!/usr/bin/env bash
# Remote suspend/resume verification helper for power-saver-tuner.
# Tests whether CPU/GPU limits in 'power-saver' survive a suspend/resume cycle
# when power-saver-tuner-resume.service is temporarily runtime-masked.
set -euo pipefail

SSH_OPTS=(-o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=5)

SLEEP_SEC=15
SETTLE_SEC=6
TIMEOUT_SEC=90
DRY_RUN=0
TARGET=""

usage() {
    cat <<'EOF'
Usage: test-resume-remote.sh [options] <target|ssh-host>

Run a detached suspend/resume test on a remote host via SSH:
  1. Forces a clean balanced -> power-saver transition so limits are applied.
  2. Runtime-masks power-saver-tuner-resume.service (always unmasked on exit).
  3. Snapshots CPU boost, scaling_max_freq, and AMDGPU DPM before suspend.
  4. Suspends the remote host with rtcwake -m mem -s <sleep-sec>.
  5. After wakeup, waits <settle-sec>, snapshots again, checks journalctl, and
     reports whether any sysfs limit drifted.

Targets:
  mini-pc             Uses SSH host 'mini-pc'
  desktop             Uses SSH host 'garuda'
  <ssh-host>          Any other SSH host alias or user@host

Options:
  --sleep-sec <N>     Suspend duration for rtcwake in seconds (default: 15)
  --settle-sec <N>    Post-resume settle wait in seconds (default: 6)
  --timeout <N>       Max seconds to wait for remote reconnect (default: 90)
  -n, --dry-run       Syntax-check generated remote script and print plan only
  -h, --help          Show this help message and exit
EOF
}

die() {
    echo "[test-resume] ERROR: $*" >&2
    exit 1
}

is_pos_int() {
    [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

generate_remote_script() {
    local out_path="$1"
    cat <<'REMOTE_EOF' > "$out_path"
#!/usr/bin/env bash
set -euo pipefail

SLEEP_SEC="$1"
SETTLE_SEC="$2"
REPORT_FILE="$3"

MASKED=0
ORIG_PROFILE=""
STARTED_SVC=0

log_out() {
    printf '%s\n' "$*" >> "$REPORT_FILE"
}

read_unique_cpu_attr() {
    local attr="$1"
    local f val vals=()
    for f in /sys/devices/system/cpu/cpufreq/policy*/"${attr}"; do
        [[ -r "$f" ]] || continue
        val="$(tr -d '\n' < "$f" 2>/dev/null || true)"
        vals+=("$val")
    done
    if [[ "${#vals[@]}" -eq 0 ]]; then
        printf 'n/a'
        return 0
    fi
    printf '%s\n' "${vals[@]}" | sort -u | paste -sd ',' -
}

read_amdgpu_dpm() {
    local card vendor perf name val items=()
    for card in /sys/class/drm/card*; do
        [[ -d "${card}/device" ]] || continue
        vendor="$(tr -d '\n' < "${card}/device/vendor" 2>/dev/null || true)"
        [[ "$vendor" == "0x1002" ]] || continue
        perf="${card}/device/power_dpm_force_performance_level"
        [[ -r "$perf" ]] || continue
        name="$(basename "$card")"
        val="$(tr -d '\n' < "$perf" 2>/dev/null || true)"
        items+=("${name}=${val}")
    done
    if [[ "${#items[@]}" -eq 0 ]]; then
        printf 'none'
        return 0
    fi
    printf '%s\n' "${items[@]}" | sort | paste -sd ',' -
}

snapshot_line() {
    local label="$1"
    local prof gboost pboost maxf gov epp gpu
    prof="$(powerprofilesctl get 2>/dev/null || printf 'unknown')"
    gboost="$(tr -d '\n' < /sys/devices/system/cpu/cpufreq/boost 2>/dev/null || printf 'n/a')"
    pboost="$(read_unique_cpu_attr boost)"
    maxf="$(read_unique_cpu_attr scaling_max_freq)"
    gov="$(read_unique_cpu_attr scaling_governor)"
    epp="$(read_unique_cpu_attr energy_performance_preference)"
    gpu="$(read_amdgpu_dpm)"

    log_out "[$label]"
    log_out "  profile        : ${prof}"
    log_out "  global_boost   : ${gboost}"
    log_out "  policy_boost   : ${pboost}"
    log_out "  scaling_max    : ${maxf}"
    log_out "  governor       : ${gov}"
    log_out "  epp            : ${epp}"
    log_out "  amdgpu_dpm     : ${gpu}"

    if [[ "$label" == "PRE-SUSPEND" ]]; then
        PRE_PROF="$prof"
        PRE_PBOOST="$pboost"
        PRE_MAXF="$maxf"
        PRE_GPU="$gpu"
    else
        POST_PROF="$prof"
        POST_PBOOST="$pboost"
        POST_MAXF="$maxf"
        POST_GPU="$gpu"
    fi
}

cleanup() {
    local rc=$?
    if [[ "$MASKED" -eq 1 ]]; then
        systemctl unmask --runtime power-saver-tuner-resume.service >/dev/null 2>&1 || true
        log_out "[cleanup] Unmasked power-saver-tuner-resume.service"
    fi
    if [[ -n "$ORIG_PROFILE" ]]; then
        powerprofilesctl set "$ORIG_PROFILE" >/dev/null 2>&1 || true
        log_out "[cleanup] Restored original profile: ${ORIG_PROFILE}"
    fi
    if [[ "$STARTED_SVC" -eq 1 ]]; then
        systemctl stop power-saver-tuner.service >/dev/null 2>&1 || true
        log_out "[cleanup] Stopped power-saver-tuner.service (was inactive before test)"
    fi
    log_out "=== END REPORT (rc=${rc}) ==="
    chmod 644 "$REPORT_FILE" 2>/dev/null || true
}
trap cleanup EXIT

: > "$REPORT_FILE"
chmod 644 "$REPORT_FILE"

HOST_NAME="$(uname -n 2>/dev/null || printf 'unknown')"
log_out "=== POWER-SAVER-TUNER RESUME TEST (${HOST_NAME}) ==="
log_out "Started: $(date '+%Y-%m-%d %H:%M:%S %Z')"

# Basic prerequisite checks
command -v powerprofilesctl >/dev/null 2>&1 || { log_out "ERROR: powerprofilesctl not found"; exit 1; }
command -v rtcwake >/dev/null 2>&1 || { log_out "ERROR: rtcwake not found"; exit 1; }
[[ -r /sys/power/state ]] && grep -qw mem /sys/power/state || { log_out "ERROR: 'mem' suspend state not supported"; exit 1; }
[[ -e /dev/rtc0 ]] || { log_out "ERROR: /dev/rtc0 not found"; exit 1; }

SVC_STATE="$(systemctl is-active power-saver-tuner.service 2>/dev/null || true)"
log_out "power-saver-tuner.service (initial): ${SVC_STATE}"
if [[ "$SVC_STATE" != "active" ]]; then
    if ! systemctl cat power-saver-tuner.service >/dev/null 2>&1; then
        log_out "ERROR: power-saver-tuner.service is not installed on ${HOST_NAME}"
        exit 1
    fi
    systemctl start power-saver-tuner.service
    STARTED_SVC=1
    sleep 1
    SVC_STATE="$(systemctl is-active power-saver-tuner.service 2>/dev/null || true)"
    log_out "power-saver-tuner.service (temporarily started): ${SVC_STATE}"
    if [[ "$SVC_STATE" != "active" ]]; then
        log_out "ERROR: failed to start power-saver-tuner.service"
        exit 1
    fi
fi

ORIG_PROFILE="$(powerprofilesctl get)"
log_out "Original profile: ${ORIG_PROFILE}"
log_out "mem_sleep: $(tr -d '\n' < /sys/power/mem_sleep 2>/dev/null || printf 'n/a')"

# Force a clean transition so power-saver limits are definitely applied before suspend
powerprofilesctl set balanced
sleep 1
powerprofilesctl set power-saver
sleep 2

# Runtime-mask resume.service (if installed) so we test native kernel/PPD/DE behavior alone
if systemctl cat power-saver-tuner-resume.service >/dev/null 2>&1; then
    systemctl mask --runtime power-saver-tuner-resume.service >/dev/null 2>&1
    MASKED=1
    log_out "Runtime-masked power-saver-tuner-resume.service"
else
    log_out "power-saver-tuner-resume.service not installed (no runtime mask needed)"
fi

PRE_TS="$(date '+%Y-%m-%d %H:%M:%S')"
PRE_PROF="" PRE_PBOOST="" PRE_MAXF="" PRE_GPU=""
POST_PROF="" POST_PBOOST="" POST_MAXF="" POST_GPU=""

snapshot_line "PRE-SUSPEND"

# Give the SSH launcher a moment to disconnect cleanly before NIC goes down
sleep 2
log_out "Suspending via rtcwake -m mem -s ${SLEEP_SEC} at $(date '+%H:%M:%S')..."
rtcwake -m mem -s "$SLEEP_SEC" >> "$REPORT_FILE" 2>&1
log_out "Resumed at $(date '+%H:%M:%S'); settling for ${SETTLE_SEC}s..."
sleep "$SETTLE_SEC"

snapshot_line "POST-RESUME"

DRIFT=()
[[ "$PRE_PROF" != "$POST_PROF" ]] && DRIFT+=("profile: ${PRE_PROF} -> ${POST_PROF}")
[[ "$PRE_PBOOST" != "$POST_PBOOST" ]] && DRIFT+=("policy_boost: ${PRE_PBOOST} -> ${POST_PBOOST}")
[[ "$PRE_MAXF" != "$POST_MAXF" ]] && DRIFT+=("scaling_max_freq: ${PRE_MAXF} -> ${POST_MAXF}")
[[ "$PRE_GPU" != "$POST_GPU" ]] && DRIFT+=("amdgpu_dpm: ${PRE_GPU} -> ${POST_GPU}")

log_out ""
if [[ "${#DRIFT[@]}" -eq 0 ]]; then
    log_out "VERDICT: PASS — all power-saver limits preserved/reapplied WITHOUT resume.service"
else
    log_out "VERDICT: DRIFT DETECTED — resume.service IS NEEDED:"
    for d in "${DRIFT[@]}"; do
        log_out "  - ${d}"
    done
fi

log_out ""
log_out "=== journalctl -u power-saver-tuner.service --since '${PRE_TS}' ==="
journalctl -u power-saver-tuner.service --since "$PRE_TS" --no-pager >> "$REPORT_FILE" 2>&1 || true
REMOTE_EOF
    chmod 700 "$out_path"
}

parse_args() {
    local positional=()
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --sleep-sec)
                [[ $# -ge 2 ]] || die "--sleep-sec requires an argument"
                is_pos_int "$2" || die "--sleep-sec must be a positive integer"
                SLEEP_SEC="$2"
                shift 2
                ;;
            --settle-sec)
                [[ $# -ge 2 ]] || die "--settle-sec requires an argument"
                is_pos_int "$2" || die "--settle-sec must be a positive integer"
                SETTLE_SEC="$2"
                shift 2
                ;;
            --timeout)
                [[ $# -ge 2 ]] || die "--timeout requires an argument"
                is_pos_int "$2" || die "--timeout must be a positive integer"
                TIMEOUT_SEC="$2"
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
                echo "[test-resume] ERROR: Unknown option: $1" >&2
                usage >&2
                exit 2
                ;;
            *)
                positional+=("$1")
                shift
                ;;
        esac
    done

    if [[ "${#positional[@]}" -ne 1 ]]; then
        echo "[test-resume] ERROR: Expected exactly one <target|ssh-host>" >&2
        usage >&2
        exit 2
    fi
    TARGET="${positional[0]}"
}

main() {
    parse_args "$@"

    local ssh_host
    case "$TARGET" in
        mini-pc) ssh_host="mini-pc" ;;
        desktop) ssh_host="garuda" ;;
        *)       ssh_host="$TARGET" ;;
    esac

    local tmp_dir local_runner
    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/pst-resume-test.XXXXXX")"
    trap "rm -rf $(printf '%q' "$tmp_dir")" EXIT
    local_runner="${tmp_dir}/remote-resume-test.sh"
    generate_remote_script "$local_runner"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        bash -n "$local_runner"
        echo "[dry-run] Target      : ${TARGET} (ssh:${ssh_host})"
        echo "[dry-run] Sleep / Wait: rtcwake=${SLEEP_SEC}s, settle=${SETTLE_SEC}s, reconnect timeout=${TIMEOUT_SEC}s"
        echo "[dry-run] Remote check: bash -n passed"
        return 0
    fi

    command -v ssh >/dev/null 2>&1 || die "'ssh' command not found"
    command -v scp >/dev/null 2>&1 || die "'scp' command not found"

    local stamp remote_script remote_report unit_name
    stamp="$(date +%Y%m%d-%H%M%S)"
    remote_script="/tmp/pst-resume-test-${stamp}.sh"
    remote_report="/tmp/pst-resume-report-${stamp}.txt"
    unit_name="pst-resume-test-${stamp}"

    echo "[test-resume] Uploading test runner to ${ssh_host}:${remote_script}..."
    scp "${SSH_OPTS[@]}" "$local_runner" "${ssh_host}:${remote_script}"

    echo "[test-resume] Launching detached suspend test on ${ssh_host} (sudo required once)..."
    ssh -t "${SSH_OPTS[@]}" "$ssh_host" \
        "sudo systemd-run --unit='${unit_name}' --no-block bash '${remote_script}' '${SLEEP_SEC}' '${SETTLE_SEC}' '${remote_report}'"

    local initial_wait=$(( SLEEP_SEC + SETTLE_SEC + 5 ))
    echo "[test-resume] Remote host suspending; waiting ${initial_wait}s before polling SSH..."
    sleep "$initial_wait"

    local deadline=$(( $(date +%s) + TIMEOUT_SEC ))
    local fetched=0
    while [[ "$(date +%s)" -lt "$deadline" ]]; do
        if ssh "${SSH_OPTS[@]}" "$ssh_host" "grep -q '^=== END REPORT' '${remote_report}' 2>/dev/null" 2>/dev/null; then
            echo
            ssh "${SSH_OPTS[@]}" "$ssh_host" "cat '${remote_report}'"
            ssh "${SSH_OPTS[@]}" "$ssh_host" "rm -f '${remote_script}' '${remote_report}'" >/dev/null 2>&1 || true
            fetched=1
            break
        fi
        printf '.'
        sleep 3
    done

    if [[ "$fetched" -eq 0 ]]; then
        echo
        die "Timed out after ${TIMEOUT_SEC}s waiting for ${ssh_host} to wake and finish. Check physical power state or inspect ${remote_report} on ${ssh_host}."
    fi
}

main "$@"
