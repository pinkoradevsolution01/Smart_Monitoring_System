const express = require('express');
const { randomUUID } = require('crypto');
const { query, getConnection } = require('../db');
const {
  requireActiveBusiness,
  requireManagementRole,
  requireFinancialReporting,
} = require('../security/business_access');

const router = express.Router();

const RESERVED_QUERY_KEYS = new Set([
  'businessId',
  'business_id',
  'limit',
  'offset',
  'orderBy',
  'order_by',
  'orderDirection',
  'order_direction',
  'search',
  'from',
  'to',
]);

const RESOURCE_CONFIG = {
  customers: {
    table: 'customers',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'updated_at DESC',
    columns: [
      'id',
      'business_id',
      'customer_code',
      'full_name',
      'phone_number',
      'email',
      'address',
      'points_balance',
      'lifetime_points',
      'barcode_value',
      'created_at',
      'updated_at',
      'is_active',
    ],
    requiredOnCreate: ['full_name'],
    datetimeColumns: ['created_at', 'updated_at'],
    booleanColumns: ['is_active'],
    defaults: {
      points_balance: 0,
      lifetime_points: 0,
      is_active: 1,
    },
    generated(row) {
      if (!row.customer_code) {
        row.customer_code = randomUUID();
      }
      if (!row.barcode_value) {
        const token = row.customer_code.replace(/-/g, '').substring(0, 12).toUpperCase();
        row.barcode_value = `SMS-CUST-${token}`;
      }
    },
  },
  'loyalty-ledger': {
    table: 'loyalty_ledger',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'created_at DESC',
    columns: [
      'id',
      'business_id',
      'customer_id',
      'sale_id',
      'entry_type',
      'points',
      'balance_after',
      'notes',
      'created_at',
    ],
    requiredOnCreate: ['customer_id', 'entry_type', 'points', 'balance_after'],
    datetimeColumns: ['created_at'],
    defaults: {
      notes: null,
    },
  },
  cameras: {
    table: 'cameras',
    pk: 'id',
    businessScoped: true,
    defaultOrder: 'position ASC',
    columns: [
      'id',
      'business_id',
      'name',
      'location',
      'stream_url',
      'type',
      'position',
      'is_active',
      'username',
      'password',
      'created_at',
    ],
    requiredOnCreate: ['name', 'stream_url'],
    datetimeColumns: ['created_at'],
    booleanColumns: ['is_active'],
    defaults: {
      type: 'http',
      position: 0,
      is_active: 1,
    },
  },
  'cctv-timestamps': {
    table: 'cctv_timestamps',
    pk: 'id',
    businessScoped: true,
    defaultOrder: 'timestamp DESC',
    columns: [
      'id',
      'business_id',
      'camera_id',
      'label',
      'description',
      'timestamp',
      'notes',
      'video_path',
      'created_by',
      'created_at',
    ],
    requiredOnCreate: ['camera_id', 'label', 'timestamp'],
    datetimeColumns: ['timestamp', 'created_at'],
  },
  'attendance-entries': {
    table: 'attendance_entries',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'time DESC',
    columns: ['id', 'business_id', 'user_id', 'time', 'type', 'created_at'],
    requiredOnCreate: ['user_id', 'time', 'type'],
    datetimeColumns: ['time', 'created_at'],
  },
  'attendance-leaves': {
    table: 'attendance_leaves',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'date_key DESC',
    columns: ['id', 'business_id', 'user_id', 'date_key', 'payload', 'created_at', 'updated_at'],
    requiredOnCreate: ['user_id', 'date_key', 'payload'],
    datetimeColumns: ['created_at', 'updated_at'],
    jsonColumns: ['payload'],
  },
  'attendance-archive': {
    table: 'attendance_archive',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'date_key DESC',
    columns: ['id', 'business_id', 'user_id', 'date_key', 'entries', 'created_at', 'updated_at'],
    requiredOnCreate: ['user_id', 'date_key', 'entries'],
    datetimeColumns: ['created_at', 'updated_at'],
  },
  'attendance-schedule': {
    table: 'attendance_schedule',
    pk: 'key',
    businessScoped: true,
    defaultOrder: '`key` ASC',
    columns: ['business_id', 'key', 'value', 'updated_at'],
    requiredOnCreate: ['value'],
    datetimeColumns: ['updated_at'],
    defaults: {
      key: 'global',
    },
    jsonColumns: ['value'],
  },
  'restock-records': {
    table: 'restock_records',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'restock_date DESC',
    columns: [
      'id',
      'business_id',
      'product_id',
      'product_name',
      'quantity',
      'supplier_id',
      'supplier_name',
      'delivery_receipt_no',
      'damage_quantity',
      'damage_reason',
      'notes',
      'referenced_by',
      'restock_date',
      'created_at',
    ],
    requiredOnCreate: ['product_id', 'product_name', 'quantity', 'referenced_by'],
    datetimeColumns: ['restock_date', 'created_at'],
    defaults: {
      damage_quantity: 0,
      delivery_receipt_no: '',
      damage_reason: '',
      notes: '',
      supplier_name: null,
      supplier_id: null,
    },
  },
  'purchase-order-items': {
    table: 'purchase_order_items',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'id DESC',
    columns: [
      'id',
      'business_id',
      'order_id',
      'product_id',
      'product_name',
      'quantity',
      'unit_price',
      'total_price',
      'created_at',
    ],
    requiredOnCreate: ['order_id', 'product_id', 'product_name', 'quantity', 'unit_price', 'total_price'],
    datetimeColumns: ['created_at'],
  },
  'activity-logs': {
    table: 'activity_logs',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'created_at DESC',
    columns: ['id', 'business_id', 'type', 'message', 'meta', 'created_at', 'sent'],
    requiredOnCreate: ['type', 'message'],
    datetimeColumns: ['created_at'],
    booleanColumns: ['sent'],
    defaults: {
      sent: 0,
    },
    jsonColumns: ['meta'],
  },
  products: {
    table: 'products',
    pk: 'id',
    businessScoped: true,
    defaultOrder: 'updated_at DESC',
    columns: [
      'id',
      'business_id',
      'barcode',
      'name',
      'category',
      'selling_price',
      'quantity',
      'image_path',
      'low_stock_threshold',
      'shoe_sizes',
      'size_type',
      'created_at',
      'updated_at',
    ],
    requiredOnCreate: ['name'],
    datetimeColumns: ['created_at', 'updated_at'],
    defaults: {
      quantity: 0,
      low_stock_threshold: 5,
    },
    jsonColumns: ['shoe_sizes'],
  },
  suppliers: {
    table: 'suppliers',
    pk: 'id',
    businessScoped: true,
    defaultOrder: 'created_at DESC',
    columns: [
      'id',
      'business_id',
      'name',
      'contact_person',
      'email',
      'phone',
      'address',
      'notes',
      'is_active',
      'created_at',
    ],
    requiredOnCreate: ['name'],
    datetimeColumns: ['created_at'],
    booleanColumns: ['is_active'],
    defaults: {
      is_active: 1,
      notes: '',
    },
  },
  sales: {
    table: 'sales',
    pk: 'id',
    businessScoped: true,
    defaultOrder: 'datetime DESC',
    columns: [
      'id',
      'business_id',
      'cashier_id',
      'cashier_name',
      'customer_name',
      'customer_id',
      'payment_method',
      'status',
      'subtotal',
      'discount',
      'total_amount',
      'amount_paid',
      'change_amount',
      'item_count',
      'datetime',
      'notes',
      'created_at',
    ],
    requiredOnCreate: ['cashier_id', 'cashier_name', 'payment_method', 'datetime'],
    datetimeColumns: ['datetime', 'created_at'],
    defaults: {
      status: 'completed',
      subtotal: 0,
      discount: 0,
      total_amount: 0,
      amount_paid: 0,
      change_amount: 0,
      item_count: 0,
      notes: '',
    },
  },
  'sale-items': {
    table: 'sale_items',
    pk: 'id',
    autoIncrement: true,
    businessScoped: true,
    defaultOrder: 'created_at DESC',
    columns: [
      'id',
      'sale_id',
      'business_id',
      'product_id',
      'product_name',
      'quantity',
      'unit_price',
      'discount',
      'subtotal',
      'created_at',
    ],
    requiredOnCreate: ['sale_id', 'product_id', 'product_name', 'quantity', 'unit_price', 'subtotal'],
    datetimeColumns: ['created_at'],
    defaults: {
      discount: 0,
    },
  },
  'purchase-orders': {
    table: 'purchase_orders',
    pk: 'id',
    businessScoped: true,
    defaultOrder: 'order_date DESC',
    columns: [
      'id',
      'business_id',
      'supplier_id',
      'order_number',
      'order_date',
      'expected_delivery',
      'status',
      'total_amount',
      'notes',
      'created_by',
      'created_at',
    ],
    requiredOnCreate: ['supplier_id', 'order_date'],
    datetimeColumns: ['order_date', 'expected_delivery', 'created_at'],
    defaults: {
      status: 'pending',
      total_amount: 0,
      notes: '',
    },
  },
  'inventory-movements': {
    table: 'inventory_movements',
    pk: 'id',
    businessScoped: true,
    defaultOrder: '`timestamp` DESC',
    columns: [
      'id',
      'business_id',
      'product_id',
      'product_name',
      'movement_type',
      'quantity',
      'reference',
      'notes',
      'performed_by',
      'timestamp',
      'created_at',
    ],
    requiredOnCreate: ['product_id', 'quantity', 'timestamp'],
    datetimeColumns: ['timestamp', 'created_at'],
    defaults: {
      notes: '',
      reference: '',
    },
  },
  'damage-reports': {
    table: 'damage_reports',
    pk: 'id',
    businessScoped: true,
    defaultOrder: 'reported_at DESC',
    columns: [
      'id',
      'business_id',
      'product_id',
      'product_name',
      'quantity',
      'damage_type',
      'description',
      'reported_by',
      'reported_at',
      'status',
      'resolution_notes',
      'created_at',
    ],
    requiredOnCreate: ['product_id', 'product_name', 'quantity', 'reported_by', 'reported_at'],
    datetimeColumns: ['reported_at', 'created_at'],
    defaults: {
      status: 'pending',
      description: '',
      resolution_notes: '',
    },
  },
  expenses: {
    table: 'expenses',
    pk: 'id',
    businessScoped: true,
    dateRangeColumn: 'expense_date',
    defaultOrder: 'expense_date DESC, created_at DESC',
    columns: [
      'id',
      'business_id',
      'category',
      'description',
      'amount',
      'tax_amount',
      'expense_date',
      'vendor',
      'reference_no',
      'created_by',
      'created_at',
      'updated_at',
    ],
    requiredOnCreate: ['category', 'description', 'amount', 'expense_date'],
    datetimeColumns: ['created_at', 'updated_at'],
    defaults: {
      tax_amount: 0,
      vendor: null,
      reference_no: null,
    },
    generated(row, _payload, req) {
      if (!row.id) row.id = randomUUID();
      if (!row.created_by) row.created_by = req.businessContext?.userId || null;
    },
    validate(row) {
      if (row.amount !== undefined && (!Number.isFinite(Number(row.amount)) || Number(row.amount) <= 0)) {
        throw Object.assign(new Error('amount must be greater than zero.'), { statusCode: 400 });
      }
      if (row.tax_amount !== undefined && (!Number.isFinite(Number(row.tax_amount)) || Number(row.tax_amount) < 0)) {
        throw Object.assign(new Error('tax_amount must be zero or greater.'), { statusCode: 400 });
      }
      if (row.expense_date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(row.expense_date))) {
        throw Object.assign(new Error('expense_date must be an ISO date (YYYY-MM-DD).'), { statusCode: 400 });
      }
    },
  },
};

