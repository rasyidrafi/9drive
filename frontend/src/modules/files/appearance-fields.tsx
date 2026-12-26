import { Palette } from 'lucide-react'
import { folderColorOptions, folderIconOptions, normalizeFolderColor } from '@/components/drive/folder-options'

type AppearanceProps = {
  color: string
  iconUrl: string
  onColorChange: (color: string) => void
  onIconChange: (iconUrl: string) => void
}

function ColorSwatch({ option, selected, onColorChange }: { option: string; selected: boolean; onColorChange: (color: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onColorChange(option)}
      aria-pressed={selected}
      className="size-7 rounded-lg border border-line aria-pressed:ring-2 aria-pressed:ring-accent aria-pressed:ring-offset-1 aria-pressed:ring-offset-surface"
      style={{ backgroundColor: option }}
      aria-label={`Use ${option} folder color`}
    />
  )
}

function FolderColorPicker({ color, onColorChange }: { color: string; onColorChange: (color: string) => void }) {
  const normalizedColor = normalizeFolderColor(color)
  return (
    <div role="group" aria-label="Folder color" className="flex flex-wrap items-center gap-2">
      <span className="mr-auto text-sm font-semibold">Color</span>
      {folderColorOptions.map((option) => (
        <ColorSwatch key={option} option={option} selected={normalizedColor === option} onColorChange={onColorChange} />
      ))}
      <label
        className="relative grid size-7 place-items-center rounded-lg border border-edge focus-within:border-accent"
        title="Custom color"
        style={{ backgroundColor: folderColorOptions.includes(normalizedColor) ? undefined : normalizedColor }}
      >
        <Palette size={16} aria-hidden="true" />
        <input
          type="color"
          aria-label="Custom folder color"
          value={normalizedColor}
          onChange={(event) => onColorChange(event.target.value)}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
        />
      </label>
    </div>
  )
}

function FolderIconPicker({ iconUrl, onIconChange }: { iconUrl: string; onIconChange: (iconUrl: string) => void }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2 text-sm font-semibold">
        Icon <span className="text-xs font-normal text-dim">{folderIconOptions.find((option) => option.url === iconUrl)?.label}</span>
      </div>
      <div role="group" aria-label="Folder icon" className="folio-folder-icons">
        {folderIconOptions.map((option) => (
          <button
            key={option.url}
            type="button"
            onClick={() => onIconChange(option.url)}
            aria-pressed={iconUrl === option.url}
            className="grid h-9 min-w-0 place-items-center rounded-lg border border-line bg-inset hover:border-accent aria-pressed:border-accent aria-pressed:bg-selected"
            title={option.label}
            aria-label={`Use ${option.label} icon`}
          >
            <option.Icon aria-hidden="true" size={18} />
          </button>
        ))}
      </div>
    </div>
  )
}

export function FolderAppearanceFields({ color, iconUrl, onColorChange, onIconChange }: AppearanceProps) {
  return (
    <div className="grid min-w-0 gap-3">
      <FolderColorPicker color={color} onColorChange={onColorChange} />
      <FolderIconPicker iconUrl={iconUrl} onIconChange={onIconChange} />
    </div>
  )
}
