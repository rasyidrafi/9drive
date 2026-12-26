import type { Response } from 'express'

export type StreamFileOptions = {
  res: Response
  range?: string
  disposition?: 'inline' | 'attachment'
}
