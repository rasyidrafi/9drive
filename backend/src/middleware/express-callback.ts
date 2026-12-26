import type { NextFunction, Request, Response } from 'express'
import { positionalCallback, threeArgumentCallback } from '../utils/positional-callback.js'

export function requestCallback<Result, Req extends Request = Request, Res extends Response = Response>(
  handle: (args: [Req, Res, NextFunction]) => Result,
) {
  return threeArgumentCallback(handle)
}

// WHY: Express dispatches error middleware only when its runtime arity is four.
export function errorCallback<Result>(handle: (args: [unknown, Request, Response, NextFunction]) => Result) {
  const errorHandlerArity = 4
  return positionalCallback(errorHandlerArity, handle)
}
