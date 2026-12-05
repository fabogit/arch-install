#!/usr/bin/env bash
# Unified one-command deployment script for power-saver-tuner.
# Installs the daemon script, machine-specific config, and systemd unit either
# locally (laptop) or remotely over SSH (desktop, mini-pc), cleans up the legacy
# resume unit, enforces a hardware identity guard, verifies SHA-256 + config
# BEFORE restarting systemd, and validates real service survival after restart.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DAEMON_SRC="${SCRIPT_DIR}/power-saver-tuner.py"
SERVICE_SRC="${SCRIPT_DIR}/power-saver-tuner.service"
SSH_OPTS=(-o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)

DRY_RUN=0
FORCE_HOST=0
CLEANUP_PATHS=()

cleanup_tmp() {
    local p
    for p in ${CLEANUP_PATHS[@]+"${CLEANUP_PATHS[@]}"}; do
        [[ -n "$p" ]] && rm -rf "$p" 2>/dev/null || true
    done
}
trap cleanup_tmp EXIT

usage() {
    cat <<'EOF'
Usage: deploy.sh [--dry-run] [--force-host] <target> [ssh-host]

Deploy power-saver-tuner locally or over SSH, enforce hardware identity, clean
up the legacy resume unit, verify checksums/config before restart, and validate
service health.

Targets:
  laptop              Deploy locally using configs/laptop.conf
  desktop [ssh-host]  Deploy over SSH using configs/desktop.conf (default host: garuda)
  mini-pc [ssh-host]  Deploy over SSH using configs/mini-pc.conf (default host: mini-pc)
  all                 Deploy sequentially to laptop, desktop (garuda), and mini-pc (mini-pc)

Options:
  -n, --dry-run       Validate local files/config and print planned actions without applying changes
      --force-host    Bypass CPU hardware identity guard on the target host
  -h, --help          Show this help message and exit
EOF
}

die() {
    echo "[deploy] ERROR: $*" >&2
    exit 1
}

sha256_of() {
    sha256sum "$1" | awk '{print $1}'
}

expected_cpu_regex_for() {
    case "$1" in
        laptop)  printf '7840U' ;;
        desktop) printf '3700X' ;;
        mini-pc) printf '6900HX' ;;
        *) die "No hardware guard defined for preset: $1" ;;
    esac
}

validate_sources() {
    local conf_src="$1"
    local path
    for path in "$DAEMON_SRC" "$SERVICE_SRC" "$conf_src"; do
        [[ -r "$path" ]] || die "Required source file missing or unreadable: $path"
    done
    python3 -B "$DAEMON_SRC" --validate-config --config "$conf_src" >/dev/null || {
        die "Local configuration validation failed for: $conf_src"
    }
}

