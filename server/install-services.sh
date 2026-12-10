#!/usr/bin/env bash
# Installs the Nexora servers as systemd services that start with the machine, and starts them now. The Linux
# counterpart of install-services.cmd:
#   nexora-ai   the AI server, through its supervisor (127.0.0.1:8680, :8681), so admins can turn it on and off
#   nexora-api  the API server: the web pages, accounts and the admin console (127.0.0.1:8679)
#
#   sudo bash install-services.sh                     install or update both, and start them
#   sudo bash install-services.sh ai                  only the AI server (or: api)
#   sudo bash install-services.sh uninstall [ai|api]  stop and remove
#
# Options:
#   --user NAME         the account the services run as (default: the user who ran sudo)
#   --node PATH         the node to use (default: found on that user's PATH, nvm included)
#   --models-dir DIR    the folder with the GGUF models (sets NEXORA_MODELS_DIR for the AI server)
#   --no-preload        start the AI server without loading the default model
#
# Run it again after moving this folder or upgrading Node.js. Logs: journalctl -u nexora-ai -f (or nexora-api).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
unit_dir="${NEXORA_UNIT_DIR:-/etc/systemd/system}"

original_args=("$@")
action=install
which=all
run_user=""
node=""
models_dir=""
preload=""
llama_missing=""
while [ $# -gt 0 ]; do
	case "$1" in
		install) action=install ;;
		uninstall) action=uninstall ;;
		ai|api|all) which="$1" ;;
		--user) run_user="${2:?--user needs a name}"; shift ;;
		--node) node="${2:?--node needs a path}"; shift ;;
		--models-dir) models_dir="${2:?--models-dir needs a folder}"; shift ;;
		--no-preload) preload="--no-preload" ;;
		-h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) echo "Unknown argument: $1 (see --help)" >&2; exit 2 ;;
	esac
	shift
done

say() { printf '%s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
	command -v sudo >/dev/null || die "Run this as root."
	say "Asking for administrator rights..."
	# Keep the caller as SUDO_USER, so the services run as them.
	exec sudo bash "$0" ${original_args[@]+"${original_args[@]}"}
fi
command -v systemctl >/dev/null || die "systemd was not found. On a system without it, run start-ai-server.cmd's equivalents by hand: node ai-server/src/supervisor.mjs and node api-server/scripts/start.mjs."

services=()
case "$which" in
	all) services=(nexora-ai nexora-api) ;;
	ai) services=(nexora-ai) ;;
	api) services=(nexora-api) ;;
esac

if [ "$action" = uninstall ]; then
	for service in "${services[@]}"; do
		if [ -f "$unit_dir/$service.service" ]; then
			systemctl disable --now "$service" >/dev/null 2>&1 || true
			rm -f "$unit_dir/$service.service"
			say "$service removed."
		else
			say "$service is not installed."
		fi
	done
	systemctl daemon-reload
	exit 0
fi

# --- Who the services run as, and which node -------------------------------------------------------

run_user="${run_user:-${SUDO_USER:-}}"
if [ -z "$run_user" ] || [ "$run_user" = root ]; then
	run_user=root
	warn "The services will run as root. Better: run this with sudo from your own account, or pass --user NAME."
fi
id "$run_user" >/dev/null 2>&1 || die "There is no user called $run_user."
as_user() { if [ "$run_user" = root ]; then "$@"; else sudo -u "$run_user" -H "$@"; fi; }

if [ -z "$node" ]; then
	node="$(command -v node 2>/dev/null || true)"
	if [ -z "$node" ] || ! as_user test -x "$node"; then
		# nvm and similar put node on the user's PATH only in their login shell.
		node="$(as_user bash -lic 'command -v node' 2>/dev/null | tail -n 1 || true)"
	fi
fi
[ -n "$node" ] && [ -x "$node" ] || die "Node.js was not found for $run_user. Install Node.js 22.18 or later, or pass --node /path/to/node."
node="$(readlink -f "$node")"
node_version="$("$node" -p 'process.versions.node')"
"$node" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
	|| die "Node.js $node_version at $node is too old: Nexora needs 22.18 or later."

