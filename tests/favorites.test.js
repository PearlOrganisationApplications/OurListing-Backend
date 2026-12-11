import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { EventEmitter } from 'node:events';

import Favorite from '../src/models/Favorite.js';
import Property from '../src/models/Property.js';
import buyerRoutes from '../src/routes/buyer.routes.js';

function invokeApp(app, { method = 'GET', path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = path;
    req.originalUrl = path;
    req.headers = headers;
    req.body = body;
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
    res.writeHead = (code, h = {}) => {
      res.statusCode = code;
      for (const [k, v] of Object.entries(h)) res.setHeader(k, v);
      return res;
    };
    res.write = (chunk) => {
      bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      return true;
    };
    res.end = (chunk) => {
      if (chunk !== undefined && chunk !== null) res.write(chunk);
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

async function withFavoritesServer(fn) {
  const prop1Id = '65f000000000000000000001';
  const prop2Id = '65f000000000000000000002';
  const propsById = new Map([
    [
      prop1Id,
      {
        _id: prop1Id,
        title: 'Ocean Loft',
        price: 450000,
        location: 'Mumbai',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ],
    [
      prop2Id,
      {
        _id: prop2Id,
        title: 'City Studio',
        price: 250000,
        location: 'Delhi',
        createdAt: new Date('2026-01-02T00:00:00Z'),
      },
    ],
  ]);

  const favStore = [];
  const origExists = Property.exists;
  const origFavFind = Favorite.find;
  const origFavFindOne = Favorite.findOne;
  const origFavCreate = Favorite.create;

  Property.exists = async ({ _id }) => (propsById.has(String(_id)) ? { _id } : null);

  Favorite.find = (filter = {}) => {
    const matches = favStore.filter((item) =>
      Object.entries(filter).every(([k, v]) => String(item[k]) === String(v))
    );
    return {
      populate: async () =>
        matches.map((item) => {
          const prop = propsById.get(String(item.property));
          return {
            ...item,
            property: prop ? { _doc: prop, createdAt: prop.createdAt } : null,
          };
        }),
      select: async () => matches.map((item) => ({ property: item.property })),
    };
  };

  Favorite.findOne = async (filter = {}) => {
    const found = favStore.find((item) =>
      Object.entries(filter).every(([k, v]) => String(item[k]) === String(v))
    );
    if (!found) return null;
    return {
      ...found,
      deleteOne: async () => {
        const idx = favStore.indexOf(found);
        if (idx >= 0) favStore.splice(idx, 1);
      },
    };
  };

  Favorite.create = async (doc) => {
    const created = { _id: String(favStore.length + 1), ...doc };
    favStore.push(created);
    return created;
  };

  const app = express();
  app.use('/api/user', buyerRoutes);

  try {
    await fn((opts) => invokeApp(app, { ...opts, path: `/api/user${opts.path}` }), {
      prop1Id,
      prop2Id,
    });
  } finally {
    Property.exists = origExists;
    Favorite.find = origFavFind;
    Favorite.findOne = origFavFindOne;
    Favorite.create = origFavCreate;
  }
}

test('Public guest can toggle and get favorites without logging in', async () => {
  await withFavoritesServer(async (request, { prop1Id }) => {
    const addRes = await request({ method: 'POST', path: `/favorites/${prop1Id}` });
    assert.equal(addRes.status, 200);
    const addBody = await addRes.json();
    assert.equal(addBody.isFavorite, true);

    const listRes = await request({ method: 'GET', path: '/favorites' });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.data.length, 1);
    assert.equal(listBody.data[0].title, 'Ocean Loft');

    const removeRes = await request({ method: 'POST', path: `/favorites/${prop1Id}` });
    assert.equal(removeRes.status, 200);
    const removeBody = await removeRes.json();
    assert.equal(removeBody.isFavorite, false);

    const emptyRes = await request({ method: 'GET', path: '/favorites' });
    assert.equal((await emptyRes.json()).data.length, 0);
  });
});

test('Guest favorites are isolated per guestId when x-guest-id or guestId is provided', async () => {
  await withFavoritesServer(async (request, { prop1Id, prop2Id }) => {
    await request({
      method: 'POST',
      path: `/favorites/${prop1Id}`,
      headers: { 'x-guest-id': 'guest-A' },
    });
    await request({
      method: 'POST',
      path: `/favorites/${prop2Id}`,
      headers: { 'x-guest-id': 'guest-B' },
    });

    const resA = await request({
      method: 'GET',
      path: '/favorites',
      headers: { 'x-guest-id': 'guest-A' },
    });
    const bodyA = await resA.json();
    assert.equal(bodyA.data.length, 1);
    assert.equal(bodyA.data[0].title, 'Ocean Loft');

    const resB = await request({
      method: 'GET',
      path: '/favorites?guestId=guest-B',
    });
    const bodyB = await resB.json();
    assert.equal(bodyB.data.length, 1);
    assert.equal(bodyB.data[0].title, 'City Studio');
  });
});
