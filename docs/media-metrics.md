# Media performance metrics (frontend)

Opt-in, privacy-safe instrumentation for the Phase 1 media preview path. `frontend/src/main.tsx` checks the opt-in flag and only then dynamically imports `frontend/src/lib/media-metrics.ts`; when disabled, no listeners, observers or globals are installed and the instrumentation chunk is not loaded.

## Enabling

Choose one explicit opt-in method, then reload:

- `localStorage.setItem('9drive:media-metrics', '1')` (also accepts `true` or `on`)
- URL query: `?media-metrics=1` (also `true`/`on`; `0`/`false` disable)
- Build-time: `VITE_MEDIA_METRICS=1`

Inspect aggregates from the dev console while enabled:

```js
__9driveMediaMetrics.snapshot()
__9driveMediaMetrics.reset()
```

The global is removed when the watcher stops (for example on HMR teardown). Disabled or stopped sessions return a blank snapshot from `getMediaMetricsSnapshot()`.

## Collected data

- **Viewer:** click → dialog open (`viewerOpen`), open → painted frame (`viewerPaint`), open → `.media-stage[data-ready="true"]` (`viewerReady`), plus open/close counts.
- **Images:** load, `decode()` duration, after-paint display, thumbnail `data-ready` paint, load/error counts.
- **Video (native `<video>` with Video.js 10):** metadata, play request → presented frame (`requestVideoFrameCallback`, falling back to `playing`/`seeked`), seeking → resumed frame, `waiting`/`stalled` → `playing` rebuffer time, error categories and quality/source switches. Playback events come from the native element; hls.js reports quality changes separately.
- **Network:** `PerformanceObserver` resource entries aggregate count, cache hits, transferred bytes, TTFB and duration by `img`/`video` initiator type; optional long-task count/duration. Request URLs are never read into JS state or stored.

Metrics are process-local aggregates only: fixed key counters, fixed-bucket timing histograms (25 ms–30 s, 30 s+ overflow, 24 h clamp) and scalar byte totals. No URLs, file IDs, names, tokens, headers or user data are recorded, persisted or sent. Snapshots are bounded in size regardless of traffic; histograms summarize with `min`, `max`, `mean`, and approximate upper-bucket `p50`/`p95`.

## Implementation notes

Instrumentation uses document-level capture listeners for delegated media events, a `MutationObserver` for viewer/image/thumbnail DOM changes, and `PerformanceObserver`. It does not edit components, monkeypatch DOM globals, or observe shadow roots. It never performs network requests. Tests use jsdom: `node --test tests/media-metrics.test.mjs`.