# Self-contained installer/verifier executed locally or over SSH via remote-apply.sh.
# Arguments:
#   $1: source directory containing the 3 staged files
#   $2: preset name (laptop | desktop | mini-pc)
#   $3: config filename inside $1 (e.g. laptop.conf)
#   $4..$6: expected SHA-256 digests for (daemon, conf, service)
#   $7: extended regex required against /proc/cpuinfo 'model name'
#   $8: force_host flag (1 to bypass hardware guard, 0 to enforce)
install_and_verify() {
    local src_dir="$1"
    local preset="$2"
    local conf_name="$3"
    local exp_py="$4"
    local exp_conf="$5"
    local exp_svc="$6"
    local expected_cpu_re="$7"
    local force_host="$8"

    local host_name cpu_model dmi_product
    host_name="$(uname -n 2>/dev/null || printf 'unknown')"
    cpu_model="$(awk -F: '/^model name[[:space:]]*:/ {gsub(/^[[:space:]]+/, "", $2); print $2; exit}' /proc/cpuinfo 2>/dev/null || printf 'unknown')"
    dmi_product="$(tr -d '\0\n' < /sys/class/dmi/id/product_name 2>/dev/null || printf 'unknown')"
    echo "[deploy] Target identity: host=${host_name}, product=${dmi_product}, cpu=${cpu_model}"

    if [[ "$force_host" -ne 1 ]]; then
        if ! [[ "$cpu_model" =~ $expected_cpu_re ]]; then
            echo "[deploy] ERROR: Hardware identity mismatch for preset '${preset}': CPU '${cpu_model}' does not match /${expected_cpu_re}/ (pass --force-host to override)." >&2
            return 1
        fi
    else
        echo "[deploy] WARNING: --force-host enabled; bypassing hardware identity check (expected /${expected_cpu_re}/)."
    fi

    local pair src_file dest exp actual
    for pair in \
        "${src_dir}/power-saver-tuner.py:${exp_py}" \
        "${src_dir}/${conf_name}:${exp_conf}" \
        "${src_dir}/power-saver-tuner.service:${exp_svc}"
    do
        src_file="${pair%%:*}"
        exp="${pair##*:}"
        actual="$(sha256sum "$src_file" | awk '{print $1}')"
        if [[ "$actual" != "$exp" ]]; then
            echo "[deploy] ERROR: Staging SHA-256 mismatch on ${src_file} before install: expected ${exp}, got ${actual}" >&2
            return 1
        fi
    done

    if ! python3 -B "${src_dir}/power-saver-tuner.py" --validate-config --config "${src_dir}/${conf_name}"; then
        echo "[deploy] ERROR: Staged config failed validation; aborting before overwriting system files." >&2
        return 1
    fi

    sudo install -m 755 "${src_dir}/power-saver-tuner.py" /usr/local/bin/power-saver-tuner.py
    sudo install -m 644 "${src_dir}/${conf_name}" /etc/power-saver-tuner.conf
    sudo install -m 644 "${src_dir}/power-saver-tuner.service" /etc/systemd/system/power-saver-tuner.service

    for pair in \
        "/usr/local/bin/power-saver-tuner.py:${exp_py}" \
        "/etc/power-saver-tuner.conf:${exp_conf}" \
        "/etc/systemd/system/power-saver-tuner.service:${exp_svc}"
    do
        dest="${pair%%:*}"
        exp="${pair##*:}"
        actual="$(sha256sum "$dest" | awk '{print $1}')"
        if [[ "$actual" != "$exp" ]]; then
            echo "[deploy] ERROR: Destination SHA-256 mismatch on ${dest} before restart: expected ${exp}, got ${actual}" >&2
            return 1
        fi
        echo "[deploy] Verified SHA-256 ${dest}: ${actual}"
    done

    if [[ -e /etc/systemd/system/power-saver-tuner-resume.service ]] || \
       systemctl is-enabled --quiet power-saver-tuner-resume.service 2>/dev/null || \
       systemctl is-active --quiet power-saver-tuner-resume.service 2>/dev/null; then
        sudo systemctl disable --now power-saver-tuner-resume.service >/dev/null 2>&1 || true
        sudo rm -f /etc/systemd/system/power-saver-tuner-resume.service
        echo "[deploy] Removed legacy power-saver-tuner-resume.service"
    fi

    local conflict
    for conflict in tlp.service tuned.service auto-cpufreq.service; do
        if systemctl is-active --quiet "$conflict" 2>/dev/null; then
            echo "[deploy] WARNING: conflicting power management service active: ${conflict}" >&2
        fi
    done

    sudo systemctl enable --now power-profiles-daemon.service
    sudo systemctl daemon-reload
    sudo systemctl reenable power-saver-tuner.service
    sudo systemctl restart power-saver-tuner.service

    local gpu_managed
    gpu_managed="$(python3 -B -c '
import importlib.util, sys
spec = importlib.util.spec_from_file_location("pst", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["pst"] = mod
spec.loader.exec_module(mod)
print("1" if mod.load_config(sys.argv[2]).manages_gpu() else "0")
' /usr/local/bin/power-saver-tuner.py /etc/power-saver-tuner.conf 2>/dev/null || printf '1')"

    if [[ "$gpu_managed" == "0" ]]; then
        local card_dev perf_file cur_dpm
        for card_dev in /sys/class/drm/card[0-9]*/device; do
            [[ -r "${card_dev}/uevent" ]] || continue
            grep -qx 'DRIVER=amdgpu' "${card_dev}/uevent" 2>/dev/null || continue
            perf_file="${card_dev}/power_dpm_force_performance_level"
            [[ -r "$perf_file" ]] || continue
            cur_dpm="$(tr -d '\n' < "$perf_file" 2>/dev/null || true)"
            if [[ "$cur_dpm" == "low" ]]; then
                printf 'auto\n' | sudo tee "$perf_file" >/dev/null
                echo "[deploy] Reset stale GPU 'low' -> 'auto' on $(basename "$(dirname "$card_dev")")"
            fi
        done
    fi

    sleep 2
    local active_state="" sub_state="" main_pid="" n_restarts="" line k v
    while IFS='=' read -r k v; do
        case "$k" in
            ActiveState) active_state="$v" ;;
            SubState)    sub_state="$v" ;;
            MainPID)     main_pid="$v" ;;
            NRestarts)   n_restarts="$v" ;;
        esac
    done < <(systemctl show -p ActiveState,SubState,MainPID,NRestarts power-saver-tuner.service)

    if [[ "$active_state" != "active" || "$sub_state" != "running" ]] || \
       ! [[ "$main_pid" =~ ^[1-9][0-9]*$ ]] || \
       ! [[ "$n_restarts" =~ ^0$ ]]; then
        echo "[deploy] ERROR: Post-restart health check failed (ActiveState=${active_state}, SubState=${sub_state}, MainPID=${main_pid}, NRestarts=${n_restarts})" >&2
        sudo journalctl -u power-saver-tuner.service -n 20 --no-pager >&2 || true
        return 1
    fi

    echo "[deploy] Service status: ${active_state}/${sub_state} (MainPID=${main_pid}, NRestarts=${n_restarts})"
    sudo journalctl -u power-saver-tuner.service -n 8 --no-pager
}

