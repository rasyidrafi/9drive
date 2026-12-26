export function positionalCallback<Args extends unknown[], Result>(
  arity: Args['length'],
  handle: (args: Args) => Result,
): (...args: Args) => Result {
  const callback = (...args: Args) => handle(args)
  Object.defineProperty(callback, 'length', { value: arity })
  return callback
}

export function threeArgumentCallback<Args extends [unknown, unknown, unknown], Result>(
  handle: (args: Args) => Result,
) {
  const arity = 3
  return positionalCallback(arity, handle)
}
