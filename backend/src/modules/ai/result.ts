import { z } from 'zod'

// This is model output, not trusted UI text. Reject hidden controls, empty
// labels and case/normalization duplicates; preserve the model's display case.
const label = z.string().normalize('NFC').trim().min(1).max(80)
  .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), 'Expected a printable label')

export const resultSchema = z.strictObject({
  labels: z.array(z.strictObject({ label, score: z.number().min(0).max(1) })).min(1).max(64)
    .refine(rows => new Set(rows.map(row => row.label.normalize('NFKC').toLowerCase())).size === rows.length,
      'Duplicate labels'),
})
