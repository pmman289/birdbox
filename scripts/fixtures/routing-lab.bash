#!/usr/bin/env bash
# Shared by the BIRD protocol acceptance scripts. The calling scenario owns
# its network, containers, fixture paths and cleanup trap.
prepare_routing_test_tools() {
  local project=$1 directory=$2 image=$3
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    docker build --build-arg "BIRD_VERSION=${BIRD_VERSION:-2.17.5}" -t "$image" "$project/scripts/fixtures/node-installer"
  fi
  mkdir -p "$directory/bin"
  docker run --rm -v "$project/agent:/src:ro" -v "$directory/bin:/out" -w /src -e CGO_ENABLED=0 golang:1.24@sha256:d2d2bc1c84f7e60d7d2438a3836ae7d0c847f4888464e7ec9ba3a1339a1ee804 \
    sh -c 'agent_arch=$(go env GOARCH); go build -trimpath -o "/out/birdbox-agent-$agent_arch" .'
  cp "$project/scripts/fixtures/node-installer/verify.mjs" "$directory/verify.mjs"
}

start_routing_test_controller() {
  local project=$1 directory=$2 controller=$3 network=$4
  shift 4
  docker run -d --name "$controller" --network "$network" "$@" -v "$project:/app:ro" -v "$directory:/verification" -w /app \
    -e NODE_ENV=test -e BIRDBOX_DATABASE_URL=memory: -e BIRDBOX_DATA_DIR=/verification/data -e BIRDBOX_NODES_FILE=/verification/no-nodes.json \
    -e BIRDBOX_HOST=0.0.0.0 -e BIRDBOX_PORT=3000 -e "BIRDBOX_PUBLIC_URL=http://$controller:3000" -e BIRDBOX_SECURE_COOKIE=false \
    -e BIRDBOX_AGENT_BINARY_PATH=/verification/bin node:24-bookworm@sha256:7b559cf7f77d837192392499a850abb1a3d1f49fbc2bd0692d54b212c9e38f6d node --import=tsx src/server.ts >/dev/null
  docker exec "$controller" node --input-type=module -e '
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch("http://127.0.0.1:3000/api/health", {
          signal: AbortSignal.timeout(1500),
        });
        if (response.ok) process.exit(0);
        await response.body?.cancel();
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    console.error("Timed out waiting for the test controller");
    process.exit(1);
  '
}

wait_for_routing_test_systemd() {
  local node=$1 attempt
  for ((attempt=0; attempt<100; attempt++)); do
    if docker exec "$node" test -S /run/systemd/private; then return 0; fi
    sleep .1
  done
  printf 'Timed out waiting for systemd on %s\n' "$node" >&2
  return 1
}