as_user test -r "$here/ai-server/src/supervisor.mjs" \
	|| die "$run_user cannot read $here. Put this folder where $run_user can read it (e.g. /opt/nexora), or pass --user."

# systemd treats % as a specifier: escape it in paths.
esc() { printf '%s' "${1//%/%%}"; }

listening() {
	local port="$1"
	if command -v ss >/dev/null; then
		[ -n "$(ss -Hltn "sport = :$port" 2>/dev/null)" ]
	else
		"$node" -e 'const s=require("net").connect(+process.argv[1],"127.0.0.1");s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1))' "$port"
	fi
}

# Answers 0 once http://127.0.0.1:PORT/PATH answers at all (a 503 counts: the server is up).
wait_http() {
	local url="$1" seconds="$2"
	"$node" -e '
		const [url, seconds] = [process.argv[1], +process.argv[2]];
		const end = Date.now() + seconds * 1000;
		(async () => {
			while (Date.now() < end) {
				try { await fetch(url, { signal: AbortSignal.timeout(2000) }); process.exit(0); } catch { }
				await new Promise(r => setTimeout(r, 1000));
			}
			process.exit(1);
		})();' "$url" "$seconds"
}

check_ports() {
	local service="$1"; shift
	for port in "$@"; do
		if listening "$port"; then
			die "Port $port is in use by another program (see: ss -ltnp 'sport = :$port'). Stop it (e.g. an AI or API server started by hand, or the API server in Docker: docker compose down), then run this again."
		fi
	done
}

# --- nexora-ai -------------------------------------------------------------------------------------------

install_ai() {
	local dir="$here/ai-server"
	systemctl stop nexora-ai >/dev/null 2>&1 || true

	# Where llama.cpp and the models are: a warning only, as an admin can still fix it and turn the AI server on.
	local found
	found="$(cd "$dir" && as_user env ${models_dir:+NEXORA_MODELS_DIR="$models_dir"} "$node" --input-type=module -e '
		import { loadConfig, discoverModels } from "./src/config.mjs";
		import { existsSync } from "node:fs";
		import { execFileSync } from "node:child_process";
		import { join } from "node:path";
		import { homedir } from "node:os";
		const c = loadConfig();
		const lines = [];
		let llama = c.engine.runtimeDir ? join(c.engine.runtimeDir, "llama-server") : existsSync("runtime/llama-server") ? "runtime/llama-server" : "";
		if (!llama) { try { llama = execFileSync("sh", ["-c", "command -v llama-server"]).toString().trim(); } catch { } }
		if (!llama && existsSync(join(homedir(), ".lmstudio", "extensions", "backends"))) { llama = "LM Studio"; }
		lines.push(llama ? `llama.cpp: ${llama}` : "NO_LLAMA");
		lines.push(c.modelsDir && existsSync(c.modelsDir) ? `models: ${c.modelsDir} (${discoverModels(c).size} found, default ${c.defaultModel})` : `NO_MODELS ${c.modelsDir ?? ""}`);
		console.log(lines.join("\n"));' 2>&1)" || found="NO_CHECK $found"
	case "$found" in
		*NO_CHECK*) warn "Could not check the AI server's configuration: $found" ;;
	esac
	case "$found" in
		*NO_LLAMA*) llama_missing=1; warn "llama-server (a CUDA build of llama.cpp) was not found. Put it in $dir/runtime/, on PATH, or set engine.runtimeDir in ai-server/nexora.config.json; until then the AI server runs but cannot load a model." ;;
	esac
	case "$found" in
		*NO_MODELS*) warn "The models folder (${found##*NO_MODELS }) does not exist on this machine. Pass --models-dir /path/to/models, or set modelsDir in ai-server/nexora.config.json." ;;
	esac

	check_ports nexora-ai 8680 8681

	# State files go next to the code when the user can write there, else in /var/lib/nexora-ai.
	local state_lines="" state_dir_line=""
	if ! as_user test -w "$dir"; then
		state_dir_line="StateDirectory=nexora-ai"
		state_lines=$'Environment=NEXORA_STATE_FILE=/var/lib/nexora-ai/nexora.state.json\nEnvironment=NEXORA_SUPERVISOR_STATE_FILE=/var/lib/nexora-ai/nexora.supervisor.json'
	fi

	cat > "$unit_dir/nexora-ai.service" <<EOF
