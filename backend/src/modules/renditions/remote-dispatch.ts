import type {
  RemoteDispatcher,
  RemoteRoute,
  RemoteRouteResolver,
  RemoteTask,
} from './remote-types.js'

type DispatchModule = {
  dispatch: RemoteDispatcher
  processingRoute: RemoteRouteResolver
}

let loaded: Promise<DispatchModule> | undefined

async function importModule(): Promise<DispatchModule> {
  // WHY: A missing or broken dispatcher must fail the worker rather than silently
  // WHY: falling back to built-in work on an external-only route.
  const specifier = '../workers/dispatch.js'
  const module = (await import(specifier)) as {
    dispatch?: unknown
    processingRoute?: unknown
  }
  if (typeof module.dispatch !== 'function' || typeof module.processingRoute !== 'function') {
    throw new Error('Remote dispatcher unavailable')
  }
  return {
    dispatch: module.dispatch as RemoteDispatcher,
    processingRoute: module.processingRoute as RemoteRouteResolver,
  }
}

async function loadModule(): Promise<DispatchModule> {
  loaded ??= importModule()
  return await loaded
}

export async function loadRemoteDispatcher(): Promise<RemoteDispatcher> {
  return (await loadModule()).dispatch
}

export async function loadRemoteRoute(options: {
  userId: string
  task: RemoteTask
}): Promise<RemoteRoute> {
  return await (await loadModule()).processingRoute(options)
}
