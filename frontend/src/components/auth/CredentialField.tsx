import { Input } from '@/components/ui/input'

type CredentialFieldProps = {
  label: string
  type?: 'email' | 'password'
  value: string
  onChange: (value: string) => void
  minLength?: number
}

export function CredentialField({ label, type, value, onChange, minLength }: CredentialFieldProps) {
  return (
    <label className="grid gap-2 text-sm font-semibold">
      {label}
      <Input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        minLength={minLength}
        required
      />
    </label>
  )
}
