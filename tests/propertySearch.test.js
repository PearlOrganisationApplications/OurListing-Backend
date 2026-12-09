import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import Property from '../src/models/Property.js';
import propertySearchRoutes from '../src/routes/propertySearch.routes.js';

function matchesCondition(value, condition) {
  if (condition instanceof RegExp) {
    return typeof value === 'string' && condition.test(value);
  }
  if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
    if ('$gte' in condition && !(typeof value === 'number' && value >= condition.$gte)) {
      return false;
    }
    if ('$lte' in condition && !(typeof value === 'number' && value <= condition.$lte)) {
      return false;
    }
    return true;
  }
  return value === condition;
}

function matchesQuery(doc, query) {
  for (const [key, condition] of Object.entries(query)) {
    if (key === '$or') {
      const anyMatch = condition.some((subQuery) => matchesQuery(doc, subQuery));
      if (!anyMatch) return false;
      continue;
    }
    if (!matchesCondition(doc[key], condition)) {
      return false;
    }
  }
  return true;
}

function createMockProperties() {
  return [
    {
      _id: '65f000000000000000000001',
      title: 'Sea View Apartment',
      info: '2BHK near beach',
      listingType: 'SELL',
      propertyType: 'Apartment',
      price: 500000,
      location: 'Bandra West, Mumbai',
      latitude: 19.06,
      longitude: 72.83,
      landArea: '1200 sqft',
      features: { bedroom: 2, bathroom: 2, balcony: 1 },
      photos: [],
      status: 'ACTIVE',
      ownerId: { _id: 'u1', name: 'Owner 1', email: 'o1@test.com', role: 'OWNER' },
      createdAt: new Date('2026-01-01T00:00:00Z'),
    },
    {
      _id: '65f000000000000000000002',
      title: 'Cozy Studio Bandra',
      info: '1BHK compact',
      listingType: 'SELL',
      propertyType: 'Studio',
      price: 550000,
      location: 'Bandra East, Mumbai',
      latitude: 19.065,
      longitude: 72.845,
      landArea: '650 sqft',
      features: { bedroom: 1, bathroom: 1, balcony: 0 },
      photos: [],
      status: 'ACTIVE',
      ownerId: { _id: 'u2', name: 'Owner 2', email: 'o2@test.com', role: 'OWNER' },
      createdAt: new Date('2026-01-02T00:00:00Z'),
    },
    {
      _id: '65f000000000000000000003',
      title: 'Luxury Villa Juhu',
      info: '4BHK villa',
      listingType: 'SELL',
      propertyType: 'Villa',
      price: 2000000,
      location: 'Juhu, Mumbai',
      latitude: 19.098,
      longitude: 72.826,
      landArea: '4000 sqft',
      features: { bedroom: 4, bathroom: 4, balcony: 2 },
      photos: [],
      status: 'ACTIVE',
      ownerId: { _id: 'u3', name: 'Owner 3', email: 'o3@test.com', role: 'OWNER' },
      createdAt: new Date('2026-01-03T00:00:00Z'),
    },
    {
      _id: '65f000000000000000000004',
      title: 'Delhi Garden Flat',
      info: '3BHK flat',
      listingType: 'SELL',
      propertyType: 'Apartment',
      price: 480000,
      location: 'Saket, New Delhi',
      latitude: 28.524,
      longitude: 77.206,
      landArea: '1500 sqft',
      features: { bedroom: 3, bathroom: 2, balcony: 1 },
      photos: [],
      status: 'ACTIVE',
      ownerId: { _id: 'u4', name: 'Owner 4', email: 'o4@test.com', role: 'OWNER' },
      createdAt: new Date('2026-01-04T00:00:00Z'),
    },
    {
      _id: '65f000000000000000000005',
      title: 'Sold Bandra Loft',
      info: 'Already sold',
      listingType: 'SELL',
      propertyType: 'Apartment',
      price: 500000,
      location: 'Bandra West, Mumbai',
      latitude: 19.06,
      longitude: 72.83,
      landArea: '1000 sqft',
      features: { bedroom: 2, bathroom: 2, balcony: 1 },
      photos: [],
      status: 'SOLD',
      ownerId: { _id: 'u5', name: 'Owner 5', email: 'o5@test.com', role: 'OWNER' },
      createdAt: new Date('2026-01-05T00:00:00Z'),
    },
  ];
}

