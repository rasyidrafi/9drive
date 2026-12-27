import { cappedRate, outputFps } from './video-policy.js'
import { unsafe } from './validate-io.js'
import { near, numeric, record, type Item, type Probe } from './validate-video-probe.js'

const roundingTolerance = 0.001
const IGNORED_TAGS = new Set(['encoder', 'major_brand', 'minor_version', 'compatible_brands'])

function tags(item: Item): string {
  const rawTags = item.tags
  const entries = rawTags === undefined || rawTags === null ? {} : record(rawTags)
  return JSON.stringify(
    Object.entries(entries)
      .filter(([key]) => !IGNORED_TAGS.has(key))
      .sort(([left], [right]) => left.localeCompare(right)),
  )
}

function compareProbeShape(source: Probe, output: Probe): void {
  if (
    output.video.codec_name !== 'h264' || cappedRate(output.video) ||
    (output.audio !== undefined && output.audio.codec_name !== 'aac') ||
    Boolean(source.audio) !== Boolean(output.audio) ||
    source.video.width !== output.video.width ||
    source.video.height !== output.video.height
  )
    unsafe()
}

function compareProbeTags(source: Probe, output: Probe): void {
  if (
    tags(source.video) !== tags(output.video) ||
    tags(source.format) !== tags(output.format) ||
    JSON.stringify(source.video.disposition) !== JSON.stringify(output.video.disposition)
  )
    unsafe()
}

function durationMatches({ source, output }: { source: Item; output: Item }, capped: boolean) {
  const frameTolerance = 1 / outputFps + roundingTolerance
  return capped ? Math.abs(numeric(source.duration) - numeric(output.duration)) <= frameTolerance : near(source.duration, output.duration)
}

function compareContainerTiming(source: Probe, output: Probe): void {
  if (
    !near(source.format.start_time, output.format.start_time) ||
    !durationMatches({ source: source.format, output: output.format }, cappedRate(source.video)) ||
    !near(source.video.start_time, output.video.start_time) ||
    !durationMatches({ source: source.video, output: output.video }, cappedRate(source.video))
  )
    unsafe()
}

function compareBasicMetadata(source: Probe, output: Probe): void {
  compareProbeShape(source, output)
  compareProbeTags(source, output)
  compareContainerTiming(source, output)
}

function sameColor(source: unknown, output: unknown): boolean {
  return (source ?? 'unknown') === (output ?? 'unknown')
}

function compareVideoColor(source: Item, output: Item): void {
  if (
    !sameColor(source.color_range, output.color_range) ||
    !sameColor(source.color_space, output.color_space) ||
    !sameColor(source.color_transfer, output.color_transfer) ||
    !sameColor(source.color_primaries, output.color_primaries)
  )
    unsafe()
}

function compareFrames(source: Probe, output: Probe): void {
  const original = source.timeline, candidate = output.timeline
  if (cappedRate(source.video)) {
    if (Math.abs(candidate.times.length - numeric(source.video.duration) * outputFps) > 1 + roundingTolerance) unsafe()
    for (const [index, time] of candidate.times.entries()) {
      if (!near(time - candidate.times[0], index / outputFps) || !near(candidate.durations.at(index), 1 / outputFps)) unsafe()
    }
    return
  }
  if (original.times.length !== candidate.times.length) unsafe()
  for (const [index, time] of original.times.entries()) {
    if (!near(time, candidate.times.at(index)) || !near(original.durations.at(index), candidate.durations.at(index))) unsafe()
  }
}

function compareAudioFields(source: Item, output: Item): void {
  if (
    source.channels !== output.channels ||
    source.sample_rate !== output.sample_rate ||
    (source.codec_name === 'aac' && source.profile !== output.profile) ||
    source.channel_layout !== output.channel_layout
  )
    unsafe()
}

function compareAudioHash(source: Item, output: Item): void {
  if (typeof source.extradata_hash !== 'string' || source.extradata_hash !== output.extradata_hash)
    unsafe()
}

function compareAudioTagsAndTiming(source: Item, output: Item): void {
  if (
    tags(source) !== tags(output) ||
    JSON.stringify(source.disposition) !== JSON.stringify(output.disposition)
  )
    unsafe()
  if (!near(source.start_time, output.start_time) || !near(source.duration, output.duration))
    unsafe()
}

function compareAudioMetadata(source: Probe, output: Probe): void {
  const sourceAudio = source.audio
  const outputAudio = output.audio
  if (sourceAudio === undefined || outputAudio === undefined) return
  compareAudioFields(sourceAudio, outputAudio)
  compareAudioTagsAndTiming(sourceAudio, outputAudio)
  if (sourceAudio.codec_name !== 'aac') return
  compareAudioHash(sourceAudio, outputAudio)
  if (source.packets !== output.packets) unsafe()
}

export function compareProbes(source: Probe, output: Probe): void {
  compareBasicMetadata(source, output)
  compareVideoColor(source.video, output.video)
  compareFrames(source, output)
  compareAudioMetadata(source, output)
}