function toSnakeCase(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

function normalizeObjectKeys(input = {}) {
  const output = {};
  for (const [key, value] of Object.entries(input)) {
    output[toSnakeCase(key)] = value;
  }
  return output;
}

function toMySqlDatetime(value) {
  if (value === null || value === undefined || value === '') {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 19).replace('T', ' ');
    }
    return value;
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 19).replace('T', ' ');
  }

  return value;
}

function extractBusinessId(req, payload = {}) {
  // Tenant scope must come from server-verified session membership. Ignore
  // body, query, and header values so one business cannot select another.
  return req.businessContext?.businessId || null;
}

function applyValueTransforms(config, row) {
  for (const column of config.datetimeColumns || []) {
    if (row[column] !== undefined) {
      row[column] = toMySqlDatetime(row[column]);
    }
  }

  for (const column of config.booleanColumns || []) {
    if (row[column] !== undefined) {
      row[column] = row[column] === true || row[column] === 1 || row[column] === '1' || row[column] === 'true'
        ? 1
        : 0;
    }
  }

  for (const column of config.jsonColumns || []) {
    if (row[column] !== undefined && typeof row[column] === 'object') {
      row[column] = JSON.stringify(row[column]);
    }
  }
}

function buildInsertRow(config, req, payload) {
  const row = {};
  const normalized = normalizeObjectKeys(payload);
  const now = toMySqlDatetime(new Date());

  if (config.businessScoped) {
    const businessId = extractBusinessId(req, normalized);
    if (!businessId) {
      throw Object.assign(new Error('businessId is required.'), { statusCode: 400 });
    }
    row.business_id = businessId;
  }

  if (config.pk) {
    const pkValue = normalized[config.pk];
    if (config.autoIncrement) {
      if (pkValue !== undefined && pkValue !== null && pkValue !== '') {
        row[config.pk] = pkValue;
      }
    } else {
      row[config.pk] = pkValue ?? (config.pk === 'key' ? 'global' : randomUUID());
    }
  }

  for (const column of config.columns) {
    if (column === config.pk || column === 'business_id') {
      continue;
    }

    if (normalized[column] !== undefined) {
      row[column] = normalized[column];
    }
  }

  for (const [column, defaultValue] of Object.entries(config.defaults || {})) {
    if (row[column] === undefined) {
      row[column] = typeof defaultValue === 'function' ? defaultValue(row) : defaultValue;
    }
  }

  if (config.generated) {
    config.generated(row, normalized, req);
  }

  for (const column of config.datetimeColumns || []) {
    if (row[column] === undefined && (column === 'created_at' || column === 'updated_at' || column === 'timestamp')) {
      row[column] = now;
    }
  }

  if (config.requiredOnCreate) {
    for (const column of config.requiredOnCreate) {
      if (row[column] === undefined || row[column] === null || row[column] === '') {
        throw Object.assign(new Error(`${column} is required.`), { statusCode: 400 });
      }
    }
  }

  if (config.validate) config.validate(row);

  applyValueTransforms(config, row);
  return row;
}

