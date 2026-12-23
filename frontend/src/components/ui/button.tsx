import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[10px] text-sm font-semibold transition-colors disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'border border-primary bg-primary text-white shadow-[inset_0_1px_#ffffff24,0_2px_3px_#163c281c] hover:bg-primary-hover',
        outline: 'border border-edge bg-surface text-ink shadow-[var(--shadow-paper)] hover:bg-inset',
        ghost: 'text-ink hover:bg-inset',
        soft: 'bg-inset text-ink hover:bg-selected',
        danger: 'text-danger hover:bg-danger/10',
      },
      size: {
        default: 'h-10 px-4 max-sm:px-3 max-sm:text-[13px]',
        sm: 'h-9 px-3',
        icon: 'size-10',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, ...props }: ButtonProps) {
  return <button className={cn(buttonVariants({ variant, size, className }))} {...props} />
}
