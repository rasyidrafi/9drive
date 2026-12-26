export const galleryTabs = ['All', 'Photos', 'Videos', 'Favorites'] as const
export type GalleryTab = (typeof galleryTabs)[number]