function buildUpdateRow(config, payload) {
  const normalized = normalizeObjectKeys(payload);
  const row = {};

  for (const column of config.columns) {
    if (column === config.pk || column === 'business_id' || column === 'created_at') {
      continue;
    }
    if (normalized[column] !== undefined) {
      row[column] = normalized[column];
    }
  }

  if (config.datetimeColumns?.includes('updated_at') && row.updated_at === undefined) {
    row.updated_at = toMySqlDatetime(new Date());
  }

  if (config.validate) config.validate(row);

  applyValueTransforms(config, row);
  return row;
}

function buildWhereClause(config, req, payload = {}, { includePrimaryKey = false } = {}) {
  const normalized = normalizeObjectKeys({
    ...req.query,
    ...payload,
  });
  const clauses = [];
  const params = [];
  const primaryKeyColumn = config.pk === 'key' ? '`key`' : config.pk;

  if (config.businessScoped) {
    const businessId = extractBusinessId(req, normalized);
    if (!businessId) {
      throw Object.assign(new Error('businessId is required.'), { statusCode: 400 });
    }
    clauses.push('business_id = ?');
    params.push(businessId);
  }

  if (config.table === 'products') clauses.push('is_deleted = 0');

  if (includePrimaryKey && config.pk && normalized[config.pk] !== undefined) {
    clauses.push(`${primaryKeyColumn} = ?`);
    params.push(normalized[config.pk]);
  }

  if (config.dateRangeColumn) {
    const from = normalized.from;
    const to = normalized.to;
    if (from && !/^\d{4}-\d{2}-\d{2}$/.test(String(from))) {
      throw Object.assign(new Error('from must be an ISO date (YYYY-MM-DD).'), { statusCode: 400 });
    }
    if (to && !/^\d{4}-\d{2}-\d{2}$/.test(String(to))) {
      throw Object.assign(new Error('to must be an ISO date (YYYY-MM-DD).'), { statusCode: 400 });
    }
    if (from) {
      clauses.push(`${config.dateRangeColumn} >= ?`);
      params.push(from);
    }
    if (to) {
      clauses.push(`${config.dateRangeColumn} <= ?`);
      params.push(to);
    }
  }

  for (const [key, value] of Object.entries(normalized)) {
    if (RESERVED_QUERY_KEYS.has(key) || value === undefined || value === null || value === '') {
      continue;
    }
    if (!config.columns.includes(key)) {
      continue;
    }
    if (key === config.pk || key === 'business_id') {
      continue;
    }
    clauses.push(`${key === 'key' ? '`key`' : key} = ?`);
    params.push(value);
  }

  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
    normalized,
  };
}

