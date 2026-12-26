import { useState } from 'react'
import { createDialogRunner } from './actions'

export function useDialogAction() {
  const [dialogError, setDialogError] = useState('')
  const [dialogPending, setDialogPending] = useState(false)
  const runDialogAction = createDialogRunner({ dialogPending, setDialogPending, setDialogError })
  return { dialogError, setDialogError, dialogPending, runDialogAction }
}
