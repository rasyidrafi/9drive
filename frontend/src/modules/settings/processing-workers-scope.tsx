import { createContext, useContext } from 'react'

export const ProcessingWorkerScope = createContext<'system' | 'me'>('system')

export function useProcessingWorkerBase() {
  return `/${useContext(ProcessingWorkerScope)}/workers`
}
