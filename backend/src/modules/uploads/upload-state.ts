// WHY: Persist cancellation without replacing the lease so completed writes can publish while new requests are fenced.
export const UPLOAD_CANCEL_PENDING = 'UPLOAD_CANCEL_PENDING'
export const UPLOAD_LEASE_MS = 900_000
