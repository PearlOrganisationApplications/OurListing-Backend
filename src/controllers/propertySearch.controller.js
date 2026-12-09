import Property from '../models/Property.js';

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parseFiniteNumber = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
};

const haversineDistanceKm = (lat1, lon1, lat2, lon2) => {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

export const publicSearchProperties = async (req, res) => {
  try {
    const {
      location,
      latitude,
      longitude,
      lat,
      lng,
      lon,
      radius = 10,
      listingType,
      price,
      priceTolerance = 0.2,
      minPrice,
      maxPrice,
      propertyType,
      page = 1,
      limit = 20,
    } = req.query;

    const rawLat = latitude ?? lat;
    const rawLng = longitude ?? lng ?? lon;

    const hasLat = rawLat !== undefined && rawLat !== '';
    const hasLng = rawLng !== undefined && rawLng !== '';

    if (hasLat !== hasLng) {
      return res.status(400).json({
        success: false,
        message: 'Both latitude and longitude are required when searching by coordinates',
      });
    }

    const parsedLat = hasLat ? parseFiniteNumber(rawLat) : null;
    const parsedLng = hasLng ? parseFiniteNumber(rawLng) : null;
    if (
      (hasLat && (Number.isNaN(parsedLat) || parsedLat < -90 || parsedLat > 90)) ||
      (hasLng && (Number.isNaN(parsedLng) || parsedLng < -180 || parsedLng > 180))
    ) {
      return res.status(400).json({
        success: false,
        message: 'Invalid latitude or longitude',
      });
    }

    const parsedRadius = parseFiniteNumber(radius);
    if (parsedRadius === null || Number.isNaN(parsedRadius) || parsedRadius <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid radius. Must be a positive number',
      });
    }

    const parsedPrice = parseFiniteNumber(price);
    if (parsedPrice !== null && (Number.isNaN(parsedPrice) || parsedPrice < 0)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid price. Must be a non-negative number',
      });
    }

    const parsedTolerance = parseFiniteNumber(priceTolerance);
    if (
      parsedTolerance === null ||
      Number.isNaN(parsedTolerance) ||
      parsedTolerance < 0 ||
      parsedTolerance > 1
    ) {
      return res.status(400).json({
        success: false,
        message: 'Invalid priceTolerance. Must be between 0 and 1',
      });
    }

    const parsedMinPrice = parseFiniteNumber(minPrice);
    const parsedMaxPrice = parseFiniteNumber(maxPrice);
    if (
      (parsedMinPrice !== null && (Number.isNaN(parsedMinPrice) || parsedMinPrice < 0)) ||
      (parsedMaxPrice !== null && (Number.isNaN(parsedMaxPrice) || parsedMaxPrice < 0))
    ) {
      return res.status(400).json({
        success: false,
        message: 'Invalid minPrice or maxPrice',
      });
    }

    const parsedPage = Math.max(1, Number.parseInt(page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));

    const query = { status: 'ACTIVE' };

    const trimmedLocation = typeof location === 'string' ? location.trim() : '';
    const locationRegex = trimmedLocation
      ? new RegExp(escapeRegex(trimmedLocation), 'i')
      : null;

    let geoFilter = null;
    if (parsedLat !== null && parsedLng !== null) {
      const latDelta = parsedRadius / 111.32;
      const cosLat = Math.max(Math.cos((parsedLat * Math.PI) / 180), 0.01);
      const lngDelta = parsedRadius / (111.32 * cosLat);

      geoFilter = {
        latitude: { $gte: parsedLat - latDelta, $lte: parsedLat + latDelta },
        longitude: { $gte: parsedLng - lngDelta, $lte: parsedLng + lngDelta },
      };
    }

    if (locationRegex && geoFilter) {
      query.$or = [{ location: locationRegex }, geoFilter];
    } else if (locationRegex) {
      query.location = locationRegex;
    } else if (geoFilter) {
      Object.assign(query, geoFilter);
    }

    if (listingType) {
      query.listingType = String(listingType).trim().toUpperCase();
    }
    if (propertyType) {
      query.propertyType = new RegExp(escapeRegex(String(propertyType).trim()), 'i');
    }

    let effectiveMinPrice = parsedMinPrice;
    let effectiveMaxPrice = parsedMaxPrice;
    if (parsedPrice !== null) {
      const rangeMin = parsedPrice * (1 - parsedTolerance);
      const rangeMax = parsedPrice * (1 + parsedTolerance);
      effectiveMinPrice =
        effectiveMinPrice !== null ? Math.max(effectiveMinPrice, rangeMin) : rangeMin;
      effectiveMaxPrice =
        effectiveMaxPrice !== null ? Math.min(effectiveMaxPrice, rangeMax) : rangeMax;
    }

    if (effectiveMinPrice !== null || effectiveMaxPrice !== null) {
      query.price = {};
      if (effectiveMinPrice !== null) query.price.$gte = effectiveMinPrice;
      if (effectiveMaxPrice !== null) query.price.$lte = effectiveMaxPrice;
    }

    const properties = await Property.find(query)
      .populate('ownerId', 'name email number address role')
      .sort({ createdAt: -1 });

    const enriched = [];
    for (const prop of properties) {
      const hasCoords =
        typeof prop.latitude === 'number' && typeof prop.longitude === 'number';
      const distanceKm =
        parsedLat !== null && parsedLng !== null && hasCoords
          ? haversineDistanceKm(parsedLat, parsedLng, prop.latitude, prop.longitude)
          : null;

      const matchesGeo = distanceKm !== null && distanceKm <= parsedRadius;
      const matchesLocation = locationRegex
        ? locationRegex.test(prop.location || '')
        : false;

      if (parsedLat !== null && parsedLng !== null) {
        if (locationRegex) {
          if (!matchesLocation && !matchesGeo) continue;
        } else if (!matchesGeo) {
          continue;
        }
      }

      const priceDiff = parsedPrice !== null ? Math.abs(prop.price - parsedPrice) : null;

      enriched.push({
        prop,
        distanceKm,
        priceDiff,
      });
    }

    enriched.sort((a, b) => {
      if (parsedPrice !== null && parsedLat !== null && parsedLng !== null) {
        const scoreA =
          (parsedPrice > 0 ? a.priceDiff / parsedPrice : a.priceDiff) +
          (a.distanceKm !== null ? a.distanceKm / parsedRadius : 1);
        const scoreB =
          (parsedPrice > 0 ? b.priceDiff / parsedPrice : b.priceDiff) +
          (b.distanceKm !== null ? b.distanceKm / parsedRadius : 1);
        if (scoreA !== scoreB) return scoreA - scoreB;
      } else if (parsedPrice !== null) {
        if (a.priceDiff !== b.priceDiff) return a.priceDiff - b.priceDiff;
      } else if (parsedLat !== null && parsedLng !== null) {
        const distA = a.distanceKm ?? Number.POSITIVE_INFINITY;
        const distB = b.distanceKm ?? Number.POSITIVE_INFINITY;
        if (distA !== distB) return distA - distB;
      }
      return new Date(b.prop.createdAt || 0) - new Date(a.prop.createdAt || 0);
    });

    const total = enriched.length;
    const totalPages = Math.ceil(total / parsedLimit) || 1;
    const start = (parsedPage - 1) * parsedLimit;
    const paginated = enriched.slice(start, start + parsedLimit).map(({ prop, distanceKm }) => ({
      id: prop._id,
      title: prop.title,
      info: prop.info,
      user: prop.ownerId
        ? {
            id: prop.ownerId._id,
            email: prop.ownerId.email,
            name: prop.ownerId.name,
            number: prop.ownerId.number,
            address: prop.ownerId.address,
            role: prop.ownerId.role,
          }
        : null,
      listingType: prop.listingType,
      price: prop.price,
      location: prop.location,
      landArea: prop.landArea,
      latitude: prop.latitude,
      longitude: prop.longitude,
      ...(distanceKm !== null ? { distanceKm: Number(distanceKm.toFixed(2)) } : {}),
      photos: prop.photos,
      propertyType: prop.propertyType,
      features: prop.features,
      status: prop.status,
      createdAt: prop.createdAt,
    }));

    return res.status(200).json({
      success: true,
      count: paginated.length,
      total,
      page: parsedPage,
      totalPages,
      data: paginated,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Server Error',
      error: error.message,
    });
  }
};
