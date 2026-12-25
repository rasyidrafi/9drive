// A cancellation request is durable without changing the active lease token.
// This lets a full provider response publish while fencing new requests.
export const UPLOAD_CANCEL_PENDING = 'UPLOAD_CANCEL_PENDING'
export const UPLOAD_LEASE_MS = 15 * 60_000
