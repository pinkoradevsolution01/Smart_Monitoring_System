const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'crud-authorization-test-secret';
process.env.JWT_ISSUER = 'smart-monitoring-api';
process.env.JWT_AUDIENCE = 'smart-monitoring-clients';

function token(claims) {
  return jwt.sign(claims, process.env.JWT_SECRET, {
    algorithm: 'HS256', audience: process.env.JWT_AUDIENCE, expiresIn: '12h', issuer: process.env.JWT_ISSUER,
  });
}

function loadCrudRouter(db) {
  const dbPath = require.resolve('../db');
  const accessPath = require.resolve('../security/business_access');
  const routePath = require.resolve('../routes/crud');
  const originals = new Map([[dbPath, require.cache[dbPath]], [accessPath, require.cache[accessPath]], [routePath, require.cache[routePath]]]);
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
  delete require.cache[accessPath];
  delete require.cache[routePath];
  const router = require('../routes/crud');
  return {
    router,
    restore() {
      for (const [path, cached] of originals) {
        if (cached) require.cache[path] = cached;
        else delete require.cache[path];
      }
    },
  };
}

async function withServer(router, run) {
  const { attachOptionalSession } = require('../security/session_tokens');
  const app = express();
  app.use(express.json());
  app.use(attachOptionalSession);
  app.use('/api', router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('generated barcodes advance within the verified business', async () => {
  const counters = new Map();
  const connection = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async execute(sql, params) {
      if (sql.includes('SELECT id FROM businesses')) return [[{id: 'business-a'}]];
      if (sql.includes('SELECT last_number')) return [counters.has(params[0] + params[1]) ? [{last_number: counters.get(params[0] + params[1])}] : []];
      if (sql.includes('SELECT barcode FROM products')) return [[{barcode: 'exm-000005'}]];
      if (sql.includes('INSERT INTO product_barcode_sequences')) { counters.set(params[0] + params[1], params[2]); return [{}]; }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const db = {
    async query(sql) {
      if (sql.includes('FROM users u INNER JOIN businesses b')) return [{id: 'owner-a', business_id: 'business-a', role: 'owner', user_active: 1, business_active: 1, owner_email: 'owner@example.com'}];
      if (sql.includes('FROM activation_code_requests r')) return [{activation_code: 'code-a', package_name: 'Standard', expires_at: null}];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    async getConnection() { return connection; },
  };
  const loaded = loadCrudRouter(db);
  try {
    await withServer(loaded.router, async base => {
      const owner = token({userId: 'owner-a', role: 'owner', businessId: 'business-a'});
      const generate = prefix => fetch(`${base}/api/products/generate-barcode?businessId=business-b`, {method: 'POST', headers: {Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json'}, body: JSON.stringify({prefix})});
      assert.equal((await (await generate('exm')).json()).barcode, 'exm-000006');
      assert.equal((await (await generate('EXM')).json()).barcode, 'EXM-000007');
      assert.equal((await generate('bad-prefix')).status, 400);
      assert.equal(counters.has('business-bexm'), false);
    });
  } finally { loaded.restore(); }
});

test('product archive is restricted to the verified business and management roles', async () => {
  const calls = [];
  const db = {
    async query(sql, params = []) {
      calls.push({sql, params});
      if (sql.includes('FROM users u INNER JOIN businesses b')) return [{id: 'owner-a', business_id: 'business-a', role: 'owner', user_active: 1, business_active: 1, owner_email: 'owner@example.com'}];
      if (sql.includes('FROM activation_code_requests r')) return [{activation_code: 'code-a', package_name: 'Standard', expires_at: null}];
      if (sql.includes('SELECT id FROM products')) return [{id: '7'}];
      if (sql.includes('UPDATE products SET is_deleted')) return {affectedRows: 1};
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const loaded = loadCrudRouter(db);
  try {
    await withServer(loaded.router, async base => {
      const cashier = token({userId: 'owner-a', role: 'cashier', businessId: 'business-a'});
      assert.equal((await fetch(`${base}/api/products/7/archive`, {method: 'POST', headers: {Authorization: `Bearer ${cashier}`}})).status, 403);
      const owner = token({userId: 'owner-a', role: 'owner', businessId: 'business-a'});
      const response = await fetch(`${base}/api/products/7/archive?businessId=business-b`, {method: 'POST', headers: {Authorization: `Bearer ${owner}`}});
      assert.equal(response.status, 200);
      assert.equal((await response.json()).archived, true);
      const update = calls.find(call => call.sql.includes('UPDATE products SET is_deleted'));
      assert.deepEqual(update.params, ['business-a', '7']);
    });
  } finally { loaded.restore(); }
});

test('generic business CRUD requires a management session and ignores a supplied businessId', async () => {
  const calls = [];
  const db = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM users u INNER JOIN businesses b')) {
        return [{ id: 'owner-a', business_id: 'business-a', role: 'owner', user_active: 1, business_active: 1, owner_email: 'owner@example.com' }];
      }
      if (sql.includes('FROM activation_code_requests r')) return [{ activation_code: 'code-a', package_name: 'Standard', expires_at: null }];
      if (sql.includes('SELECT * FROM products')) return [];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    getConnection: async () => { throw new Error('not expected for GET'); },
  };
  const loaded = loadCrudRouter(db);
  const ownerToken = token({ userId: 'owner-a', role: 'owner', businessId: 'business-a' });
  const cashierToken = token({ userId: 'owner-a', role: 'cashier', businessId: 'business-a' });

  try {
    await withServer(loaded.router, async (base) => {
      const missing = await fetch(`${base}/api/products`);
      assert.equal(missing.status, 401);

      const list = await fetch(`${base}/api/products?businessId=business-b`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(list.status, 200);
      assert.deepEqual((await list.json()).data, []);

      const cashier = await fetch(`${base}/api/products`, {
        headers: { Authorization: `Bearer ${cashierToken}` },
      });
      assert.equal(cashier.status, 403);
    });
    for (const call of calls) assert.equal(call.params.includes('business-b'), false);
  } finally {
    loaded.restore();
  }
});

test('a revoked or cancelled entitlement blocks protected business CRUD', async () => {
  const db = {
    async query(sql) {
      if (sql.includes('FROM users u INNER JOIN businesses b')) {
        return [{
          id: 'owner-a', business_id: 'business-a', role: 'owner',
          user_active: 1, business_active: 1, owner_email: 'owner@example.com',
        }];
      }
      if (sql.includes('FROM activation_code_requests r')) return [];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    getConnection: async () => {
      throw new Error('not expected when entitlement is inactive');
    },
  };
  const loaded = loadCrudRouter(db);
  const ownerToken = token({ userId: 'owner-a', role: 'owner', businessId: 'business-a' });
  try {
    await withServer(loaded.router, async (base) => {
      const response = await fetch(`${base}/api/products`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(response.status, 403);
      const body = await response.json();
      assert.equal(body.code, 'subscription_inactive');
    });
  } finally {
    loaded.restore();
  }
});

test('expense records are package-gated, tenant-scoped, and date-filtered on the server', async () => {
  const calls = [];
  const db = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM users u INNER JOIN businesses b')) {
        return [{
          id: 'owner-a', business_id: 'business-a', role: 'owner', user_active: 1,
          business_active: 1, owner_email: 'owner@example.com', subscription_package: 'Standard', subscription_expires_at: null,
        }];
      }
      if (sql.includes('FROM activation_code_requests r')) return [{ activation_code: 'code-a', package_name: 'Standard', expires_at: null }];
      if (sql.includes('SELECT * FROM expenses')) return [];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    getConnection: async () => { throw new Error('not expected for GET'); },
  };
  const loaded = loadCrudRouter(db);
  const ownerToken = token({ userId: 'owner-a', role: 'owner', businessId: 'business-a' });

  try {
    await withServer(loaded.router, async (base) => {
      const response = await fetch(`${base}/api/expenses?from=2026-09-01&to=2026-09-30&businessId=business-b`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data, []);
    });
    const expenseQuery = calls.find((call) => call.sql.includes('SELECT * FROM expenses'));
    assert.deepEqual(expenseQuery.params, ['business-a', '2026-09-01', '2026-09-30']);
    for (const call of calls) assert.equal(call.params.includes('business-b'), false);
  } finally {
    loaded.restore();
  }
});

test('customer deletion resolves the durable customer code inside the verified tenant', async () => {
  const calls = [];
  const executed = [];
  const db = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM users u INNER JOIN businesses b')) {
        return [{ id: 'owner-a', business_id: 'business-a', role: 'owner', user_active: 1, business_active: 1, owner_email: 'owner@example.com' }];
      }
      if (sql.includes('FROM activation_code_requests r')) return [{ activation_code: 'code-a', package_name: 'Standard', expires_at: null }];
      if (sql.includes('SELECT id FROM customers')) return [{ id: 42 }];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    async getConnection() {
      return {
        async execute(sql, params = []) {
          executed.push({ sql, params });
          return [[], []];
        },
        release() {},
      };
    },
  };
  const loaded = loadCrudRouter(db);
  const ownerToken = token({ userId: 'owner-a', role: 'owner', businessId: 'business-a' });

  try {
    await withServer(loaded.router, async (base) => {
      const response = await fetch(
        `${base}/api/customers/by-code/customer-code-a?businessId=business-b`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${ownerToken}` } },
      );
      assert.equal(response.status, 200);
    });
    const lookup = calls.find((call) => call.sql.includes('SELECT id FROM customers'));
    assert.deepEqual(lookup.params, ['business-a', 'customer-code-a']);
    assert.deepEqual(executed[0].params, ['business-a', 'customer-code-a']);
    for (const call of [...calls, ...executed]) assert.equal(call.params.includes('business-b'), false);
  } finally {
    loaded.restore();
  }
});
