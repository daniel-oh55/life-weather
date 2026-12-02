/**
 * Project a WGS84 latitude/longitude onto the TM plane AirKorea's 측정소정보 API uses for `tmX`/`tmY`
 * (the `getNearbyMsrstnList` request coordinates).
 *
 * ### Why this exists
 *
 * AirKorea's nearby-station lookup takes TM coordinates. The service used to obtain them by asking
 * AirKorea's `getTMStdrCrdnt` for a dong by name and matching the province/district/dong strings
 * exactly. That failed for most locations: AirKorea names 법정동 while the location catalog names
 * 행정동 (`방배동` vs `방배4동`), renamed provinces differ (`강원특별자치도` vs `강원도`), and a
 * district- or city-level location has no dong at all. Projecting the location's own coordinates
 * needs no name, no extra request, and works for every catalog entry.
 *
 * ### Which projection (checked against the live API on 2026-12-02)
 *
 * Transverse Mercator with the **corrected central meridian** of the old Korean central belt and
 * **no datum shift** from WGS84:
 *
 * - latitude of origin 38°N, central meridian 127°00′10.405″E (127.0028902777778°)
 * - scale factor 1, false easting 200,000 m, false northing 500,000 m
 * - Bessel 1841 ellipsoid, with the WGS84 latitude/longitude used as they are
 *
 * These are the EPSG:5174 parameters without its datum transformation. Evidence: projecting the
 * published position of a Seoul station this way and querying `getNearbyMsrstnList` at the result
 * returned that station at 0 km, and 0.1 km at each of four points 100 m away; the same position
 * under EPSG:5181 (central meridian 127°, GRS80) returned 0.3 km, and under EPSG:5174 with its
 * datum shift 0.4 km. An independent comparison of 66 dong coordinates from `getTMStdrCrdnt`
 * agreed on the ~250 m westward offset the corrected meridian produces.
 *
 * The ellipsoid matters little here (GRS80 instead of Bessel moves the result by about 5 m in Seoul
 * and under 60 m in Jeju). The result only has to pick the nearest monitoring station, and stations
 * are kilometres apart.
 *
 * Pure and synchronous: no network, clock, environment, or logging.
 */

/** Latitude/longitude in decimal degrees (WGS84). */
export interface AirKoreaTmProjectionInput {
  readonly latitude: number;
  readonly longitude: number;
}

/** AirKorea TM plane coordinates in metres. */
export interface AirKoreaTmCoordinate {
  readonly tmX: number;
  readonly tmY: number;
}

/**
 * The projector seam the location air-quality service depends on. Returns `null` for a position
 * that cannot be projected onto the Korean TM plane.
 */
export type AirKoreaTmProjector = (input: AirKoreaTmProjectionInput) => AirKoreaTmCoordinate | null;

/** Bessel 1841. */
const SEMI_MAJOR_AXIS_METERS = 6377397.155;
const FLATTENING = 1 / 299.1528128;

const LATITUDE_OF_ORIGIN_DEGREES = 38;
/** 127°00′10.405″E — the corrected central meridian of the Korean central belt. */
const CENTRAL_MERIDIAN_DEGREES = 127.0028902777778;
const FALSE_EASTING_METERS = 200_000;
const FALSE_NORTHING_METERS = 500_000;

/**
 * The area the projection is used for: South Korea with a generous margin. Outside it the
 * series below is still defined, but no AirKorea station is, so the position is rejected.
 */
const MIN_LATITUDE_DEGREES = 32;
const MAX_LATITUDE_DEGREES = 39.5;
const MIN_LONGITUDE_DEGREES = 123.5;
const MAX_LONGITUDE_DEGREES = 132.5;

const DEGREES_TO_RADIANS = Math.PI / 180;

const ECCENTRICITY_SQUARED = FLATTENING * (2 - FLATTENING);
const SECOND_ECCENTRICITY_SQUARED = ECCENTRICITY_SQUARED / (1 - ECCENTRICITY_SQUARED);

/** Length of the meridian arc from the equator to `latitudeRadians`. */
function meridianArcMeters(latitudeRadians: number): number {
  const e2 = ECCENTRICITY_SQUARED;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  return (
    SEMI_MAJOR_AXIS_METERS *
    ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * latitudeRadians -
      ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * latitudeRadians) +
      ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * latitudeRadians) -
      ((35 * e6) / 3072) * Math.sin(6 * latitudeRadians))
  );
}

const ORIGIN_MERIDIAN_ARC_METERS = meridianArcMeters(LATITUDE_OF_ORIGIN_DEGREES * DEGREES_TO_RADIANS);

/** Round to a tenth of a metre: far finer than the lookup needs, and stable as a cache key. */
function roundToDecimeter(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Project a WGS84 position to AirKorea TM coordinates, or return `null` when either value is not a
 * finite number or the position lies outside the supported area.
 */
export function projectLatitudeLongitudeToAirKoreaTm(
  input: AirKoreaTmProjectionInput,
): AirKoreaTmCoordinate | null {
  const { latitude, longitude } = input;
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < MIN_LATITUDE_DEGREES ||
    latitude > MAX_LATITUDE_DEGREES ||
    longitude < MIN_LONGITUDE_DEGREES ||
    longitude > MAX_LONGITUDE_DEGREES
  ) {
    return null;
  }

  // Standard Transverse Mercator forward series (Snyder, "Map Projections: A Working Manual").
  const phi = latitude * DEGREES_TO_RADIANS;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const tanPhi = Math.tan(phi);

  const N = SEMI_MAJOR_AXIS_METERS / Math.sqrt(1 - ECCENTRICITY_SQUARED * sinPhi * sinPhi);
  const T = tanPhi * tanPhi;
  const C = SECOND_ECCENTRICITY_SQUARED * cosPhi * cosPhi;
  const A = (longitude - CENTRAL_MERIDIAN_DEGREES) * DEGREES_TO_RADIANS * cosPhi;
  const A2 = A * A;

  const easting =
    FALSE_EASTING_METERS +
    N *
      (A +
        ((1 - T + C) * A2 * A) / 6 +
        ((5 - 18 * T + T * T + 72 * C - 58 * SECOND_ECCENTRICITY_SQUARED) * A2 * A2 * A) / 120);

  const northing =
    FALSE_NORTHING_METERS +
    (meridianArcMeters(phi) -
      ORIGIN_MERIDIAN_ARC_METERS +
      N *
        tanPhi *
        (A2 / 2 +
          ((5 - T + 9 * C + 4 * C * C) * A2 * A2) / 24 +
          ((61 - 58 * T + T * T + 600 * C - 330 * SECOND_ECCENTRICITY_SQUARED) * A2 * A2 * A2) / 720));

  return { tmX: roundToDecimeter(easting), tmY: roundToDecimeter(northing) };
}
