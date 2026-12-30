# Trusted transfer worker

From the backend with dependencies installed:

```sh
install -d -m 700 /opt/9drive-transfer /opt/9drive-transfer/src /opt/9drive-transfer/node_modules
../scripts/safe-check.sh bun native/stage-worker-source.mjs transfer-direct /opt/9drive-transfer/src
cp -aL node_modules/zod /opt/9drive-transfer/node_modules/zod
```

Set `TRANSFER_REMOTE_URL`, `TRANSFER_REMOTE_TOKEN_FILE`, `NODE_EXTRA_CA_CERTS` and private `TRANSFER_DIRECTORY`. Run `bun src/transfer-direct-worker.ts` from the staged directory without database or provider credentials.
