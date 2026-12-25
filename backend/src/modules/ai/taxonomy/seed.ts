import type { TaxonomyDocument } from './types.js'

// Default seed v1: 12 roots (the last one terminal), max depth 2.
// `requiresChild` roots are the ones whose bare L1 label is not actionable alone:
// animal / food / document / vehicle. Catalogue may list > maxChildrenPerRoot
// children; only emitted children per image are capped.
export const DEFAULT_TAXONOMY_V1: TaxonomyDocument = {
  version: 1,
  maxRoots: 12,
  maxChildrenPerRoot: 4,
  maxNodesPerImage: 64,
  roots: [
    {
      id: 'person', label: 'person', requiresChild: false,
      children: [
        { id: 'single_person', label: 'single person' },
        { id: 'group_of_people', label: 'group of people' },
        { id: 'portrait_close_up', label: 'portrait close-up' },
        { id: 'crowd', label: 'crowd' },
        { id: 'other_person', label: 'other person' },
      ],
    },
    {
      id: 'animal', label: 'animal', requiresChild: true,
      children: [
        { id: 'dog', label: 'dog' },
        { id: 'cat', label: 'cat' },
        { id: 'bird', label: 'bird' },
        { id: 'fish_and_aquatic', label: 'fish and aquatic animals' },
        { id: 'horse_and_farm_animal', label: 'horse and farm animals' },
        { id: 'wild_animal', label: 'wild animal' },
        { id: 'insect', label: 'insect' },
        { id: 'other_animal', label: 'other animal' },
      ],
    },
    {
      id: 'plant', label: 'plant', requiresChild: false,
      children: [
        { id: 'tree', label: 'tree' },
        { id: 'flower', label: 'flower' },
        { id: 'foliage_and_grass', label: 'foliage and grass' },
        { id: 'fruit_or_vegetable_plant', label: 'fruit or vegetable plant' },
        { id: 'houseplant', label: 'houseplant' },
        { id: 'other_plant', label: 'other plant' },
      ],
    },
    {
      id: 'food', label: 'food', requiresChild: true,
      children: [
        { id: 'dish_or_meal', label: 'dish or meal' },
        { id: 'fruit', label: 'fruit' },
        { id: 'vegetable', label: 'vegetable' },
        { id: 'drink', label: 'drink' },
        { id: 'dessert_or_snack', label: 'dessert or snack' },
        { id: 'packaged_food', label: 'packaged food' },
        { id: 'other_food', label: 'other food' },
      ],
    },
    {
      id: 'document', label: 'document', requiresChild: true,
      children: [
        { id: 'letter_or_paperwork', label: 'letter or paperwork' },
        { id: 'receipt_or_invoice', label: 'receipt or invoice' },
        { id: 'book_or_newspaper_page', label: 'book or newspaper page' },
        { id: 'form', label: 'form' },
        { id: 'sign_poster_or_label', label: 'sign, poster, or label' },
        { id: 'other_document', label: 'other document' },
      ],
    },
    {
      id: 'screenshot', label: 'screenshot', requiresChild: false,
      children: [
        { id: 'app_or_phone_ui', label: 'app or phone UI' },
        { id: 'chat_or_social_media', label: 'chat or social media' },
        { id: 'web_page', label: 'web page' },
        { id: 'desktop_or_window', label: 'desktop or window' },
        { id: 'code_or_terminal', label: 'code or terminal' },
        { id: 'game_screen', label: 'game screen' },
        { id: 'other_screenshot', label: 'other screen content' },
      ],
    },
    {
      id: 'vehicle', label: 'vehicle', requiresChild: true,
      children: [
        { id: 'car', label: 'car' },
        { id: 'motorcycle', label: 'motorcycle' },
        { id: 'bicycle', label: 'bicycle' },
        { id: 'bus_or_truck', label: 'bus or truck' },
        { id: 'train', label: 'train' },
        { id: 'boat_or_ship', label: 'boat or ship' },
        { id: 'aircraft', label: 'aircraft' },
        { id: 'other_vehicle', label: 'other vehicle' },
      ],
    },
    {
      id: 'landscape', label: 'landscape', requiresChild: false,
      children: [
        { id: 'mountain_or_hill', label: 'mountain or hill' },
        { id: 'beach_or_coast', label: 'beach or coast' },
        { id: 'forest', label: 'forest' },
        { id: 'park_or_garden', label: 'park or garden' },
        { id: 'river_lake_or_waterfall', label: 'river, lake, or waterfall' },
        { id: 'field_or_farmland', label: 'field or farmland' },
        { id: 'other_landscape', label: 'other landscape' },
      ],
    },
    {
      id: 'building', label: 'building', requiresChild: false,
      children: [
        { id: 'house', label: 'house' },
        { id: 'city_building', label: 'city building' },
        { id: 'landmark_or_monument', label: 'landmark or monument' },
        { id: 'street_or_urban_scene', label: 'street or urban scene' },
        { id: 'architecture_detail', label: 'architecture detail' },
        { id: 'construction_site', label: 'construction site' },
        { id: 'other_building', label: 'other building' },
      ],
    },
    {
      id: 'interior', label: 'interior', requiresChild: false,
      children: [
        { id: 'living_area', label: 'living area' },
        { id: 'bedroom', label: 'bedroom' },
        { id: 'kitchen', label: 'kitchen' },
        { id: 'bathroom', label: 'bathroom' },
        { id: 'workspace_office', label: 'workspace or office' },
        { id: 'commercial_interior', label: 'commercial interior' },
        { id: 'other_interior', label: 'other interior' },
      ],
    },
    {
      id: 'everyday_object', label: 'everyday object', requiresChild: false,
      children: [
        { id: 'furniture', label: 'furniture' },
        { id: 'clothing_and_accessories', label: 'clothing and accessories' },
        { id: 'electronics', label: 'electronics' },
        { id: 'toy_or_game', label: 'toy or game' },
        { id: 'tool_or_equipment', label: 'tool or equipment' },
        { id: 'product_or_packaging', label: 'product or packaging' },
        { id: 'artwork', label: 'artwork' },
        { id: 'other_everyday_object', label: 'other object' },
      ],
    },
    {
      id: 'other', label: 'other', requiresChild: false, terminal: true,
      children: [],
    },
  ],
}
