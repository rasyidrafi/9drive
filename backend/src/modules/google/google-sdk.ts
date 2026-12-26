import { auth, drive } from 'googleapis/build/src/apis/drive/index.js'
import { oauth2 } from 'googleapis/build/src/apis/oauth2/index.js'

// WHY: the root googleapis entry loads every API's declarations into TypeScript and typed ESLint.
export const google = { auth, drive, oauth2 }
export type { drive_v3 } from 'googleapis/build/src/apis/drive/index.js'
