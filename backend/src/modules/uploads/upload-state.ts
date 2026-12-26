// WHY: Persist cancellation without replacing the lease so completed writes can publish while new requests are fenced.
export const UPLOAD_CANCEL_PENDING = 'UPLOAD_CANCEL_PENDING'
export const UPLOAD_LEASE_MS = 900_000
// WHY: Expiry allows a second day beyond the browser checkpoint lifetime.
export const UPLOAD_EXPIRY_MS = 172_800_000
