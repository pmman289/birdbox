#!/usr/bin/env bash
# Destructive integration tests belong only in a disposable lab with a trusted SSH alias.
set -euo pipefail
umask 077

SSH_TARGET=${IRR_E2E_SSH_TARGET:?请设置 IRR_E2E_SSH_TARGET 为隔离测试节点的 SSH Host 别名}
[[ $SSH_TARGET =~ ^[a-zA-Z0-9_][a-zA-Z0-9._-]*$ ]] || { echo "请使用预配置并验证过的 SSH Host 别名" >&2; exit 2; }
SSH_SETTINGS=$(ssh -T -G "$SSH_TARGET")
SSH_HOST=$(awk '$1 == "hostname" { print $2; exit }' <<< "$SSH_SETTINGS")
SSH_PORT=$(awk '$1 == "port" { print $2; exit }' <<< "$SSH_SETTINGS")
[[ $SSH_HOST =~ ^[A-Za-z0-9_.:-]+$ && $SSH_PORT =~ ^[0-9]+$ ]] || exit 2
LAB_SCRIPT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/fixtures/irr-node-lab.bash
RUN_ID=$(openssl rand -hex 8)
REMOTE_ROOT="/var/lib/birdbox-irr-$RUN_ID"
REMOTE_RUN="/run/birdbox-irr-$RUN_ID/bird"
REMOTE_USER="bbirr$RUN_ID"
TEST_PASSWORD=$(openssl rand -hex 24)
PORT=${IRR_E2E_PORT:-31988}
[[ $PORT =~ ^[0-9]{1,5}$ ]] || exit 2
((10#$PORT > 0 && 10#$PORT <= 65535)) || exit 2
SERVER_PID=
LOCAL_BIRD_PID=
REMOTE_STARTED=0

remote_lab() {
  local action=$1 value=${2:-}
  [[ $action =~ ^[a-z]+$ && $value =~ ^[A-Za-z0-9+/=_]*$ ]] || return 2
  ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "$SSH_TARGET" bash -s -- "$RUN_ID" "$action" "$value" < "$LAB_SCRIPT"
}

cleanup() {
  local status=$?
  set +e
  if [[ -n $SERVER_PID ]]; then
    kill -TERM "$SERVER_PID" 2>/dev/null
    wait "$SERVER_PID" 2>/dev/null
  fi
  if [[ $LOCAL_BIRD_PID =~ ^[1-9][0-9]*$ && -r /proc/$LOCAL_BIRD_PID/cmdline ]] &&
      grep -Fzxq -- "$ROOT/run/bird.ctl" "/proc/$LOCAL_BIRD_PID/cmdline"; then
    kill -TERM "$LOCAL_BIRD_PID" 2>/dev/null
  fi
  if ((REMOTE_STARTED)) && ! remote_lab destroy; then
    printf '远端实验清理失败，请核对实验标识 %s\n' "$RUN_ID" >&2
    status=1
  fi
  rm -rf -- "$ROOT"
  exit "$status"
}

ROOT=$(mktemp -d /tmp/birdbox-irr-scheduler-e2e.XXXXXXXX)
trap cleanup EXIT
chmod 0711 "$ROOT"
install -d -m 0700 "$ROOT/fakebin" "$ROOT/data" "$ROOT/data/ssh"
install -d -o bird -g bird -m 0750 "$ROOT/runtime" "$ROOT/run"
ssh-keygen -q -t ed25519 -N '' -C birdbox-controller -f "$ROOT/data/ssh/id_ed25519"
PUBLIC_KEY=$(cut -d' ' -f2 "$ROOT/data/ssh/id_ed25519.pub")
KNOWN_HOST=$SSH_HOST
if [[ $SSH_PORT != 22 ]]; then KNOWN_HOST="[$SSH_HOST]:$SSH_PORT"; fi
REMOTE_STARTED=1
remote_lab create "$PUBLIC_KEY" | awk -v host="$KNOWN_HOST" '
  $1 ~ /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa)$/ && $2 ~ /^[a-zA-Z0-9+\/=]+$/ { print host, $1, $2 }
' > "$ROOT/data/ssh/known_hosts"
test -s "$ROOT/data/ssh/known_hosts"
chmod 0600 "$ROOT/data/ssh/id_ed25519" "$ROOT/data/ssh/known_hosts"

printf '%s\n' 'router id 192.0.2.10;' 'protocol device {}' > "$ROOT/runtime/bird.conf"
chown bird:bird "$ROOT/runtime/bird.conf"
chmod 0640 "$ROOT/runtime/bird.conf"
/usr/sbin/bird -c "$ROOT/runtime/bird.conf" -s "$ROOT/run/bird.ctl" -P "$ROOT/run/bird.pid" -u bird -g bird
LOCAL_BIRD_PID=$(cat "$ROOT/run/bird.pid")
for _ in $(seq 1 50); do [ -S "$ROOT/run/bird.ctl" ] && break; sleep .1; done
test -S "$ROOT/run/bird.ctl"

cat > "$ROOT/fakebin/bgpq4" <<'SCRIPT'
#!/bin/sh
set -eu
# bgpq4 receives only PATH and LC_ALL from the controller.
state="$(dirname "$0")/../bgpq-count"
count=0
[ ! -r "$state" ] || count=$(cat "$state")
count=$((count + 1))
printf '%s\n' "$count" > "$state"
if [ "$count" -eq 1 ]; then prefix=192.0.2.0/24
elif [ "$count" -eq 2 ]; then prefix=198.51.100.0/24
else echo 'simulated IRR failure' >&2; exit 1
fi
printf '{"birdbox_prefixes":[{"prefix":"%s","exact":true}]}\n' "$prefix"
SCRIPT
chmod 0755 "$ROOT/fakebin/bgpq4"

cat > "$ROOT/data/inventory.json" <<JSON
{
  "version": 27,
  "nodes": [
    {
      "id": "local_e2e", "kind": "managed-node", "name": "Local E2E",
      "transport": "local", "sshHost": null, "sshPort": null, "sshUser": null,
      "sshIdentity": "default", "deploymentMode": "legacy",
      "mainConfigPath": "$ROOT/runtime/bird.conf", "generatedConfigPath": "$ROOT/runtime/bird.conf",
      "socketPath": "$ROOT/run/bird.ctl", "routerId": "192.0.2.10", "listenPort": 179
    },
    {
      "id": "remote_e2e", "kind": "managed-node", "name": "Remote E2E",
      "transport": "ssh", "sshHost": "$SSH_HOST", "sshPort": $SSH_PORT, "sshUser": "$REMOTE_USER",
      "sshIdentity": "managed", "deploymentMode": "include",
      "mainConfigPath": "$REMOTE_ROOT/main.conf", "generatedConfigPath": "$REMOTE_ROOT/generated.conf",
      "socketPath": "$REMOTE_RUN/bird.ctl", "routerId": "192.0.2.20", "listenPort": 179
    }
  ],
  "peers": [], "defines": [], "functions": [], "filters": [], "rpki": [],
  "staticProtocols": [], "sourcePolicies": [], "sessions": [], "ibgpDomains": []
}
JSON

PATH="$ROOT/fakebin:$PATH" \
NODE_ENV=test BIRDBOX_DATABASE_URL=memory: \
BIRDBOX_DATA_DIR="$ROOT/data" BIRDBOX_NODES_FILE="$ROOT/nodes.json" BIRDBOX_SSH_KEY_PATH="$ROOT/data/ssh/id_ed25519" BIRDBOX_KNOWN_HOSTS_PATH="$ROOT/data/ssh/known_hosts" \
BIRDBOX_HOST=127.0.0.1 BIRDBOX_PORT="$PORT" \
BIRDBOX_RUNTIME_DIR="$ROOT/runtime" BIRDBOX_SOCKET_PATH="$ROOT/run/bird.ctl" BIRDBOX_PID_PATH="$ROOT/run/bird.pid" \
BIRDBOX_IRR_MIN_REFRESH_INTERVAL_SECONDS=1 BIRDBOX_IRR_SCHEDULER_INTERVAL_MS=250 \
BIRDBOX_SETUP_TOKEN="$RUN_ID" \
./node_modules/.bin/tsx src/server.ts > "$ROOT/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 100); do
  kill -0 "$SERVER_PID"
  curl -fsS "http://127.0.0.1:$PORT/api/ready" >/dev/null 2>&1 && break
  sleep .1
done
kill -0 "$SERVER_PID"
curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null
curl -fsS -c "$ROOT/cookies" -H 'content-type: application/json' \
  -d "{\"setupToken\":\"$RUN_ID\",\"password\":\"$TEST_PASSWORD\",\"confirmation\":\"$TEST_PASSWORD\"}" \
  "http://127.0.0.1:$PORT/api/auth/setup" >/dev/null

CREATE=$(curl -fsS -b "$ROOT/cookies" -H 'content-type: application/json' \
  -d '{"nodeIds":null,"label":"IRR scheduler E2E","name":"IRR_E2E_V4","type":"cidr4","enabled":true,"entrySource":{"kind":"irr-as-set","asSet":"AS219332:AS-PMMAN","server":"rr.ntt.net","databases":[],"refreshIntervalSeconds":2,"prefixLimit":100,"allowMoreSpecific":false},"entries":["203.0.113.0/24"]}' \
  "http://127.0.0.1:$PORT/api/defines")
DEFINE_ID=$(node -e 'const x=JSON.parse(process.argv[1]); if(x.resource.entries[0]!=="192.0.2.0/24")process.exit(1); process.stdout.write(x.resource.id)' "$CREATE")

LOCAL_LINK="$ROOT/runtime/resources/define_${DEFINE_ID}.conf"
[[ $DEFINE_ID =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || exit 1
test "$(grep -c '192.0.2.0/24' "$LOCAL_LINK")" -eq 1
remote_lab before "$DEFINE_ID"
LOCAL_FIRST=$(readlink "$LOCAL_LINK")
REMOTE_FIRST=$(remote_lab link "$DEFINE_ID")

sleep 1
test "$(cat "$ROOT/bgpq-count")" -eq 1
test "$(readlink "$LOCAL_LINK")" = "$LOCAL_FIRST"
test "$(remote_lab link "$DEFINE_ID")" = "$REMOTE_FIRST"

for _ in $(seq 1 30); do
  [ "$(cat "$ROOT/bgpq-count")" -ge 2 ] && grep -q '198.51.100.0/24' "$LOCAL_LINK" \
    && remote_lab after "$DEFINE_ID" && break
  sleep .25
done
test "$(cat "$ROOT/bgpq-count")" -ge 2
grep -q '198.51.100.0/24' "$LOCAL_LINK"
remote_lab after "$DEFINE_ID"
LOCAL_SECOND=$(readlink "$LOCAL_LINK")
REMOTE_SECOND=$(remote_lab link "$DEFINE_ID")
test "$LOCAL_FIRST" != "$LOCAL_SECOND"
test "$REMOTE_FIRST" != "$REMOTE_SECOND"

for _ in $(seq 1 30); do [ "$(cat "$ROOT/bgpq-count")" -ge 3 ] && break; sleep .25; done
test "$(cat "$ROOT/bgpq-count")" -ge 3
sleep 1
test "$(cat "$ROOT/bgpq-count")" -eq 3
test "$(readlink "$LOCAL_LINK")" = "$LOCAL_SECOND"
test "$(remote_lab link "$DEFINE_ID")" = "$REMOTE_SECOND"
grep -q '198.51.100.0/24' "$LOCAL_LINK"
remote_lab after "$DEFINE_ID"

LOCAL_CHECK=$(birdc -s "$ROOT/run/bird.ctl" 'configure check')
REMOTE_CHECK=$(remote_lab check)
DASHBOARD=$(curl -fsS -b "$ROOT/cookies" "http://127.0.0.1:$PORT/api/dashboard")
node -e 'const x=JSON.parse(process.argv[1]); const d=x.inventory.defines[0]; if(d.entries[0]!=="198.51.100.0/24"||d.sync.status!=="error"||!d.sync.error.includes("simulated IRR failure"))process.exit(1); console.log(JSON.stringify({entries:d.entries,status:d.sync.status,error:d.sync.error,contentHash:d.sync.contentHash,lastSuccessAt:d.sync.lastSuccessAt,nextRefreshAt:d.sync.nextRefreshAt}))' "$DASHBOARD"
printf 'local_first=%s\nlocal_second=%s\nremote_first=%s\nremote_second=%s\nlocal_check=%s\nremote_check=%s\nbgpq_calls=%s\n' \
  "$LOCAL_FIRST" "$LOCAL_SECOND" "$REMOTE_FIRST" "$REMOTE_SECOND" "$LOCAL_CHECK" "$REMOTE_CHECK" "$(cat "$ROOT/bgpq-count")"