print_dry_run_plan() {
    local target="$1"
    local mode="$2"
    local conf_src="$3"
    local h_py="$4"
    local h_conf="$5"
    local h_svc="$6"
    local expected_cpu_re="$7"

    local guard_note="cpu=/${expected_cpu_re}/"
    if [[ "$FORCE_HOST" -eq 1 ]]; then
        guard_note="${guard_note} (BYPASSED via --force-host)"
    elif [[ "$mode" == "local" ]]; then
        local local_cpu
        local_cpu="$(awk -F: '/^model name[[:space:]]*:/ {gsub(/^[[:space:]]+/, "", $2); print $2; exit}' /proc/cpuinfo 2>/dev/null || printf 'unknown')"
        if [[ "$local_cpu" =~ $expected_cpu_re ]]; then
            guard_note="${guard_note} (local match: OK)"
        else
            guard_note="${guard_note} (local mismatch: '${local_cpu}')"
        fi
    fi

    local gpu_managed
    gpu_managed="$(python3 -B -c '
import importlib.util, sys
spec = importlib.util.spec_from_file_location("pst", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["pst"] = mod
spec.loader.exec_module(mod)
print("1" if mod.load_config(sys.argv[2]).manages_gpu() else "0")
' "$DAEMON_SRC" "$conf_src" 2>/dev/null || printf '1')"

    echo "[dry-run] Target: ${target} (${mode})"
    echo "[dry-run]   guard   : ${guard_note}"
    echo "[dry-run]   config  : --validate-config OK ($(basename "$conf_src"))"
    echo "[dry-run]   power-saver-tuner.py      -> /usr/local/bin/power-saver-tuner.py (0755, sha256=${h_py})"
    echo "[dry-run]   configs/$(basename "$conf_src") -> /etc/power-saver-tuner.conf (0644, sha256=${h_conf})"
    echo "[dry-run]   power-saver-tuner.service -> /etc/systemd/system/power-saver-tuner.service (0644, sha256=${h_svc})"
    echo "[dry-run]   verify  : staging SHA-256 + --validate-config BEFORE sudo install; destination SHA-256 BEFORE restart"
    echo "[dry-run]   cleanup : disable --now & remove legacy power-saver-tuner-resume.service if present"
    echo "[dry-run]   systemd : enable --now power-profiles-daemon, daemon-reload, reenable + restart power-saver-tuner.service"
    if [[ "$gpu_managed" == "0" ]]; then
        echo "[dry-run]   gpu     : reset stale amdgpu 'low' -> 'auto' if found after restart (GPU unmanaged in config)"
    fi
    echo "[dry-run]   health  : sleep 2s + verify ActiveState=active, SubState=running, MainPID>0, NRestarts=0"
}

deploy_local() {
    local preset="laptop"
    local conf_src="${SCRIPT_DIR}/configs/${preset}.conf"
    local expected_cpu_re
    expected_cpu_re="$(expected_cpu_regex_for "$preset")"
    validate_sources "$conf_src"

    local h_py h_conf h_svc
    h_py="$(sha256_of "$DAEMON_SRC")"
    h_conf="$(sha256_of "$conf_src")"
    h_svc="$(sha256_of "$SERVICE_SRC")"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        print_dry_run_plan "$preset" "local" "$conf_src" "$h_py" "$h_conf" "$h_svc" "$expected_cpu_re"
        return 0
    fi

    echo "=== Deploying ${preset} locally ==="
    local stage_dir
    stage_dir="$(mktemp -d "${TMPDIR:-/tmp}/pst-local-deploy.XXXXXX")"
    CLEANUP_PATHS+=("$stage_dir")
    cp "$DAEMON_SRC" "$SERVICE_SRC" "$stage_dir/"
    cp "$conf_src" "${stage_dir}/${preset}.conf"

    install_and_verify "$stage_dir" "$preset" "${preset}.conf" "$h_py" "$h_conf" "$h_svc" "$expected_cpu_re" "$FORCE_HOST"
}

deploy_remote() {
    local preset="$1"
    local ssh_host="$2"
    local conf_src="${SCRIPT_DIR}/configs/${preset}.conf"
    local expected_cpu_re
    expected_cpu_re="$(expected_cpu_regex_for "$preset")"
    validate_sources "$conf_src"

    local h_py h_conf h_svc
    h_py="$(sha256_of "$DAEMON_SRC")"
    h_conf="$(sha256_of "$conf_src")"
    h_svc="$(sha256_of "$SERVICE_SRC")"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        print_dry_run_plan "$preset" "ssh:${ssh_host}" "$conf_src" "$h_py" "$h_conf" "$h_svc" "$expected_cpu_re"
        return 0
    fi

    command -v ssh >/dev/null 2>&1 || die "'ssh' command not found"
    command -v scp >/dev/null 2>&1 || die "'scp' command not found"

    echo "=== Deploying ${preset} over SSH to ${ssh_host} ==="
    local remote_stage
    # Invoke bash -c with single-quoted syntax so remote login shells like fish work cleanly.
    remote_stage="$(ssh "${SSH_OPTS[@]}" "$ssh_host" 'bash -c '\''mktemp -d "$HOME/pst-deploy.XXXXXX"'\''')"
    remote_stage="${remote_stage%$'\r'}"
    [[ "$remote_stage" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "Invalid or empty remote staging directory from ${ssh_host}: '${remote_stage}'"

    local local_tmp remote_runner
    local_tmp="$(mktemp -d "${TMPDIR:-/tmp}/pst-remote-runner.XXXXXX")"
    CLEANUP_PATHS+=("$local_tmp")
    remote_runner="${local_tmp}/remote-apply.sh"
    {
        echo '#!/usr/bin/env bash'
        echo 'set -euo pipefail'
        echo 'STAGE_DIR="$1"'
        echo 'trap '\''rm -rf "$STAGE_DIR"'\'' EXIT'
        echo 'shift'
        declare -f install_and_verify
        echo 'install_and_verify "$STAGE_DIR" "$@"'
    } > "$remote_runner"
    chmod 700 "$remote_runner"

    # Ensure remote staging directory is cleaned up if scp fails before remote-apply.sh runs.
    if ! scp "${SSH_OPTS[@]}" "$DAEMON_SRC" "$SERVICE_SRC" "$conf_src" "$remote_runner" "${ssh_host}:${remote_stage}/"; then
        ssh "${SSH_OPTS[@]}" "$ssh_host" "rm -rf '${remote_stage}'" || true
        die "Failed to copy deployment files to ${ssh_host}:${remote_stage}"
    fi

    # Execute uploaded runner via simple single-quoted args (compatible with fish and POSIX shells)
    # while keeping ssh -t PTY stdin free for sudo password prompts.
    ssh -t "${SSH_OPTS[@]}" "$ssh_host" \
        "bash '${remote_stage}/remote-apply.sh' '${remote_stage}' '${preset}' '${preset}.conf' '${h_py}' '${h_conf}' '${h_svc}' '${expected_cpu_re}' '${FORCE_HOST}'"
}

parse_args() {
    local positional=()
    while [[ $# -gt 0 ]]; do
        case "$1" in
            -n|--dry-run)
                DRY_RUN=1
                shift
                ;;
            --force-host)
                FORCE_HOST=1
                shift
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            -*)
                echo "[deploy] ERROR: Unknown option: $1" >&2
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
        echo "[deploy] ERROR: Expected <target> [ssh-host]" >&2
        usage >&2
        exit 2
    fi

    TARGET="${positional[0]}"
    SSH_HOST_OVERRIDE="${positional[1]:-}"
}

main() {
    parse_args "$@"

    case "$TARGET" in
        laptop)
            if [[ -n "$SSH_HOST_OVERRIDE" ]]; then
                echo "[deploy] ERROR: 'laptop' is local and does not accept [ssh-host]" >&2
                usage >&2
                exit 2
            fi
            deploy_local
            ;;
        desktop)
            deploy_remote "desktop" "${SSH_HOST_OVERRIDE:-garuda}"
            ;;
        mini-pc)
            deploy_remote "mini-pc" "${SSH_HOST_OVERRIDE:-mini-pc}"
            ;;
        all)
            if [[ -n "$SSH_HOST_OVERRIDE" ]]; then
                echo "[deploy] ERROR: 'all' does not accept [ssh-host]" >&2
                usage >&2
                exit 2
            fi
            local child_args=()
            [[ "$DRY_RUN" -eq 1 ]] && child_args+=("--dry-run")
            [[ "$FORCE_HOST" -eq 1 ]] && child_args+=("--force-host")
            local target succeeded=() failed=()
            for target in laptop desktop mini-pc; do
                if bash "${BASH_SOURCE[0]}" ${child_args[@]+"${child_args[@]}"} "$target"; then
                    succeeded+=("$target")
                else
                    failed+=("$target")
                fi
            done
            echo "=== Deployment Summary ==="
            echo "  Succeeded: ${succeeded[*]:-none}"
            echo "  Failed   : ${failed[*]:-none}"
            [[ "${#failed[@]}" -eq 0 ]]
            ;;
        *)
            echo "[deploy] ERROR: Invalid target: $TARGET" >&2
            usage >&2
            exit 2
            ;;
    esac
}

main "$@"
