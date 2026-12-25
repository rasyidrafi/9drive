# Viewer diagnostics

Opt in with `?media-metrics=1`, `localStorage.setItem('9drive:media-metrics', '1')` or a `VITE_MEDIA_METRICS=1` build. Reload, then use `__9driveMediaMetrics.snapshot()` or `.reset()` in the console. Use `?media-metrics=0` to disable for the page.

- **Viewer:** click → dialog open (`viewerOpen`), open → painted frame (`viewerPaint`), open → `.media-stage[data-ready="true"]` (`viewerReady`), plus open/close counts.
- **Images:** load, `decode()` duration, after-paint display, thumbnail `data-ready` paint, load/error counts.
- **Video (native `<video>` with Video.js 10):** metadata, play request → presented frame (`requestVideoFrameCallback`, falling back to `playing`/`seeked`), seeking → resumed frame, `waiting`/`stalled` → `playing` rebuffer time, error categories and quality/source switches. Playback events come from the native element; hls.js reports quality changes separately.
- **Network:** `PerformanceObserver` resource entries aggregate count, cache hits, transferred bytes, TTFB and duration by `img`/`video` initiator type; optional long-task count/duration. Request URLs are never read into JS state or stored.

Metrics are process-local aggregates only: fixed key counters, fixed-bucket timing histograms (25 ms–30 s, 30 s+ overflow, 24 h clamp) and scalar byte totals. No URLs, file IDs, names, tokens, headers or user data are recorded, persisted or sent. Snapshots are bounded in size regardless of traffic; histograms summarize with `min`, `max`, `mean`, and approximate upper-bucket `p50`/`p95`.
