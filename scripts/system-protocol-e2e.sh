#!/usr/bin/env bash
# Disposable Docker/controller/Agent/BIRD lab; no host routing changes.
set -euo pipefail
PROJECT_ROOT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=fixtures/routing-lab.bash
source "$PROJECT_ROOT/scripts/fixtures/routing-lab.bash"
TEST_DIRECTORY=$(mktemp -d /tmp/birdbox-system-e2e.XXXXXX)
TEST_ID="birdbox-system-$(basename "$TEST_DIRECTORY" | tr '[:upper:]' '[:lower:]')"
CONTROLLER="$TEST_ID-controller"
TEST_NODE="$TEST_ID-node"
TEST_IMAGE="birdbox-node-installer-e2e:${BIRD_VERSION:-2.17.5}"
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    docker exec "$TEST_NODE" sh -c 'birdc -s /run/bird/bird.ctl show protocols all; birdc -s /run/bird/bird.ctl show route table sys_business4 all; ip -4 route show table 121; ip -6 route show table 121' 2>/dev/null || true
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
cp "$PROJECT_ROOT/scripts/fixtures/system-protocol-verify.mjs" "$TEST_DIRECTORY/system-protocol-verify.mjs"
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
docker exec "$TEST_NODE" sh -c 'ip link add lab1 type dummy; ip link set lab1 up; ip addr add 198.19.0.1/24 dev lab1; ip -6 addr add 2001:db8:dd::1/64 dev lab1; sleep 2'
docker exec "$CONTROLLER" node /verification/system-protocol-verify.mjs create
docker exec "$TEST_NODE" sh -c 'ip -4 route show table 121 | grep -q "blackhole 198.18.20.0/24.*metric 42"; ip -6 route show table 121 | grep -q "blackhole 2001:db8:20::/48.*metric 42"; ip link set lab1 down'
docker exec "$CONTROLLER" node /verification/system-protocol-verify.mjs link-down
docker exec "$TEST_NODE" sh -c 'ip link set lab1 up; sleep 2; ip -4 route add 203.0.113.0/24 via 198.19.0.2 dev lab1 table 121 proto 99; ip -6 route add 2001:db8:99::/48 via 2001:db8:dd::2 dev lab1 onlink table 121 proto 99'
docker exec "$CONTROLLER" node /verification/system-protocol-verify.mjs policies
docker exec "$TEST_NODE" sh -c '! ip -4 route show table 121 | grep -q "blackhole 198.18.20.0/24"; ip -6 route show table 121 | grep -q "blackhole 2001:db8:20::/48"'
docker exec "$CONTROLLER" node /verification/system-protocol-verify.mjs cleanup
docker exec "$TEST_NODE" sh -c '! ip -6 route show table 121 | grep -q "blackhole 2001:db8:20::/48"; bird --version; bird -p -c /etc/bird/bird.conf'
echo "PASS: Direct / Kernel real HTTP + Agent RPC + native BIRD ${BIRD_VERSION:-2.17.5}; Debian 12; IPv4/IPv6; check link; independent policies; actual Linux table installation/removal; private Docker network"
