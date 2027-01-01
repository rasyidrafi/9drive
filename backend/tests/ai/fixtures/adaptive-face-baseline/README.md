# Adaptive-face local synthetic baseline (phase 0)

Frozen production baseline: `9drive@51105b53` (`baseline-51105b53`).
This directory and `tests/ai/adaptive-face-local-fixtures.ts` and
`tests/ai/adaptive-face-event-baseline.test.ts` add deterministic, local,
synthetic fixtures and cost capture only. No production source or behavior
changed. The opt-in real-model corpus remains in
`tests/ai/fixtures/adaptive-face/README.md`.

## Fixture corpus

- `recipe.json` declares every scenario's timeline, event interval, semantic
  scene states, and separate expectations keyed by policy ID:
  - `baseline-51105b53`: frozen current production adaptive-face sampling and
    selection.
  - `event-mode`: event-aware sampling/selection expectations, wired for
    animated and video fixtures. Native video event tests require a helper
    that supports `face-events-v1`; the generic runner skips video event
    observation when it is unavailable.
- Media is generated deterministically at test time under the OS temporary
  directory; no binary clips or external assets are committed.
  - Animations: 160x120, deterministic 16-colour scene (`alpha`/`beta`
    subject pattern plus a moving marker), written as GIF or lossless animated
    WebP.
  - Video: 320x180 H.264/`libx264` MP4, `-preset ultrafast -crf 30
    -threads:v 1`, one GOP per clip (`-g` = frame count, `-keyint_min` =
    frame count, `-sc_threshold 0`, `-bf 0`, `yuv420p`, faststart, bitexact),
    from deterministic RGB frames.
  - `sameViewDeliveredFrames` is the largest delivered count for one declared
    semantic state. `redundantSameViewFrames` is the sum of
    `max(0, count - 1)` over delivered states. The marker makes successive
    frames byte-distinct while the subject state stays `alpha`, so redundancy
    here means repeated useful view, not repeated encoded bytes.

## Frozen baseline observations

All scenarios use the production calls in
`tests/ai/adaptive-face-benchmark.ts` (`sampleAnimation` / `sampleVideo` with
`adaptiveFace: true`, then `selectFrames` for `face.analysis`).

| Scenario | Frames | Reachable displays | Sampled / candidate / delivered PTS (ms) | Event outcome | Reachability evidence | Same-view / redundant delivered |
| --- | ---: | --- | --- | --- | --- | --- |
| `gif-brief-event` | 30 | 30 (measured) | 0, 200, 500, 800, 1000, 1300, 1600, 1900, 2100, 2400, 2700, 2900 | `brief-subject` 1200-1300: sampled missed, delivered missed (`not-sampled`) | measured `decoded-reachable` (`onReachableDisplays` reported 30/30) | 12 / 11 |
| `webp-brief-event` | 30 | 30 (measured) | 0, 200, 500, 800, 1000, 1300, 1600, 1900, 2100, 2400, 2700, 2900 | `brief-subject` 1200-1300: sampled missed, delivered missed (`not-sampled`) | measured `decoded-reachable` (`onReachableDisplays` reported 30/30) | 12 / 11 |
| `gif-reappearance` | 3 | 3 (measured) | sampled 0, 100, 200; candidate/delivered 0, 100 | `return-to-alpha` 200-300: sampled observed, delivered missed (`selection`) | measured `decoded-reachable` (3/3) | 1 / 0 |
| `webp-reappearance` | 3 | 3 (measured) | sampled 0, 100, 200; candidate/delivered 0, 100 | `return-to-alpha` 200-300: sampled observed, delivered missed (`selection`) | measured `decoded-reachable` (3/3) | 1 / 0 |
| `video-short-brief-event` | 15 | unavailable | 0 | `brief-subject` 800-900: sampled missed, delivered missed (`not-sampled`) | unavailable: native helper reports only emitted frames; no decoded-frame counter, so the event is not claimed decoded | 1 / 0 |
| `video-intermediate-brief-event` | 60 | unavailable | 0, 2000, 4000 | `brief-subject` 2500-2600 (frame 25 only): sampled missed, delivered missed (`not-sampled`) | inferred `decoded-reachable`: single-GOP clip emitted a later target, and the native protocol exposes no per-frame decode counter | 3 / 2 |
| `video-static-redundant-brief-event` | 20 | unavailable | 0, 2000, 4000, 6000, 8000, 10000, 12000, 14000, 16000, 18000 | `brief-subject` 3000-4000: sampled missed, delivered missed (`not-sampled`) | inferred `decoded-reachable`: single-GOP clip emitted later targets, and the native protocol exposes no per-frame decode counter | 10 / 9 |

