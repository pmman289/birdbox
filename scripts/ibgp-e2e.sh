#!/usr/bin/env bash
# Disposable Docker/controller/Agent/BIRD lab; no host routing changes.
set -euo pipefail
PROJECT_ROOT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=fixtures/routing-lab.bash
source "$PROJECT_ROOT/scripts/fixtures/routing-lab.bash"
TEST_DIRECTORY=$(mktemp -d /tmp/birdbox-ibgp-e2e.XXXXXX)
TEST_ID="birdbox-ibgp-$(basename "$TEST_DIRECTORY" | tr '[:upper:]' '[:lower:]')"
CONTROLLER="$TEST_ID-controller"
TEST_NODE="$TEST_ID-node"
PEER_NODE="$TEST_ID-peer"
TEST_IMAGE="birdbox-node-installer-e2e:${BIRD_VERSION:-2.17.5}"
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    docker exec "$TEST_NODE" sh -c 'birdc -s /run/bird/bird.ctl show protocols all; birdc -s /run/bird/bird.ctl show route table master4 all; birdc -s /run/bird/bird.ctl show route table master6 all' 2>/dev/null || true
    docker logs --tail 30 "$CONTROLLER" 2>/dev/null || true
    docker exec "$TEST_NODE" journalctl -u birdbox-agent --no-pager -n 20 2>/dev/null || true
  fi
  docker rm -f "$TEST_NODE" "$PEER_NODE" "$CONTROLLER" >/dev/null 2>&1 || true
  docker network rm "$TEST_ID" >/dev/null 2>&1 || true
  rm -rf "$TEST_DIRECTORY"
  exit "$status"
}
trap cleanup EXIT
prepare_routing_test_tools "$PROJECT_ROOT" "$TEST_DIRECTORY" "$TEST_IMAGE"
cp "$PROJECT_ROOT/scripts/fixtures/ibgp-verify.mjs" "$TEST_DIRECTORY/ibgp-verify.mjs"
docker network create "$TEST_ID" >/dev/null
start_routing_test_controller "$PROJECT_ROOT" "$TEST_DIRECTORY" "$CONTROLLER" "$TEST_ID" -p 127.0.0.1::3000
docker exec "$CONTROLLER" node /verification/verify.mjs setup
docker run -d --name "$TEST_NODE" --network "$TEST_ID" --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock --tmpfs /tmp "$TEST_IMAGE" >/dev/null
docker exec -i "$TEST_NODE" sh -c 'cat > /etc/bird/bird.conf' <<'BIRD'
router id 192.0.2.1;
protocol device {}
protocol direct lab_connected { interface "eth0"; ipv4; ipv6; }
BIRD
wait_for_routing_test_systemd "$TEST_NODE"
docker exec "$TEST_NODE" sh -ec 'sysctl -w net.ipv6.conf.eth0.disable_ipv6=0 >/dev/null; ip -6 addr add 2001:db8:44::1/64 dev eth0; sleep 2'
docker exec "$TEST_NODE" systemctl restart bird
docker cp "$TEST_DIRECTORY/first.sh" "$TEST_NODE:/root/install.sh"
docker exec "$TEST_NODE" sh /root/install.sh > "$TEST_DIRECTORY/install.log" 2>&1
docker exec "$CONTROLLER" node /verification/verify.mjs online "$(docker exec "$TEST_NODE" hostname)"
docker exec "$CONTROLLER" node /verification/verify.mjs create
docker run -d --name "$PEER_NODE" --network "$TEST_ID" --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock --tmpfs /tmp "$TEST_IMAGE" >/dev/null
wait_for_routing_test_systemd "$PEER_NODE"
docker exec -i "$PEER_NODE" sh -c 'cat > /etc/bird/bird.conf' <<'BIRD'
router id 192.0.2.2;
protocol device {}
protocol direct lab_connected { interface "eth0"; ipv4; ipv6; }
BIRD
docker exec "$PEER_NODE" sh -ec 'sysctl -w net.ipv6.conf.eth0.disable_ipv6=0 >/dev/null; ip -6 addr add 2001:db8:44::2/64 dev eth0; sleep 2; systemctl restart bird'
PRIMARY_ADDRESS=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$TEST_NODE")
PEER_ADDRESS=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$PEER_NODE")
docker exec "$CONTROLLER" node /verification/ibgp-verify.mjs setup "$PRIMARY_ADDRESS" "$PEER_ADDRESS"
docker cp "$TEST_DIRECTORY/second.sh" "$PEER_NODE:/root/install.sh"
docker exec "$PEER_NODE" sh /root/install.sh > "$TEST_DIRECTORY/second-install.log" 2>&1
docker exec "$CONTROLLER" node /verification/ibgp-verify.mjs verify "$PRIMARY_ADDRESS" "$PEER_ADDRESS" &
VERIFICATION_PID=$!
for ((attempt=0; attempt<150; attempt++)); do
  if [ -f "$TEST_DIRECTORY/bfd-ready" ]; then break; fi
  if ! kill -0 "$VERIFICATION_PID" 2>/dev/null; then wait "$VERIFICATION_PID"; exit 1; fi
  sleep .2
done
test -f "$TEST_DIRECTORY/bfd-ready"
for ((attempt=0; attempt<100; attempt++)); do
  docker exec "$TEST_NODE" birdc -s /run/bird/bird.ctl show bfd sessions > "$TEST_DIRECTORY/bfd-primary.txt"
  docker exec "$PEER_NODE" birdc -s /run/bird/bird.ctl show bfd sessions > "$TEST_DIRECTORY/bfd-peer.txt"
  if grep -qw Up "$TEST_DIRECTORY/bfd-primary.txt" && grep -qw Up "$TEST_DIRECTORY/bfd-peer.txt"; then break; fi
  sleep .2
done
grep -w Up "$TEST_DIRECTORY/bfd-primary.txt"
grep -w Up "$TEST_DIRECTORY/bfd-peer.txt"
touch "$TEST_DIRECTORY/bfd-verified"
wait "$VERIFICATION_PID"
docker exec "$TEST_NODE" sh -c 'bird --version; bird -p -c /etc/bird/bird.conf'
docker exec "$PEER_NODE" bird -p -c /etc/bird/bird.conf
echo "PASS: iBGP real HTTP + two installed Go Agents + BIRD ${BIRD_VERSION:-2.17.5}; dual-stack establishment, real routes, independent endpoints, policy rejection, reviewed apply/CAS, disable/re-enable, scope cleanup and deletion"
