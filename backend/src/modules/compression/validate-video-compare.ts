import { unsafe } from './validate-io.js'
import { near, numeric, record, type Item, type Probe } from './validate-video-probe.js'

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
    source.frames.length !== output.frames.length ||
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

function compareContainerTiming(source: Probe, output: Probe): void {
  if (
    !near(source.format.start_time, output.format.start_time) ||
    !near(source.format.duration, output.format.duration) ||
    !near(source.video.start_time, output.video.start_time) ||
    !near(source.video.duration, output.video.duration)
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

function compareFramePair(source: Item, output: Item): void {
  if (
    !near(source.best_effort_timestamp_time, output.best_effort_timestamp_time) ||
    !near(source.duration_time, output.duration_time)
  )
    unsafe()
}

function compareFrameOrder(current: Item, previous: Item): void {
  if (numeric(current.best_effort_timestamp_time) <= numeric(previous.best_effort_timestamp_time))
    unsafe()
}

function compareFrames(sourceFrames: Item[], outputFrames: Item[]): void {
  let previous: Item | undefined
  for (let index = 0; index < sourceFrames.length; index++) {
    const sourceFrame = sourceFrames.at(index) ?? unsafe()
    const outputFrame = outputFrames.at(index) ?? unsafe()
    compareFramePair(sourceFrame, outputFrame)
    if (previous !== undefined) compareFrameOrder(sourceFrame, previous)
    previous = sourceFrame
  }
}

function compareAudioFields(source: Item, output: Item): void {
  if (
    source.channels !== output.channels ||
    source.sample_rate !== output.sample_rate ||
    source.profile !== output.profile ||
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

// WHY: AAC must be copied, not merely present: every packet and its presentation timing/priming must match; this also rejects lossy re-encodes.
function compareAudioPacket(source: Item, output: Item): void {
  if (
    source.data_hash !== output.data_hash ||
    !near(source.pts_time, output.pts_time) ||
    !near(source.duration_time, output.duration_time) ||
    JSON.stringify(source.side_data_list ?? []) !== JSON.stringify(output.side_data_list ?? [])
  )
    unsafe()
}

function compareAudioPackets(options: { source: Item[]; output: Item[] }): void {
  for (let index = 0; index < options.source.length; index++) {
    compareAudioPacket(options.source.at(index) ?? unsafe(), options.output.at(index) ?? unsafe())
  }
}

function compareAudioMetadata(source: Probe, output: Probe): void {
  const sourceAudio = source.audio
  const outputAudio = output.audio
  if (sourceAudio === undefined || outputAudio === undefined) return
  compareAudioFields(sourceAudio, outputAudio)
  compareAudioHash(sourceAudio, outputAudio)
  compareAudioTagsAndTiming(sourceAudio, outputAudio)
  if (source.packets.length !== output.packets.length) unsafe()
  compareAudioPackets({ source: source.packets, output: output.packets })
}

export function compareProbes(source: Probe, output: Probe): void {
  compareBasicMetadata(source, output)
  compareVideoColor(source.video, output.video)
  compareFrames(source.frames, output.frames)
  compareAudioMetadata(source, output)
}
