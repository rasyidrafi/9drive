import type * as React from 'react'
import { cn } from '@/lib/utils'

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn('h-10 min-w-0 w-full rounded-[10px] border border-edge bg-surface px-3 text-sm text-ink placeholder:text-dim transition-colors focus:border-accent disabled:opacity-60', className)}
      {...props}
    />
  )
}