function pickOrderBy(config, normalizedQuery) {
  const requested = normalizedQuery.order_by || normalizedQuery.orderby || normalizedQuery.orderBy;
  const direction = String(normalizedQuery.order_direction || normalizedQuery.orderDirection || 'DESC').toUpperCase() === 'ASC'
    ? 'ASC'
    : 'DESC';

  if (requested && config.columns.includes(toSnakeCase(requested))) {
    const column = toSnakeCase(requested);
    return `${column === 'key' ? '`key`' : column} ${direction}`;
  }

  return config.defaultOrder;
}

async function fetchById(config, req, id) {
  const whereParts = [];
  const params = [];
  const primaryKeyColumn = config.pk === 'key' ? '`key`' : config.pk;

  if (config.businessScoped) {
    const businessId = extractBusinessId(req);
    if (!businessId) {
      throw Object.assign(new Error('businessId is required.'), { statusCode: 400 });
    }
    whereParts.push('business_id = ?');
    params.push(businessId);
  }

  whereParts.push(`${primaryKeyColumn} = ?`);
  params.push(id);
  if (config.table === 'products') whereParts.push('is_deleted = 0');

  const rows = await query(
    `SELECT * FROM ${config.table} WHERE ${whereParts.join(' AND ')} LIMIT 1`,
    params,
  );
  return rows[0] || null;
}

