#!/usr/bin/env bash
# Unified one-command deployment script for power-saver-tuner.
# Installs the daemon script, machine-specific config, and systemd units either
# locally (laptop) or remotely over SSH (desktop, mini-pc), then verifies SHA-256
# checksums and systemd service health.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DAEMON_SRC="${SCRIPT_DIR}/power-saver-tuner.py"
SERVICE_SRC="${SCRIPT_DIR}/power-saver-tuner.service"
RESUME_SRC="${SCRIPT_DIR}/power-saver-tuner-resume.service"

DRY_RUN=0

usage() {
    cat <<'EOF'
Usage: deploy.sh [--dry-run] <target> [ssh-host]

Deploy power-saver-tuner locally or over SSH, migrate systemd units, and verify checksums.

Targets:
  laptop              Deploy locally using configs/laptop.conf
  desktop [ssh-host]  Deploy over SSH using configs/desktop.conf (default host: garuda)
  mini-pc [ssh-host]  Deploy over SSH using configs/mini-pc.conf (default host: mini-pc)
  all                 Deploy sequentially to laptop, desktop (garuda), and mini-pc (mini-pc)

Options:
  -n, --dry-run       Validate files and print planned actions/checksums without applying changes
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

validate_sources() {
    local conf_src="$1"
    local path
    for path in "$DAEMON_SRC" "$SERVICE_SRC" "$RESUME_SRC" "$conf_src"; do
        [[ -r "$path" ]] || die "Required source file missing or unreadable: $path"
    done
}

# Shared installation, systemd migration, checksum verification, and status check.
# Arguments:
#   $1: source directory containing the 4 staged files
#   $2: config filename inside $1 (e.g. laptop.conf)
#   $3..$6: expected SHA-256 digests for (daemon, conf, service, resume.service)
install_and_verify() {
    local src_dir="$1"
    local conf_name="$2"
    local exp_py="$3"
    local exp_conf="$4"
    local exp_svc="$5"
    local exp_rsvc="$6"

    sudo install -m 755 "${src_dir}/power-saver-tuner.py" /usr/local/bin/power-saver-tuner.py
    sudo install -m 644 "${src_dir}/${conf_name}" /etc/power-saver-tuner.conf
    sudo install -m 644 "${src_dir}/power-saver-tuner.service" /etc/systemd/system/power-saver-tuner.service
    sudo install -m 644 "${src_dir}/power-saver-tuner-resume.service" /etc/systemd/system/power-saver-tuner-resume.service

    sudo systemctl enable --now power-profiles-daemon.service
    sudo systemctl daemon-reload
    sudo systemctl reenable power-saver-tuner.service
    sudo systemctl restart power-saver-tuner.service
    sudo systemctl enable power-saver-tuner-resume.service

    local actual
    for pair in \
        "/usr/local/bin/power-saver-tuner.py:${exp_py}" \
        "/etc/power-saver-tuner.conf:${exp_conf}" \
        "/etc/systemd/system/power-saver-tuner.service:${exp_svc}" \
        "/etc/systemd/system/power-saver-tuner-resume.service:${exp_rsvc}"
    do
        local dest="${pair%%:*}"
        local exp="${pair##*:}"
        actual="$(sha256sum "$dest" | awk '{print $1}')"
        if [[ "$actual" != "$exp" ]]; then
            echo "[deploy] ERROR: SHA-256 mismatch on ${dest}: expected ${exp}, got ${actual}" >&2
            return 1
        fi
        echo "[deploy] Verified SHA-256 ${dest}: ${actual}"
    done

    sudo systemctl is-active --quiet power-saver-tuner.service || {
        echo "[deploy] ERROR: power-saver-tuner.service is not active" >&2
        return 1
    }
    sudo systemctl is-enabled --quiet power-saver-tuner-resume.service || {
        echo "[deploy] ERROR: power-saver-tuner-resume.service is not enabled" >&2
        return 1
    }

    echo "[deploy] Service status: active ($(systemctl is-active power-saver-tuner.service)), resume ($(systemctl is-enabled power-saver-tuner-resume.service))"
    sudo journalctl -u power-saver-tuner.service -n 8 --no-pager
}

print_dry_run_plan() {
    local target="$1"
    local mode="$2"
    local conf_src="$3"
    local h_py="$4"
    local h_conf="$5"
    local h_svc="$6"
    local h_rsvc="$7"

    echo "[dry-run] Target: ${target} (${mode})"
    echo "[dry-run]   power-saver-tuner.py          -> /usr/local/bin/power-saver-tuner.py (0755, sha256=${h_py})"
    echo "[dry-run]   configs/$(basename "$conf_src") -> /etc/power-saver-tuner.conf (0644, sha256=${h_conf})"
    echo "[dry-run]   power-saver-tuner.service     -> /etc/systemd/system/power-saver-tuner.service (0644, sha256=${h_svc})"
    echo "[dry-run]   power-saver-tuner-resume.service -> /etc/systemd/system/power-saver-tuner-resume.service (0644, sha256=${h_rsvc})"
    echo "[dry-run]   systemd: enable --now power-profiles-daemon, daemon-reload, reenable + restart power-saver-tuner.service, enable power-saver-tuner-resume.service"
}

deploy_local() {
    local preset="laptop"
    local conf_src="${SCRIPT_DIR}/configs/${preset}.conf"
    validate_sources "$conf_src"

    local h_py h_conf h_svc h_rsvc
    h_py="$(sha256_of "$DAEMON_SRC")"
    h_conf="$(sha256_of "$conf_src")"
    h_svc="$(sha256_of "$SERVICE_SRC")"
    h_rsvc="$(sha256_of "$RESUME_SRC")"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        print_dry_run_plan "$preset" "local" "$conf_src" "$h_py" "$h_conf" "$h_svc" "$h_rsvc"
        return 0
    fi

    echo "=== Deploying ${preset} locally ==="
    local stage_dir
    stage_dir="$(mktemp -d "${TMPDIR:-/tmp}/pst-local-deploy.XXXXXX")"
    trap "rm -rf $(printf '%q' "$stage_dir"); trap - RETURN" RETURN
    cp "$DAEMON_SRC" "$SERVICE_SRC" "$RESUME_SRC" "$stage_dir/"
    cp "$conf_src" "${stage_dir}/${preset}.conf"

    install_and_verify "$stage_dir" "${preset}.conf" "$h_py" "$h_conf" "$h_svc" "$h_rsvc"
}

deploy_remote() {
    local preset="$1"
    local ssh_host="$2"
    local conf_src="${SCRIPT_DIR}/configs/${preset}.conf"
    validate_sources "$conf_src"

    local h_py h_conf h_svc h_rsvc
    h_py="$(sha256_of "$DAEMON_SRC")"
    h_conf="$(sha256_of "$conf_src")"
    h_svc="$(sha256_of "$SERVICE_SRC")"
    h_rsvc="$(sha256_of "$RESUME_SRC")"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        print_dry_run_plan "$preset" "ssh:${ssh_host}" "$conf_src" "$h_py" "$h_conf" "$h_svc" "$h_rsvc"
        return 0
    fi

    command -v ssh >/dev/null 2>&1 || die "'ssh' command not found"
    command -v scp >/dev/null 2>&1 || die "'scp' command not found"

    echo "=== Deploying ${preset} over SSH to ${ssh_host} ==="
    local remote_stage
    # Invoke bash -c with single-quoted syntax so remote login shells like fish work cleanly.
    remote_stage="$(ssh "$ssh_host" 'bash -c '\''mktemp -d "$HOME/pst-deploy.XXXXXX"'\''')"
    remote_stage="${remote_stage%$'\r'}"
    [[ "$remote_stage" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "Invalid or empty remote staging directory from ${ssh_host}: '${remote_stage}'"

    local local_tmp remote_runner
    local_tmp="$(mktemp -d "${TMPDIR:-/tmp}/pst-remote-runner.XXXXXX")"
    trap "rm -rf $(printf '%q' "$local_tmp"); trap - RETURN" RETURN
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
    if ! scp "$DAEMON_SRC" "$SERVICE_SRC" "$RESUME_SRC" "$conf_src" "$remote_runner" "${ssh_host}:${remote_stage}/"; then
        ssh "$ssh_host" "rm -rf '${remote_stage}'" || true
        die "Failed to copy deployment files to ${ssh_host}:${remote_stage}"
    fi
    rm -rf "$local_tmp"

    # Execute uploaded runner via simple single-quoted args (compatible with fish and POSIX shells)
    # while keeping ssh -t PTY stdin free for sudo password prompts.
    ssh -t "$ssh_host" "bash '${remote_stage}/remote-apply.sh' '${remote_stage}' '${preset}.conf' '${h_py}' '${h_conf}' '${h_svc}' '${h_rsvc}'"
}

parse_args() {
    local positional=()
    while [[ $# -gt 0 ]]; do
        case "$1" in
            -n|--dry-run)
                DRY_RUN=1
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
            deploy_local
            deploy_remote "desktop" "garuda"
            deploy_remote "mini-pc" "mini-pc"
            ;;
        *)
            echo "[deploy] ERROR: Invalid target: $TARGET" >&2
            usage >&2
            exit 2
            ;;
    esac
}

main "$@"
