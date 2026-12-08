# Kestrel's paid scan API (x402). Same base as the arbiter: Node 24 + Foundry, compilers warmed.
# Build from the repo root:
#   docker build -f scan-api/Dockerfile -t enclaus-scan-api:0.1.0 .
# Run (env file holds SCAN_CHAIN_RPC_URL, SCAN_PAY_TO, SCAN_PUBLIC_URL; the relayer key is created in /data):
#   docker run -d --name enclaus-scan-api --memory 400m --cpus 1 -p 127.0.0.1:8090:8090 \
#     --env-file scan.env -v enclaus-scan-data:/data enclaus-scan-api:0.1.0
# On the VPS it runs from compose.yml instead (joins the Enclaus tunnel network).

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
COPY --chown=node:node packages/kestrel/package.json packages/kestrel/
COPY --chown=node:node scan-api/package.json scan-api/
RUN npm ci --omit=dev --workspace @enclaus/scan-api --include-workspace-root=false --no-audit --no-fund

# Download the Solidity compilers at build time, so a scan never needs the network for them.
# 0.4.26 and 0.5.17 since 2026-12-08: old verified contracts with ^0.4.x / ^0.5.x pragmas.
RUN mkdir -p /tmp/warm/src \
 && printf '// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract A {}\n' > /tmp/warm/src/A.sol \
 && printf '// SPDX-License-Identifier: MIT\npragma solidity 0.7.6;\ncontract B {}\n' > /tmp/warm/src/B.sol \
 && printf 'pragma solidity 0.5.17;\ncontract C {}\n' > /tmp/warm/src/C.sol \
 && printf 'pragma solidity 0.4.26;\ncontract D {}\n' > /tmp/warm/src/D.sol \
 && forge build --root /tmp/warm > /dev/null \
 && rm -rf /tmp/warm

COPY --chown=node:node packages/core/src packages/core/src
COPY --chown=node:node packages/runner/src packages/runner/src
COPY --chown=node:node packages/kestrel/src packages/kestrel/src
COPY --chown=node:node scan-api/src scan-api/src

ENV SCAN_PORT=8090     SCAN_KEY_FILE=/data/relayer-key.txt
VOLUME /data
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8090/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scan-api/src/main.ts"]
