#!/usr/bin/env bash
# Disposable Docker/controller/Agent/BIRD lab; no host routing changes.
set -euo pipefail
PROJECT_ROOT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=fixtures/routing-lab.bash
source "$PROJECT_ROOT/scripts/fixtures/routing-lab.bash"
TEST_DIRECTORY=$(mktemp -d /tmp/birdbox-source-policy-e2e.XXXXXX)
TEST_ID="birdbox-source-policy-$(basename "$TEST_DIRECTORY" | tr '[:upper:]' '[:lower:]')"
CONTROLLER="$TEST_ID-controller"
TEST_NODE="$TEST_ID-node"
TEST_IMAGE="birdbox-node-installer-e2e:${BIRD_VERSION:-2.17.5}"
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    docker exec "$TEST_NODE" sh -c 'birdc -s /run/bird/bird.ctl show protocols all; ip -4 rule show; ip -4 route show table all' 2>/dev/null || true
    docker logs --tail 30 "$CONTROLLER" 2>/dev/null || true
    docker exec "$TEST_NODE" journalctl -u birdbox-agent --no-pager -n 20 2>/dev/null || true
  fi
  docker rm -f "$TEST_NODE" "$CONTROLLER" >/dev/null 2>&1 || true
  docker network rm "$TEST_ID" >/dev/null 2>&1 || true
  rm -rf "$TEST_DIRECTORY"
  exit "$status"
}
trap cleanup EXIT
prepare_routing_test_tools "$PROJECT_ROOT" "$TEST_DIRECTORY" "$TEST_IMAGE"
cp "$PROJECT_ROOT/scripts/fixtures/source-policy-verify.mjs" "$TEST_DIRECTORY/source-policy-verify.mjs"
docker network create "$TEST_ID" >/dev/null
start_routing_test_controller "$PROJECT_ROOT" "$TEST_DIRECTORY" "$CONTROLLER" "$TEST_ID" -p 127.0.0.1::3000
docker exec "$CONTROLLER" node /verification/verify.mjs setup
docker run -d --name "$TEST_NODE" --network "$TEST_ID" --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock --tmpfs /tmp "$TEST_IMAGE" >/dev/null
docker exec -i "$TEST_NODE" sh -c 'cat > /etc/bird/bird.conf' <<'BIRD'
router id 192.0.2.1;
protocol device {}
protocol direct lab_connected { interface "lab0"; ipv4; ipv6; }
BIRD
wait_for_routing_test_systemd "$TEST_NODE"
docker exec "$TEST_NODE" sh -c 'ip link add lab0 type dummy; ip link set lab0 up; ip addr add 192.0.2.1/24 dev lab0; ip -6 addr add 2001:db8:ff::1/64 dev lab0; sleep 2'
docker exec "$TEST_NODE" systemctl restart bird
docker cp "$TEST_DIRECTORY/first.sh" "$TEST_NODE:/root/install.sh"
docker exec "$TEST_NODE" sh /root/install.sh > "$TEST_DIRECTORY/install.log" 2>&1
docker exec "$CONTROLLER" node /verification/verify.mjs online "$(docker exec "$TEST_NODE" hostname)"
docker exec "$CONTROLLER" node /verification/verify.mjs create
docker exec "$TEST_NODE" sh -ec 'ip addr add 198.18.120.1/32 dev lo; ip addr add 198.18.120.2/32 dev lo'
docker cp "$PROJECT_ROOT/scripts/fixtures/source-policy-check.mjs" "$TEST_NODE:/root/check-source.mjs"
for action in create edit disable enable delete; do
  docker exec "$CONTROLLER" node /verification/source-policy-verify.mjs "$action"
  docker cp "$TEST_DIRECTORY/source.json" "$TEST_NODE:/root/source.json"
  state=enabled
  if [ "$action" = disable ] || [ "$action" = delete ]; then state=disabled; fi
  docker exec "$TEST_NODE" node /root/check-source.mjs "$state"
  # Simulate a reboot losing kernel rules while the controller is unavailable.
  # Only the installed Agent and its persisted snapshot can restore the rules.
  docker exec "$TEST_NODE" systemctl stop birdbox-agent
  docker exec "$TEST_NODE" node /root/check-source.mjs clear-rules
  docker network disconnect "$TEST_ID" "$TEST_NODE"
  # The lab deliberately restarts faster than systemd's normal restart limit.
  docker exec "$TEST_NODE" systemctl reset-failed birdbox-agent
  docker exec "$TEST_NODE" systemctl start birdbox-agent
  docker exec "$TEST_NODE" node /root/check-source.mjs "$state"
  docker network connect "$TEST_ID" "$TEST_NODE"
  echo "PASS: offline installed Agent restart after $action restores only acknowledged rules (disabled/deleted rules stay absent)"
done
docker exec "$TEST_NODE" sh -c 'bird --version; bird -p -c /etc/bird/bird.conf'
echo "PASS: source policy real HTTP + installed Go Agent + BIRD ${BIRD_VERSION:-2.17.5}; Debian 12; reviewed allocations, internal Pipe copy, actual kernel routes/rules and source lookup, edit/disable/re-enable/delete, offline Agent restart/rule loss recovery; isolated Docker network"