Interpretation:

- GIF/WebP long animations report all 30 displays reachable and run the
  composite loop across them, but 12 anchors consume all 12 adaptive slots, so
  the event display at 1200-1300 ms has zero change slots and is never retained.
  The event is a retention miss, not an unreachable display.
- Short GIF/WebP reappearance is sampled at all three displays; selection's
  global exact dedup drops the returning `alpha` frame at 200 ms before
  delivery.
- Short video (`duration < 2 s`) returns only the opening frame. Its event is
  after that frame and the protocol provides no decoded coverage, so reachability
  is honestly reported as unavailable rather than asserting it was decoded.
- Intermediate and long videos emit only target-crossing frames. The event is
  between targets and is missed; decoded reachability is inferred from a
  single-GOP decode reaching a later emitted target. The intermediate event is
  deliberately one display long (`[2500, 2600)` on frame 25), matching the
  single beta frame declared in the recipe.

Event scoring uses both timestamp and classified state for delivered frames: a
delivered frame counts as an event hit only when its PTS is inside the declared
`[startMs, endMs)` interval and its classified scene state matches the state
rendered in that interval. A timestamp-only hit in the wrong state (for example
an `alpha` frame inside a `beta` event) is not counted. Recipe validation
(`validateLocalFixtureScenario`) checks that every event starts on its declared
frame, spans whole displays without a state change, and ends on the next
display boundary or clip duration.

## Representative cost run

Measured by `compactObservationReport` in the focused test run listed below.
Wall-clock and process peak RSS are single-run observations, not gates; peak
RSS is the Bun backend test process Linux `VmHWM` and excludes the native
helper and `ffmpeg` child processes.

| Scenario | Local ranges (requests / bytes / max) | Output frames / RGBA bytes | Delivered frames / WebP bytes | Encode operations (inferred) | Sampling ms | Selection ms (harness-inclusive) | Peak RSS bytes |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| `gif-brief-event` | 0 / 0 / 0 | 12 / 921600 | 12 / 16698 | 12 | 66.172 | 110.754 | 88715264 |
| `webp-brief-event` | 0 / 0 / 0 | 12 / 921600 | 12 / 16698 | 12 | 78.768 | 102.708 | 94724096 |
| `gif-reappearance` | 0 / 0 / 0 | 3 / 230400 | 2 / 2780 | 2 | 7.950 | 8.111 | 97247232 |
| `webp-reappearance` | 0 / 0 / 0 | 3 / 230400 | 2 / 2780 | 2 | 9.362 | 8.328 | 99991552 |
| `video-short-brief-event` | 1 / 40119 / 40119 | 1 / 230400 | 1 / 5116 | 1 | 25.435 | 24.030 | 102854656 |
| `video-intermediate-brief-event` | 1 / 72292 / 72292 | 3 / 691200 | 3 / 18464 | 3 | 28.574 | 49.692 | 109346816 |
| `video-static-redundant-brief-event` | 1 / 84525 / 84525 | 10 / 2304000 | 10 / 69382 | 10 | 32.660 | 148.088 | 109346816 |

Metric status and scope:

