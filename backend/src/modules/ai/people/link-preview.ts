import type { Tx } from '../people-repository.js'
import type { PeopleConfig } from './config.js'
import { inspectLink } from './identity-edits.js'
import { currentRevision } from './read.js'
import { activeObservation, fromObservations, observationCluster, observationScope } from './read-scope.js'

type LinkScope = { userId: string; clusterId: string; identityId: string }
type ImpactRow = { sourceFiles: bigint; targetFiles: bigint; overlap: bigint; uniqueFiles: bigint }

async function linkFileImpact(tx: Tx, { userId, clusterId, identityId }: LinkScope) {
  const [row] = await tx.$queryRaw<ImpactRow[]>`
    WITH link_files AS (
      SELECT a.file_id, MAX(c.id=${clusterId}) AS source_member, MAX(c.identity_id=${identityId}) AS target_member
      ${fromObservations} ${observationCluster}
      WHERE ${observationScope({ userId })} AND ${activeObservation}
        AND (c.id=${clusterId} OR c.identity_id=${identityId})
      GROUP BY a.file_id
    )
    SELECT COUNT(IF(source_member,1,NULL)) AS sourceFiles, COUNT(IF(target_member,1,NULL)) AS targetFiles,
      COUNT(IF(source_member AND target_member,1,NULL)) AS overlap, COUNT(*) AS uniqueFiles
    FROM link_files`
  return { sourceFiles: Number(row.sourceFiles), targetFiles: Number(row.targetFiles),
    overlap: Number(row.overlap), uniqueFiles: Number(row.uniqueFiles) }
}

export async function previewLink(tx: Tx, options: LinkScope & { config: PeopleConfig; revision: number }) {
  const revision = await currentRevision(tx, options)
  const { userId, config, clusterId, identityId } = options
  const { conflict, ...target } = await inspectLink(tx, { userId, config, action: { type: 'link', clusterId, identityId } })
  return { revision, ...await linkFileImpact(tx, { userId, ...target }), conflict }
}