# Nexora AI server: the supervisor (127.0.0.1:8681), which runs the AI server (127.0.0.1:8680) and llama.cpp.
# Written by $(esc "$here")/install-services.sh; run it again instead of editing this file.

[Unit]
Description=Nexora AI server (supervisor, and the model on the GPU)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$run_user
WorkingDirectory=$(esc "$dir")
${models_dir:+Environment="NEXORA_MODELS_DIR=$(esc "$models_dir")"}
${state_lines}
${state_dir_line}
ExecStart="$(esc "$node")" src/supervisor.mjs ${preload}
Restart=always
RestartSec=5
# Stopping signals the supervisor only; it shuts the AI server and llama.cpp down in order.
KillMode=mixed
TimeoutStopSec=90
# Loading a large model can take minutes, but the supervisor answers at once.
TimeoutStartSec=60

[Install]
WantedBy=multi-user.target
EOF
}

# --- nexora-api ------------------------------------------------------------------------------------------

install_api() {
	local dir="$here/api-server"
	[ -f "$dir/.next/standalone/server.js" ] || die "The API server is not built. Run \"npm install\" and \"npm run build\" in $dir (or copy .next/standalone from a machine where it is built), then run this again."
	if [ -f "$here/.env" ] && grep -Eq '^\s*NEXORA_AI_(SERVER|SUPERVISOR)_URL\s*=.*host\.docker\.internal' "$here/.env"; then
		warn ".env sets NEXORA_AI_SERVER_URL or NEXORA_AI_SUPERVISOR_URL to host.docker.internal, which is for the API server in Docker. Outside Docker, remove those lines (the defaults use 127.0.0.1)."
	fi
	systemctl stop nexora-api >/dev/null 2>&1 || true
	check_ports nexora-api 8679

	# Accounts live in api-server/data: make sure the service's user can write there.
	install -d -o "$run_user" -g "$(id -gn "$run_user")" "$dir/data"
	find "$dir/data" -maxdepth 1 -type f -exec chown "$run_user:$(id -gn "$run_user")" {} +

	cat > "$unit_dir/nexora-api.service" <<EOF
# Nexora API server: the web pages, accounts and the admin console (127.0.0.1:8679). Settings from
# $(esc "$here")/.env when there is one. Written by install-services.sh; run it again instead of editing this file.

[Unit]
Description=Nexora API server (web pages, accounts, admin console)
After=network-online.target nexora-ai.service
Wants=network-online.target

[Service]
Type=simple
User=$run_user
WorkingDirectory=$(esc "$dir")
ExecStart="$(esc "$node")" --no-warnings "--env-file-if-exists=$(esc "$here")/.env" scripts/start.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
}

# --- Install and start ----------------------------------------------------------------------------------

say "Installing for $run_user, with Node.js $node_version ($node), from $here"
for service in "${services[@]}"; do
	case "$service" in
		nexora-ai) install_ai ;;
		nexora-api) install_api ;;
	esac
done
systemctl daemon-reload
failed=0
for service in "${services[@]}"; do
	systemctl enable "$service" >/dev/null 2>&1
	systemctl restart "$service"
	case "$service" in
		nexora-ai) url="http://127.0.0.1:8681/status?lines=1" ;;
		nexora-api) url="http://127.0.0.1:8679/health" ;;
	esac
	if wait_http "$url" 30; then
		say "$service: running, and starts with the machine."
	else
		failed=1
		warn "$service did not answer on ${url%%\?*} within 30 s. See: journalctl -u $service -n 50"
	fi
done

if [[ " ${services[*]} " == *" nexora-api "* ]] && [ "$failed" = 0 ]; then
	say ""
	say "Admin console: http://127.0.0.1:8679/admin (put HTTPS in front of port 8679 for other machines; see README.md)."
fi
if [[ " ${services[*]} " == *" nexora-ai "* ]] && [ "$failed" = 0 ] && [ -z "$preload" ] && [ -z "$llama_missing" ]; then
	say "The AI server is loading the default model, which can take a few minutes. Follow it in the admin console, under Model server."
fi
exit "$failed"
