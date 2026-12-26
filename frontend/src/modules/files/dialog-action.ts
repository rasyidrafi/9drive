import { useState } from 'react'
import { createDialogRunner } from './actions'

export function useDialogAction(notify: (message: string) => void) {
  const [dialogError, setDialogError] = useState('')
  const [dialogPending, setDialogPending] = useState(false)
  const runDialogAction = createDialogRunner({ dialogPending, setDialogPending, setDialogError, notify })
  return { dialogError, setDialogError, dialogPending, runDialogAction }
}
