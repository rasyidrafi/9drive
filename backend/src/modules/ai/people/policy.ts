export const MATCHER_VERSION: string = 'independent-core-v1'
export const POLICY_VERSION: string = 'edgeface-s-heuristic-v1'

// DESIGN: Conservative starting scores, not measured accuracy or probabilities.
export const POLICY = Object.freeze({
  review: 0.62,
  place: 0.76,
  create: 0.82,
  weakPlace: 0.85,
  merge: 0.9,
  pair: 0.94,
  margin: 0.06,
  minimumQuality: 0.25,
  coreQuality: 0.65,
  representatives: 12,
})

function validate(policy: Record<keyof typeof POLICY, number>): void {
  const scores = [
    0,
    policy.review,
    policy.place,
    policy.create,
    policy.weakPlace,
    policy.merge,
    policy.pair,
    1,
  ]
  if (
    !scores.slice(1).every((score, index) => score > (scores.at(index) ?? 1)) ||
    !(policy.margin > 0 && policy.margin < 1) ||
    !(
      0 <= policy.minimumQuality &&
      policy.minimumQuality < policy.coreQuality &&
      policy.coreQuality <= 1
    )
  ) {
    throw new Error('Invalid built-in People matching policy')
  }
}

validate(POLICY)
