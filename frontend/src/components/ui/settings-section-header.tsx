import type { ReactNode } from 'react'

type SettingsSectionHeaderProps = {
  id?: string
  title: string
  children?: ReactNode
}

export function SettingsSectionHeader({ id, title, children }: SettingsSectionHeaderProps) {
  return (
    <div className="settings-section-header flex h-[34px] min-w-0 items-center justify-between gap-3">
      <h4 id={id} className="text-[15px] leading-5 font-semibold">{title}</h4>
      {children}
    </div>
  )
}
