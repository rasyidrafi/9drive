import type { CSSProperties, SyntheticEvent } from 'react'
import { MoveHorizontal, MoveVertical } from 'lucide-react'
import { percent, sliderPercent, type CropGeometry, type ImageSize, type Position } from './thumbnail-editor-geometry'
import type { ArtBindings } from './thumbnail-editor-interaction'

type WorkspaceProps = {
  src: string
  size: ImageSize | null
  imageFailed: boolean
  saving: boolean
  description: string
  geometry: CropGeometry
  position: Position
  artBindings: ArtBindings
  updateImage: (image: ImageSize | null) => void
}

function cropControlAttributes({ geometry, position }: Pick<WorkspaceProps, 'geometry' | 'position'>) {
  if (!geometry.adjustable) return { role: 'group', 'aria-label': 'Thumbnail crop frame' } as const
  const horizontal = geometry.canMoveX
  const offset = horizontal ? position.horizontal : position.vertical
  return {
    role: 'slider',
    'aria-label': `${horizontal ? 'Horizontal' : 'Vertical'} thumbnail crop position`,
    'aria-orientation': horizontal ? 'horizontal' : 'vertical',
    'aria-valuemin': 0,
    'aria-valuemax': percent(1),
    'aria-valuenow': sliderPercent(horizontal ? offset : 1 - offset),
    'aria-valuetext': `${Math.round(percent(offset))}% from the ${horizontal ? 'left' : 'top'}`,
  } as const
}

function CropFrame({ geometry, position }: Pick<WorkspaceProps, 'geometry' | 'position'>) {
  const { travelX, travelY, frameWidth, frameHeight, canMoveX, canMoveY } = geometry
  const MoveIcon = canMoveX ? MoveHorizontal : canMoveY ? MoveVertical : null
  return <div className="thumbnail-editor-frame" aria-hidden="true" style={{
    left: `${percent(position.horizontal * travelX)}%`,
    top: `${percent(position.vertical * travelY)}%`,
    width: `${percent(frameWidth)}%`,
    height: `${percent(frameHeight)}%`,
  }}>{MoveIcon && <MoveIcon size={26} />}</div>
}

export function ThumbnailEditorWorkspace({ src, size, imageFailed, saving, description, geometry, position, artBindings, updateImage }: WorkspaceProps) {
  const artStyle: CSSProperties & { '--thumbnail-editor-height-width': string } = {
    aspectRatio: size ? `${size.width} / ${size.height}` : '1.62 / 1',
    '--thumbnail-editor-height-width': `${percent(geometry.imageRatio)}cqh`,
  }
  const disabled = !size || !geometry.adjustable || saving

  function handleLoad(event: SyntheticEvent<HTMLImageElement>) {
    const { naturalWidth: width, naturalHeight: height } = event.currentTarget
    updateImage(width && height ? { src, width, height } : null)
  }

  return <div className="thumbnail-editor-workspace" hidden={!size}>
    <div
      className="thumbnail-editor-art"
      style={artStyle}
      {...cropControlAttributes({ geometry, position })}
      aria-describedby={description}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      {...artBindings}
    >
      <img key={src} src={src} alt="" draggable={false} onLoad={handleLoad} onError={() => updateImage(null)} />
      {size && !imageFailed && <CropFrame geometry={geometry} position={position} />}
    </div>
  </div>
}