function registerCrudRoutes(resourceName, config) {
  router.get(`/${resourceName}`, async (req, res) => {
    try {
      const { where, params, normalized } = buildWhereClause(config, req);
      const orderBy = pickOrderBy(config, normalized);
      const limit = Math.min(Math.max(parseInt(normalized.limit, 10) || 200, 1), 1000);
      const offset = Math.max(parseInt(normalized.offset, 10) || 0, 0);

      const rows = await query(
        // MySQL/MariaDB prepared statements can reject LIMIT/OFFSET bound
        // parameters (ER_WRONG_ARGUMENTS). The values are already validated
        // as integers above, so embed them in the statement safely.
        `SELECT * FROM ${config.table} ${where} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`,
        params,
      );

      return res.json({ success: true, data: rows });
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({
        success: false,
        message: error.message || `Failed to list ${resourceName}.`,
      });
    }
  });

  router.get(`/${resourceName}/:id`, async (req, res) => {
    try {
      const row = await fetchById(config, req, req.params.id);
      if (!row) {
        return res.status(404).json({ success: false, message: `${resourceName} record not found.` });
      }

      return res.json({ success: true, data: row });
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({
        success: false,
        message: error.message || `Failed to load ${resourceName} record.`,
      });
    }
  });

  router.post(`/${resourceName}`, async (req, res) => {
    const connection = await getConnection();
    try {
      const row = buildInsertRow(config, req, req.body || {});
      const columns = Object.keys(row);
      const placeholders = columns.map(() => '?').join(', ');
      const values = columns.map((column) => row[column]);

      const [result] = await connection.execute(
        `INSERT INTO ${config.table} (${columns.map((column) => (column === 'key' ? '`key`' : column)).join(', ')})
         VALUES (${placeholders})`,
        values,
      );

      let insertedId = row[config.pk];
      if (config.autoIncrement) {
        insertedId = result.insertId;
      }

      const created = await fetchById(config, req, insertedId);
      return res.status(201).json({
        success: true,
        data: created || { ...row, [config.pk]: insertedId },
      });
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({
        success: false,
        message: error.message || `Failed to create ${resourceName} record.`,
      });
    } finally {
      connection.release();
    }
  });

  router.patch(`/${resourceName}/:id`, async (req, res) => {
    const connection = await getConnection();
    try {
      const existing = await fetchById(config, req, req.params.id);
      if (!existing) {
        return res.status(404).json({ success: false, message: `${resourceName} record not found.` });
      }

      const row = buildUpdateRow(config, req.body || {});
      const columns = Object.keys(row);
      if (!columns.length) {
        return res.status(400).json({ success: false, message: 'No fields provided for update.' });
      }

      const primaryKeyColumn = config.pk === 'key' ? '`key`' : config.pk;
      const setClause = columns.map((column) => `${column === 'key' ? '`key`' : column} = ?`).join(', ');
      const values = columns.map((column) => row[column]);
      const businessId = config.businessScoped ? extractBusinessId(req) : null;
      if (config.businessScoped && !businessId) {
        throw Object.assign(new Error('businessId is required.'), { statusCode: 400 });
      }
      const where = `${config.businessScoped ? 'business_id = ? AND ' : ''}${primaryKeyColumn} = ?`;
      const executeParams = config.businessScoped
        ? [...values, businessId, req.params.id]
        : [...values, req.params.id];

      await connection.execute(
        `UPDATE ${config.table} SET ${setClause} WHERE ${where}`,
        executeParams,
      );

      const updated = await fetchById(config, req, req.params.id);
      return res.json({ success: true, data: updated });
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({
        success: false,
        message: error.message || `Failed to update ${resourceName} record.`,
      });
    } finally {
      connection.release();
    }
  });

  router.delete(`/${resourceName}/:id`, async (req, res) => {
    const connection = await getConnection();
    try {
      const existing = await fetchById(config, req, req.params.id);
      if (!existing) {
        return res.status(404).json({ success: false, message: `${resourceName} record not found.` });
      }

      if (config.businessScoped) {
        const businessId = extractBusinessId(req);
        if (!businessId) {
          throw Object.assign(new Error('businessId is required.'), { statusCode: 400 });
        }
        await connection.execute(
          `DELETE FROM ${config.table} WHERE business_id = ? AND ${config.pk === 'key' ? '`key`' : config.pk} = ?`,
          [businessId, req.params.id],
        );
      } else {
        await connection.execute(
          `DELETE FROM ${config.table} WHERE ${config.pk === 'key' ? '`key`' : config.pk} = ?`,
          [req.params.id],
        );
      }

      return res.json({ success: true });
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({
        success: false,
        message: error.message || `Failed to delete ${resourceName} record.`,
      });
    } finally {
      connection.release();
    }
  });
}

