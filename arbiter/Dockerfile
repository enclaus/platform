# The arbiter image. The same image runs locally (ARBITER_MODE=SIMULATED) and inside an
# Intel TDX enclave on Phala Cloud (ARBITER_MODE=TDX, arbiter/enclave/docker-compose.yml). Build from the repo root:
#   docker build -f arbiter/Dockerfile -t enclaus-arbiter .

FROM node:24-bookworm-slim
ENV NODE_ENV=production

# Foundry (forge + anvil), pinned to the version the tests use. Fetched from the GitHub release and
# checked against a pinned SHA-256 (the ghcr.io image is very slow to pull on some hosts).
ARG FOUNDRY_VERSION=v1.8.3
ARG FOUNDRY_SHA256=7ca48e6ca3cac1bce1403ca67e5bc1dc3bc1fd818199c9957c7165079c228568
# The slim image has no TLS root certificates; forge needs them to download compilers at build time.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL -o /tmp/foundry.tgz "https://github.com/foundry-rs/foundry/releases/download/${FOUNDRY_VERSION}/foundry_${FOUNDRY_VERSION}_linux_amd64.tar.gz" \
 && echo "${FOUNDRY_SHA256}  /tmp/foundry.tgz" | sha256sum -c - \
 && tar -xzf /tmp/foundry.tgz -C /usr/local/bin forge anvil \
 && rm /tmp/foundry.tgz \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN mkdir -p /data && chown node:node /app /data
USER node

# Workspace manifests first so dependency layers are cached between code changes.
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node packages/core/package.json packages/core/
COPY --chown=node:node packages/runner/package.json packages/runner/
COPY --chown=node:node packages/escrow/package.json packages/escrow/
COPY --chown=node:node arbiter/package.json arbiter/
RUN npm ci --omit=dev --workspace @enclaus/arbiter --include-workspace-root=false --no-audit --no-fund

# Download the Solidity compilers at build time, so a check never needs the network for them.
# The enclave version (3.8) runs with outside network cut; tasks must use one of these versions.
RUN mkdir -p /tmp/warm/src \
 && printf '// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract A {}\n' > /tmp/warm/src/A.sol \
 && printf '// SPDX-License-Identifier: MIT\npragma solidity 0.7.6;\ncontract B {}\n' > /tmp/warm/src/B.sol \
 && forge build --root /tmp/warm > /dev/null \
 && rm -rf /tmp/warm

COPY --chown=node:node packages/core/src packages/core/src
COPY --chown=node:node packages/runner/src packages/runner/src
COPY --chown=node:node packages/escrow/src packages/escrow/src
COPY --chown=node:node arbiter/src arbiter/src

ENV ARBITER_PORT=8080 \
    ARBITER_KEY_FILE=/data/arbiter-keys.json \
    ARBITER_MODE=SIMULATED
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "arbiter/src/main.ts"]
