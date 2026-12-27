type PeopleThumbnails = {
  enabled: (userId: string) => Promise<boolean>
  generateMissing: () => void
}

let people: PeopleThumbnails | undefined

export function installPeopleThumbnails(dependencies: PeopleThumbnails) {
  people = dependencies
}

export function faceThumbnailsEnabled(userId: string): Promise<boolean> {
  return people?.enabled(userId) ?? Promise.resolve(false)
}

export async function generateMissingFaces(userId: string) {
  if (people && await people.enabled(userId)) people.generateMissing()
}