// The generic resource API manages business-owned operational records. It is
// intentionally management-only; POS staff use the dedicated workflows/sync
// routes rather than a broad CRUD surface.
router.use(requireActiveBusiness, requireManagementRole);

// The generic CRUD surface is management-only. Financial records have the
// additional server-side package entitlement check before any SQL is run.
router.use('/expenses', requireFinancialReporting);

// Serialise barcode allocation per verified business, including existing and
// archived product codes. Gaps are intentional if a form is cancelled.
router.post('/products/generate-barcode', async (req, res) => {
  const businessId = extractBusinessId(req);
  const prefix = String(req.body?.prefix || '').trim();
  if (!businessId || !/^[A-Za-z0-9]{1,24}$/.test(prefix)) {
    return res.status(400).json({ success: false, message: 'Use an alphanumeric prefix of 1 to 24 characters.' });
  }
  const connection = await getConnection();
  const sequencePrefix = prefix.toLowerCase();
  try {
    await connection.beginTransaction();
    await connection.execute('SELECT id FROM businesses WHERE id = ? FOR UPDATE', [businessId]);
    const [sequences] = await connection.execute('SELECT last_number FROM product_barcode_sequences WHERE business_id = ? AND prefix = ? FOR UPDATE', [businessId, sequencePrefix]);
    const [products] = await connection.execute('SELECT barcode FROM products WHERE business_id = ? AND LOWER(barcode) LIKE ?', [businessId, `${sequencePrefix}-%`]);
    let max = sequences.length ? Number(sequences[0].last_number) : 0;
    for (const product of products) {
      const value = String(product.barcode || '');
      const match = /^([A-Za-z0-9]{1,24})-([0-9]+)$/.exec(value);
      if (match && match[1].toLowerCase() === prefix.toLowerCase()) {
        const n = Number(match[2]);
        if (Number.isSafeInteger(n)) max = Math.max(max, n);
      }
    }
    if (!Number.isSafeInteger(max + 1)) throw new Error('Barcode sequence limit reached.');
    const number = max + 1;
    await connection.execute('INSERT INTO product_barcode_sequences (business_id, prefix, last_number) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE last_number = VALUES(last_number)', [businessId, sequencePrefix, number]);
    await connection.commit();
    return res.json({success: true, barcode: `${prefix}-${String(number).padStart(6, '0')}`});
  } catch (error) {
    await connection.rollback();
    console.error('Product barcode generation failed:', error);
    return res.status(500).json({success: false, message: 'Could not generate a product barcode.'});
  } finally { connection.release(); }
});

