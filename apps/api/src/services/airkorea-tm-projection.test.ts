import { describe, expect, it } from 'vitest';

import { projectLatitudeLongitudeToAirKoreaTm } from './airkorea-tm-projection.js';

describe('projectLatitudeLongitudeToAirKoreaTm — reference points', () => {
  it('maps the projection origin to the false easting and northing', () => {
    expect(
      projectLatitudeLongitudeToAirKoreaTm({ latitude: 38, longitude: 127.0028902777778 }),
    ).toEqual({ tmX: 200000, tmY: 500000 });
  });

  it('reproduces the TM position of the live-checked Seoul station', () => {
    // The published WGS84 position of AirKorea's 중구 station. On 2026-12-02 getNearbyMsrstnList
    // returned that station at 0 km for exactly these TM coordinates (and 0.1 km 100 m away in each
    // of the four directions), which is what fixes the projection parameters.
    expect(
      projectLatitudeLongitudeToAirKoreaTm({ latitude: 37.564639, longitude: 126.975961 }),
    ).toEqual({ tmX: 197621.1, tmY: 451683.8 });
  });

  it('is not the uncorrected-meridian projection, which is about 256 m further east in Seoul', () => {
    const projected = projectLatitudeLongitudeToAirKoreaTm({
      latitude: 37.564639,
      longitude: 126.975961,
    });

    // EPSG:5181-style (central meridian exactly 127°E) would give tmX ≈ 197876.
    expect(projected!.tmX).toBeLessThan(197700);
    expect(projected!.tmX).toBeGreaterThan(197550);
  });
});

describe('projectLatitudeLongitudeToAirKoreaTm — geometry', () => {
  it('increases tmX to the east and tmY to the north, by about the ground distance', () => {
    const base = projectLatitudeLongitudeToAirKoreaTm({ latitude: 37.5, longitude: 127 })!;
    const east = projectLatitudeLongitudeToAirKoreaTm({ latitude: 37.5, longitude: 127.01 })!;
    const north = projectLatitudeLongitudeToAirKoreaTm({ latitude: 37.51, longitude: 127 })!;

    // 0.01° of longitude at 37.5°N is about 884 m; 0.01° of latitude is about 1,110 m.
    expect(east.tmX - base.tmX).toBeGreaterThan(870);
    expect(east.tmX - base.tmX).toBeLessThan(900);
    expect(Math.abs(east.tmY - base.tmY)).toBeLessThan(1);
    expect(north.tmY - base.tmY).toBeGreaterThan(1100);
    expect(north.tmY - base.tmY).toBeLessThan(1120);
    expect(Math.abs(north.tmX - base.tmX)).toBeLessThan(1);
  });

  it('is symmetric about the central meridian', () => {
    const west = projectLatitudeLongitudeToAirKoreaTm({
      latitude: 36,
      longitude: 127.0028902777778 - 1,
    })!;
    const east = projectLatitudeLongitudeToAirKoreaTm({
      latitude: 36,
      longitude: 127.0028902777778 + 1,
    })!;

    expect(east.tmX - 200000).toBeCloseTo(200000 - west.tmX, 0);
    expect(east.tmY).toBeCloseTo(west.tmY, 0);
  });

  it('places the far corners of the country where expected', () => {
    // Jeju (south-west) and Ulleungdo (far east): west/south and east/north of the origin.
    const jeju = projectLatitudeLongitudeToAirKoreaTm({ latitude: 33.4996, longitude: 126.5312 })!;
    const ulleung = projectLatitudeLongitudeToAirKoreaTm({ latitude: 37.4844, longitude: 130.9057 })!;

    expect(jeju.tmX).toBeLessThan(200000);
    expect(jeju.tmY).toBeLessThan(10000);
    expect(jeju.tmY).toBeGreaterThan(-10000);
    expect(ulleung.tmX).toBeGreaterThan(500000);
  });

  it('returns values rounded to a tenth of a metre', () => {
    const { tmX, tmY } = projectLatitudeLongitudeToAirKoreaTm({
      latitude: 35.1796,
      longitude: 129.0756,
    })!;

    expect(Math.round(tmX * 10) / 10).toBe(tmX);
    expect(Math.round(tmY * 10) / 10).toBe(tmY);
  });
});

describe('projectLatitudeLongitudeToAirKoreaTm — unsupported input', () => {
  it.each([
    ['NaN latitude', { latitude: Number.NaN, longitude: 127 }],
    ['infinite longitude', { latitude: 37, longitude: Number.POSITIVE_INFINITY }],
    ['null island', { latitude: 0, longitude: 0 }],
    ['too far south', { latitude: 31.9, longitude: 127 }],
    ['too far north', { latitude: 39.6, longitude: 127 }],
    ['too far west', { latitude: 37, longitude: 123.4 }],
    ['too far east', { latitude: 37, longitude: 132.6 }],
  ])('returns null for %s', (_name, input) => {
    expect(projectLatitudeLongitudeToAirKoreaTm(input)).toBeNull();
  });

  it('accepts the edges of the supported area', () => {
    expect(projectLatitudeLongitudeToAirKoreaTm({ latitude: 32, longitude: 123.5 })).not.toBeNull();
    expect(projectLatitudeLongitudeToAirKoreaTm({ latitude: 39.5, longitude: 132.5 })).not.toBeNull();
  });
});
