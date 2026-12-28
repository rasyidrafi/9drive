import type { File } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import type { MediaDimensions } from '../media-frames/dimensions.js'

type DimensionSource = Pick<File, 'id' | 'userId' | 'updatedAt' | 'mediaWidth' | 'mediaHeight'>

export async function recordMediaDimensions(file: DimensionSource, dimensions: MediaDimensions) {
  if (file.mediaWidth !== null && file.mediaHeight !== null) return false
  try {
    const { count } = await prisma.file.updateMany({
      where: {
        id: file.id, userId: file.userId, status: 'active', updatedAt: file.updatedAt,
        OR: [{ mediaWidth: null }, { mediaHeight: null }],
      },
      // WHY: Like capture metadata, enrichment must not change the file's content revision.
      data: { mediaWidth: dimensions.width, mediaHeight: dimensions.height, updatedAt: file.updatedAt },
    })
    return count === 1
  } catch {
    // WHY: Metadata is optional and cannot undo a successfully published thumbnail.
    return false
  }
}