// Preserve historical references and make deletion durable across devices.
router.post('/products/:id/archive', async (req, res) => {
  const businessId = extractBusinessId(req);
  if (!businessId) return res.status(403).json({ success: false, message: 'Business session required.' });
  try {
    const rows = await query('SELECT id FROM products WHERE business_id = ? AND id = ? LIMIT 1', [businessId, req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Product was not found in this business.' });
    await query('UPDATE products SET is_deleted = 1 WHERE business_id = ? AND id = ?', [businessId, req.params.id]);
    return res.json({ success: true, archived: true });
  } catch (error) {
    console.error('Product archive failed:', error);
    return res.status(500).json({ success: false, message: 'Could not archive product.' });
  }
});

// Customer IDs are auto-incrementing independently on every offline device
// and in MySQL. Delete by the stable customer code instead of trusting a
// client device's SQLite ID. The business scope comes only from the verified
// session through extractBusinessId.
router.delete('/customers/by-code/:customerCode', async (req, res) => {
  const connection = await getConnection();
  try {
    const businessId = extractBusinessId(req);
    if (!businessId) {
      throw Object.assign(new Error('businessId is required.'), { statusCode: 400 });
    }
    const customerCode = String(req.params.customerCode || '').trim();
    if (!customerCode) {
      throw Object.assign(new Error('customerCode is required.'), { statusCode: 400 });
    }
    const rows = await query(
      'SELECT id FROM customers WHERE business_id = ? AND customer_code = ? LIMIT 1',
      [businessId, customerCode],
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'customers record not found.' });
    }
    await connection.execute(
      'DELETE FROM customers WHERE business_id = ? AND customer_code = ?',
      [businessId, customerCode],
    );
    return res.json({ success: true });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Failed to delete customers record.',
    });
  } finally {
    connection.release();
  }
});

for (const [resourceName, config] of Object.entries(RESOURCE_CONFIG)) {
  registerCrudRoutes(resourceName, config);
}

module.exports = router;