- **Measured**: sampled/candidate/delivered timestamps and counts, reachable
  displays for animations (`onReachableDisplays`), sampler output frame count
  and RGBA bytes, delivered frame count and encoded bytes, local read requests
  and bytes/max, `samplingMs`, `selectionMs`, and process peak RSS. `samplingMs`
  is production `sampleAnimation`/`sampleVideo` wall time. `selectionMs` is
  **harness-inclusive**, not production `selectFrames` wall time alone: for `v2`
  it includes candidate preview preparation, the harness's duplicated
  `selectAdaptiveFaceCandidates` call for candidate timestamps, production
  `selectFrames` (candidate selection plus WebP encoding), and base64
  conversion. The bridge response keeps the existing `selectionMs` key and adds
  `selectionMsScope` describing what the timer covers. Local range counts are
  calls to the `read` function after production `videoBudget` coalescing/cache;
  they are not raw native-helper IPC reads. These small video clips fit into one
  read (<= 512 KiB readahead), so each shows one request. The harness asserts
  video calls stay <= 12 requests, <= 8 MiB total and <= 1 MiB per request.
- **Inferred**: `encodeOperations` equals the selected candidate count because
  `frame-selection.ts` encodes one WebP per selected candidate when every frame
  is below 2 MiB; internal Sharp calls are not instrumented. Intermediate video
  reachability is inferred from a single-GOP stream emitting a later target.
- **Unavailable**: decoded frame counters for both animated and video paths,
  `9drive-video` child peak RSS, video reachable displays, and video truncation
  reason (the native protocol emits only selected frames). No provider
  operations are performed; provider-side metrics are not part of this local
  run.

## Frozen baseline and event mode

Expectations are stored by policy ID in `recipe.json`. Baseline tests call
`runScenarioObservation(scenario, root)` and
`assertScenarioExpectation(scenario, FROZEN_BASELINE_POLICY_ID, observation)`.
Event-mode tests call the same helpers with `EVENT_MODE_POLICY_ID`; the frozen
baseline expectations remain unchanged. Video event fixtures use the native
`face-events-v1` observation protocol and are skipped only when the helper does
not support it (`probeLocalVideoEventSupport`).

`tests/ai/adaptive-face-benchmark.ts` now exports `runSelection` and reports
those measured fields alongside the existing bridge response fields, plus
`selectionMsScope` to label the harness-inclusive timer. The stdlib bridge
protocol and existing variants are unchanged.

## Run

```sh
cd 9drive/backend
../scripts/safe-check.sh bun run test -- tests/ai/adaptive-face-event-baseline.test.ts
```

Opt-in compact observation report (prints each scenario's timed and classified
observations):

```sh
cd 9drive/backend
../scripts/safe-check.sh env NINE_DRIVE_ADAPTIVE_BASELINE_REPORT=1 bun run test -- tests/ai/adaptive-face-event-baseline.test.ts
```

Expected result with video fixture support: 9 tests pass. Without video fixture
support: 6 tests pass and the 3 video observation tests are skipped.

Video fixture support requires `ffmpeg` on `PATH` with the `libx264` encoder
and `9drive-video` on `PATH`. `probeLocalVideoFixtureSupport()` checks all
three (`which ffmpeg`, `ffmpeg -hide_banner -encoders` containing `libx264`,
and `which 9drive-video`). When any is unavailable, the three video scenario
tests are skipped by `test.skipIf(!hasVideoFixtureSupport)`; GIF/WebP scenarios,
recipe validation and recipe expectation separation still run. Video fixtures
are encoded by `ffmpeg`/`libx264` and sampled through the native `9drive-video`
helper.

## Remaining gaps

- No real face detector/recognizer or recognition-quality measurement; this
  corpus proves sampling/selection retention and redundancy only. Use the
  existing opt-in real-model corpus/benchmark for detection/identity quality.
- The synthetic scenes use declared `alpha`/`beta` subject states; broader
  calibration cases (variable delays, disposal/blend/alpha, subtitles, slow
  head turns, pans, multi-subject, VFR, missing index, rotation, truncation,
  budget crossing) remain for later fixture expansion.
- Native decoded frame count, native helper RSS, and provider-side request
  metrics are unavailable from the current local interfaces and are explicitly
  marked unavailable rather than inferred silently.
- Video fixture bytes/hash depend on the local `ffmpeg`/`libx264` build;
  timestamps and event expectations are asserted independently of that hash.
