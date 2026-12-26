export function DialogAlert({ message }: { message: string }) {
  if (message === '') return null
  return <p role="alert" className="text-sm text-danger">{message}</p>
}