import { EventEmitter } from 'node:events';

function invokeApp(app, path) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = 'GET';
    req.url = path;
    req.originalUrl = path;
    req.headers = {};
    req.connection = {};
    req.socket = {};

    const resHeaders = {};
    let bodyText = '';
    const res = new EventEmitter();
    res.statusCode = 200;
    res.locals = {};
    res.setHeader = (name, val) => {
      resHeaders[name.toLowerCase()] = val;
    };
    res.getHeader = (name) => resHeaders[name.toLowerCase()];
    res.removeHeader = (name) => {
      delete resHeaders[name.toLowerCase()];
    };
    res.writeHead = (code, headers = {}) => {
      res.statusCode = code;
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v);
      }
      return res;
    };
    res.write = (chunk) => {
      bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      return true;
    };
    res.end = (chunk) => {
      if (chunk !== undefined && chunk !== null) {
        res.write(chunk);
      }
      resolve({
        status: res.statusCode,
        json: async () => JSON.parse(bodyText),
      });
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });
  });
}

async function withTestServer(fn) {
  const dataset = createMockProperties();
  const originalFind = Property.find;

  Property.find = (query = {}) => {
    const filtered = dataset.filter((doc) => matchesQuery(doc, query));
    return {
      populate() {
        return this;
      },
      sort() {
        return Promise.resolve(filtered);
      },
    };
  };

  const app = express();
  app.use('/api/properties', propertySearchRoutes);
  const request = (path) => invokeApp(app, `/api/properties${path}`);

  try {
    await fn(request);
  } finally {
    Property.find = originalFind;
  }
}

test('GET /api/user/properties/search is public and searches by relatable price', async () => {
  await withTestServer(async (request) => {
    const res = await request('/search?price=500000');
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.success, true);
    assert.equal(body.total, 3);
    assert.deepEqual(
      body.data.map((p) => p.title),
      ['Sea View Apartment', 'Delhi Garden Flat', 'Cozy Studio Bandra']
    );
  });
});

test('GET /api/user/properties/search searches by location', async () => {
  await withTestServer(async (request) => {
    const res = await request('/search?location=bandra');
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.success, true);
    assert.equal(body.total, 2);
    assert.ok(body.data.every((p) => p.location.toLowerCase().includes('bandra')));
  });
});

test('GET /api/user/properties/search searches by latitude and longitude', async () => {
  await withTestServer(async (request) => {
    const res = await request('/search?latitude=19.06&longitude=72.83&radius=5');
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.success, true);
    assert.equal(body.total, 3);
    assert.equal(body.data[0].title, 'Sea View Apartment');
    assert.equal(body.data[0].distanceKm, 0);
    assert.equal(body.data[1].title, 'Cozy Studio Bandra');
    assert.equal(body.data[2].title, 'Luxury Villa Juhu');
  });
});

test('GET /api/user/properties/search combines price, location, and coordinates', async () => {
  await withTestServer(async (request) => {
    const res = await request(
      '/search?price=500000&location=Juhu&lat=19.06&lng=72.83&radius=3'
    );
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.success, true);
    // Luxury Villa Juhu is 2,000,000 (outside relatable price), Delhi is outside location & geo.
    // Sea View Apartment (500k) and Cozy Studio Bandra (550k) match relatable price AND geo radius.
    assert.equal(body.total, 2);
    assert.equal(body.data[0].title, 'Sea View Apartment');
    assert.equal(body.data[1].title, 'Cozy Studio Bandra');
  });
});

test('GET /api/user/properties/search validates partial or invalid coordinates and price', async () => {
  await withTestServer(async (request) => {
    const missingLng = await request('/search?lat=19.06');
    assert.equal(missingLng.status, 400);

    const invalidLat = await request('/search?lat=120&lng=72.83');
    assert.equal(invalidLat.status, 400);

    const invalidPrice = await request('/search?price=abc');
    assert.equal(invalidPrice.status, 400);
  });
});
