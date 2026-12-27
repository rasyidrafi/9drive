# Offline upload benchmark

From `9drive/frontend`, run `../scripts/safe-check.sh bun run tests/benchmarks/upload-benchmark.mjs --run`.
The real upload controller sends to a mock provider with a fixed 25 ms request delay
and 12.5 MiB/s **per stream**. Compare the same photo workload submitted serially
and as one queued batch. Timings include local scheduling and hashing. They are not
production throughput estimates. No credentials, provider requests or disk writes.
