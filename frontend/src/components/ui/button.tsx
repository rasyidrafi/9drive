import type * as React from 'react'
import { LoaderCircle } from 'lucide-react'
import type { VariantProps } from 'class-variance-authority'
import { buttonVariants } from '@/components/ui/button-variants'
import { cn } from '@/lib/utils'

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants> & {
  loading?: boolean
}

export function Button({ className, variant, size, loading = false, disabled, children, type = 'button', ...props }: ButtonProps) {
  return (
    <button
      className={cn(buttonVariants({ variant, size, className }), loading && 'relative')}
      {...props}
      type={type}
      disabled={loading || disabled}
      aria-busy={loading ? true : props['aria-busy']}
    >
      {loading ? <>
        <span className="inline-flex items-center gap-[inherit] opacity-0">{children}</span>
        <LoaderCircle aria-hidden="true" className="absolute inset-0 m-auto animate-spin motion-reduce:animate-none" size={18} />
      </> : children}
    </button>
  )
}
