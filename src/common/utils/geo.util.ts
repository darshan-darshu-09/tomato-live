const EARTH_RADIUS_KM = 6371;
const ROAD_WINDING_FACTOR = 1.3;
const BASE_CITY_SPEED_KMH = 24;

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function estimateEtaSeconds(params: {
  status: string;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  riderLat?: number | null;
  riderLng?: number | null;
  riderSpeedKmh?: number | null;
  surgeMultiplier?: number;
}): number | null {
  const {
    status,
    restaurantLat,
    restaurantLng,
    deliveryLat,
    deliveryLng,
    riderLat,
    riderLng,
    riderSpeedKmh,
    surgeMultiplier = 1.0,
  } = params;

  if (status === 'DELIVERED') return 0;
  if (status === 'CANCELLED') return null;

  const trafficFactor = Math.min(1.6, 1 + (Math.max(1, surgeMultiplier) - 1) * 0.4);
  const effectiveSpeedKmh = Math.max(
    10,
    Math.min(45, (riderSpeedKmh && riderSpeedKmh >= 5 ? riderSpeedKmh : BASE_CITY_SPEED_KMH) / trafficFactor),
  );

  const restToCustomerKm = haversineKm(restaurantLat, restaurantLng, deliveryLat, deliveryLng) * ROAD_WINDING_FACTOR;

  if (status === 'PICKED_UP') {
    if (riderLat != null && riderLng != null) {
      const distKm = haversineKm(riderLat, riderLng, deliveryLat, deliveryLng) * ROAD_WINDING_FACTOR;
      if (distKm < 0.05) return 30;
      return Math.max(30, Math.round((distKm / effectiveSpeedKmh) * 3600));
    }
    return Math.max(60, Math.round((restToCustomerKm / effectiveSpeedKmh) * 3600));
  }

  // PLACED, ACCEPTED, READY
  let travelKm = restToCustomerKm;
  let prepBufferSec = status === 'PLACED' ? 600 : status === 'ACCEPTED' ? 360 : 90;

  if (riderLat != null && riderLng != null) {
    const riderToRestKm = haversineKm(riderLat, riderLng, restaurantLat, restaurantLng) * ROAD_WINDING_FACTOR;
    travelKm += riderToRestKm;
    prepBufferSec = status === 'READY' ? 60 : prepBufferSec;
  }

  return Math.max(60, Math.round((travelKm / effectiveSpeedKmh) * 3600 + prepBufferSec));
}

/**
 * Coarse ~2.2km grid bucket key for surge demand/supply calculation.
 */
export function geoGridKey(lat: number, lng: number): string {
  const latBucket = Math.floor(lat / 0.02);
  const lngBucket = Math.floor(lng / 0.02);
  return `${latBucket}:${lngBucket}`;
}