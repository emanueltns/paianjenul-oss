// Satellite view of a company's registered office, from Esri's World Imagery
// raster tile service.
//
// LICENSING, determined 2026-09-23. The full write-up with the quotes and the
// probes is docs/satellite-imagery-licensing.md; the two rules that constrain
// this file:
//
//   1. The keyless ArcGIS Online tile host, the one that answered 200 during
//      the 2026-08-25 spike, may not be used. Esri's terms require an ArcGIS
//      subscription, so the only compliant Esri source is the token host below
//      with a key from the owner's ArcGIS Location Platform account. A 200 from
//      a tile host is not evidence of a licence, the token host serves tiles
//      even for an invalid token.
//
//      With no key the card falls back to EOX Sentinel-2 cloudless 2017. Only
//      the 2016 and 2017 layers are CC BY 4.0; 2018 onwards are
//      CC BY-NC-SA, so no later year may be swapped in for fresher imagery.
//      EOX's maps page allows use in applications given attribution and a link
//      back, and runs the host as-is with no availability guarantee.
//   2. Attribution to Esri and its data providers is a condition of the
//      licence, so a rendered tile always carries ATTRIBUTION.
//
// Precision constraint: the upstream API resolves an address to a locality
// centroid, never to a street (resolve_geo in paianjenul-api/server.py). Only
// a Pro view asks /api/geocode for the building itself; with that answer the
// zoom goes to street scale, without it the zoom stays at town scale and the
// card copy says so rather than implying the building was located.
const TILE_HOST = 'https://ibasemaps-api.arcgis.com'
const TILE_PATH = '/arcgis/rest/services/World_Imagery/MapServer/tile'
// Both read from the service's own tileInfo: 256 px tiles on the standard Web
// Mercator grid with the origin at the top left, which is what the {z}/{y}/{x}
// math below assumes.
const TILE_PX = 256
// Level 14 is 9.55 m/px projected, about 6.6 m/px and 1.7 km across at Romanian
// latitudes: one small town per tile. Deeper zooms would frame a single roof,
// which locality-level coordinates cannot honestly support.
const LOCALITY_ZOOM = 14
// Level 17 is about 220 m across: the building and the street it stands on,
// which a house-number match can honestly support.
const STREET_ZOOM = 17
// Verbatim copyrightText of the World_Imagery service. The contributor list
// varies by area and zoom (638 entries), so the card shows the service-level
// string that covers every contributor instead of guessing per tile.
const ATTRIBUTION = 'Esri, Vantor, Earthstar Geographics, and the GIS User Community'
const TERMS_URL = 'https://www.arcgis.com/home/item.html?id=10df2279f9684e4a9f6a7f08febac2a9'
// About 10 m per pixel, which is coarser than Esri but not a real loss when
// the pin marks a town centroid either way.
const EOX_TILE_BASE = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2017_3857/default/g'
const EOX_ATTRIBUTION = 'Sentinel-2 cloudless 2017, EOX IT Services GmbH (conține date Copernicus Sentinel modificate, 2017), CC BY 4.0'
const EOX_LINK = 'https://maps.eox.at/'

// Which imagery the card uses, decided by whether the owner has set an Esri key.
function imagerySource(apiKey) {
  return apiKey
    ? { id: 'esri', attribution: ATTRIBUTION, link: TERMS_URL, zoom: LOCALITY_ZOOM, streetZoom: STREET_ZOOM }
    // 10 m data upsampled to level 14 reads as mush on a phone-width card;
    // one level out is sharp and still frames a single town. At level 16 and
    // deeper a 10 m pixel covers the whole card, so a located building gets
    // level 15, about 870 m across: its blocks, not its roof.
    : { id: 'eox-s2-2017', attribution: EOX_ATTRIBUTION, link: EOX_LINK, zoom: LOCALITY_ZOOM - 1, streetZoom: 15 }
}

// The zoom a precision earns from a source.
function zoomFor(source, precision) {
  return precision === 'street' ? source.streetZoom : source.zoom
}

// The located pin is Nominatim's answer over OpenStreetMap data, which ODbL
// asks to credit wherever it is shown.
const GEOCODE_ATTRIBUTION = '© contribuitorii OpenStreetMap'
const GEOCODE_LINK = 'https://www.openstreetmap.org/copyright'
// Web Mercator cannot represent the poles.
const MAX_LAT = 85.05112878

// Which tile holds the point, and where inside that tile the point falls.
// leftPct/topPct are percentages of the tile, so the pin can be placed with
// CSS on a tile rendered at any size.
function tilePlacement(lat, lng, zoom = LOCALITY_ZOOM) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (lat > MAX_LAT || lat < -MAX_LAT) return null
  if (lng < -180 || lng > 180) return null
  const n = 2 ** zoom
  const xf = ((lng + 180) / 360) * n
  const rad = (lat * Math.PI) / 180
  const yf = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n
  const x = Math.floor(xf)
  const y = Math.floor(yf)
  return { z: zoom, x, y, leftPct: (xf - x) * 100, topPct: (yf - y) * 100 }
}

// The precisions known to be at least locality level. A county centroid can sit
// 80 km from the office, so it is not a view of anything, and an unrecognised
// value renders nothing rather than a picture that claims more than the
// coordinates support. `street` is only ever /api/geocode's house-number
// match; a new precision name needs its own zoom and card copy.
const SHOWABLE_PRECISIONS = ['locality', 'street']

// Is there a tile worth showing for this company at all.
function hqTileTarget({ lat, lng, geoPrecision, zoom = LOCALITY_ZOOM }) {
  if (!SHOWABLE_PRECISIONS.includes(geoPrecision)) return null
  return tilePlacement(lat, lng, zoom)
}

// The tile URL, or null. Esri meters imagery per tile, so the Pro gate lives
// here rather than in the markup: a free account cannot cause a tile request
// even if a caller renders the locked panel.
function hqTileUrl({ lat, lng, geoPrecision, apiKey, isPro, zoom = LOCALITY_ZOOM }) {
  if (!isPro) return null
  const p = hqTileTarget({ lat, lng, geoPrecision, zoom })
  if (!p) return null
  if (!apiKey) return `${EOX_TILE_BASE}/${p.z}/${p.y}/${p.x}.jpg`
  return `${TILE_HOST}${TILE_PATH}/${p.z}/${p.y}/${p.x}?token=${encodeURIComponent(apiKey)}`
}

// The coordinate chip on the panel. Three decimals, about 100 m, is honest
// about a centroid and matches the approved mockup; a located building gets
// four, about 10 m.
function formatCoords(lat, lng, digits = 3) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  return `${lat.toFixed(digits)}, ${lng.toFixed(digits)}`
}

module.exports = {
  TILE_HOST,
  SHOWABLE_PRECISIONS,
  TILE_PATH,
  TILE_PX,
  LOCALITY_ZOOM,
  STREET_ZOOM,
  ATTRIBUTION,
  GEOCODE_ATTRIBUTION,
  GEOCODE_LINK,
  TERMS_URL,
  EOX_TILE_BASE,
  EOX_ATTRIBUTION,
  EOX_LINK,
  imagerySource,
  zoomFor,
  tilePlacement,
  hqTileTarget,
  hqTileUrl,
  formatCoords,
}
