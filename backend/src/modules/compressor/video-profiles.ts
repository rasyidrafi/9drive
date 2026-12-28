import { z } from 'zod'
import { defaultProfile, defaultProfileId, profileList, profileSchema } from '../compression/profiles.js'
import { videoSettings } from './normalize-video.js'

const configured = profileSchema.extend({
  encoder: z.string().optional(), preset: z.string().optional(), crf: z.number().int().optional(),
})

export function videoProfiles(env: NodeJS.ProcessEnv) {
  const rows = env.VIDEO_PROFILES === undefined ? [configured.parse(defaultProfile)]
    : z.array(configured).parse(JSON.parse(env.VIDEO_PROFILES))
  const profiles = profileList.parse(rows.map(({ id, title, description }) => ({ id, title, description })))
  const settings = rows.map(({ id, encoder, preset, crf }) => {
    if (id === defaultProfileId) {
      if (encoder !== undefined || preset !== undefined || crf !== undefined) throw new Error('Default profile uses VIDEO_* settings.')
      return videoSettings(env)
    }
    if (encoder === undefined) throw new Error('Missing video profile encoder.')
    return videoSettings({ VIDEO_ENCODER: encoder, VIDEO_PRESET: preset, VIDEO_CRF: crf?.toString(), VIDEO_THREADS: env.VIDEO_THREADS })
  })
  return { profiles, settings }
}
