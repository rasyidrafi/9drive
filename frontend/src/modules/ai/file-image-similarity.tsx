import { useCallback, useState } from 'react'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api'
import { useSnapshot } from './settings-ml-snapshot'

const resultLimit = 12
const scoreSignificantDigits = 3
type SearchSource = { resultId: string; profileId: string; model: string }
type Match = { fileId: string; resultId: string; slot: number; score: number }

function Matches({ resultId, profileId, model }: SearchSource) {
  const snapshot = useSnapshot(useCallback(async signal => {
    const response = await apiFetch<{ profileId: string; matches: Match[] }>('/system/ai/vector/search', {
      method: 'POST', cache: 'no-store', signal, body: JSON.stringify({ resultId, slot: 0, limit: resultLimit }),
    })
    if (response.profileId !== profileId) throw new Error('Unexpected similarity profile')
    return response.matches
  }, [profileId, resultId]))
  if (snapshot.failed) return <p role="status">Similarity search is unavailable for this result’s profile.</p>
  if (snapshot.loading) return <p role="status">Looking for similar images…</p>
  const matches = snapshot.data ?? []
  return <div className="space-y-1">
    <p className="text-xs text-dim">Search scope: {model}. Scores are not probabilities.</p>
    {matches.length ? <ol className="list-decimal space-y-1 pl-5">
      {matches.map((match, index) => <li key={`${match.resultId}:${match.slot}`}>
        <a className="text-accent underline" href={`/gallery?photo=${encodeURIComponent(match.fileId)}`}>Open similar image {index + 1}</a>
        <span className="ml-2 text-xs text-dim">Score {match.score.toPrecision(scoreSignificantDigits)}</span>
      </li>)}
    </ol> : <p>No matches in this profile.</p>}
  </div>
}

export function FileImageSimilarity(source: SearchSource) {
  const [open, setOpen] = useState(false)
  return <div className="space-y-2">
    <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? 'Hide similar images' : 'Find similar images'}</Button>
    {open && <Matches {...source} />}
  </div>
}
