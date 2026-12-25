const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const {
  MYSQL_HOST = 'localhost',
  MYSQL_PORT = '3306',
  MYSQL_USER = 'root',
  MYSQL_PASSWORD = '',
  MYSQL_DATABASE = 'smart_monitoring',
} = process.env;

let pool;

async function columnExists(tableName, columnName) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS count
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = ?
       AND column_name = ?`,
    [tableName, columnName],
  );
  return (rows[0]?.count || 0) > 0;
}

async function constraintExists(tableName, constraintName) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS count
     FROM information_schema.table_constraints
     WHERE table_schema = DATABASE()
       AND table_name = ?
       AND constraint_name = ?`,
    [tableName, constraintName],
  );
  return (rows[0]?.count || 0) > 0;
}

async function uniqueIndexExists(tableName, indexName) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS count
     FROM information_schema.statistics
     WHERE table_schema = DATABASE()
       AND table_name = ?
       AND index_name = ?
       AND non_unique = 0`,
    [tableName, indexName],
  );
  return (rows[0]?.count || 0) > 0;
}

async function indexExists(tableName, indexName) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS count
       FROM information_schema.statistics
      WHERE table_schema = DATABASE()
        AND table_name = ?
        AND index_name = ?`,
    [tableName, indexName],
  );
  return (rows[0]?.count || 0) > 0;
}

async function getUniqueIndexes(tableName) {
  const [rows] = await pool.execute(
    `SELECT index_name, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS columns_csv
     FROM information_schema.statistics
     WHERE table_schema = DATABASE()
       AND table_name = ?
       AND non_unique = 0
     GROUP BY index_name`,
    [tableName],
  );
  return rows;
}

async function ensureColumn(tableName, columnName, definition) {
  if (!(await columnExists(tableName, columnName))) {
    await pool.execute(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

async function primaryKeyColumns(tableName) {
  const [rows] = await pool.execute(
    `SELECT column_name
       FROM information_schema.key_column_usage
      WHERE table_schema = DATABASE()
        AND table_name = ?
        AND constraint_name = 'PRIMARY'
      ORDER BY ordinal_position`,
    [tableName],
  );
  return rows.map((row) => row.column_name);
}

async function productForeignKeyConstraints() {
  const [rows] = await pool.execute(
    `SELECT DISTINCT table_name AS tableName, constraint_name AS constraintName
       FROM information_schema.key_column_usage
      WHERE table_schema = DATABASE()
        AND referenced_table_name = 'products'
        AND referenced_table_schema = DATABASE()`,
  );
  return rows;
}

function quoteIdentifier(identifier) {
  if (!/^[A-Za-z0-9_]+$/.test(identifier)) {
    throw new Error(`Unsafe database identifier: ${identifier}`);
  }
  return `\`${identifier}\``;
}

async function ensureTenantProductForeignKey(tableName, constraintName) {
  if (await constraintExists(tableName, constraintName)) return;

  const [unmatched] = await pool.execute(
    `SELECT COUNT(*) AS count FROM ${quoteIdentifier(tableName)} child
       LEFT JOIN products p ON p.business_id = child.business_id AND p.id = child.product_id
      WHERE child.product_id IS NOT NULL AND p.id IS NULL`,
  );
  if (unmatched[0].count) {
    console.warn(
      `Skipped ${constraintName} because ${unmatched[0].count} legacy ${tableName} rows have no matching tenant product.`,
    );
    return;
  }

  await pool.execute(
    `ALTER TABLE ${quoteIdentifier(tableName)}
       ADD CONSTRAINT ${quoteIdentifier(constraintName)}
       FOREIGN KEY (business_id, product_id) REFERENCES products(business_id, id)
       ON DELETE RESTRICT ON UPDATE CASCADE`,
  );
}

async function ensureTenantScopedProductIdentity() {
  const columns = await primaryKeyColumns('products');
  const alreadyTenantScoped = columns.length === 2 && columns[0] === 'business_id' && columns[1] === 'id';

  // IDs are created in each local app database, so they are unique only per business.
  if (!alreadyTenantScoped) {
    // MySQL will not let the products primary key change until every dependent
    // foreign key is removed. Discover constraints instead of assuming a name:
    // older production databases may contain all three product references.
    const foreignKeys = await productForeignKeyConstraints();
    for (const foreignKey of foreignKeys) {
      await pool.execute(
        `ALTER TABLE ${quoteIdentifier(foreignKey.tableName)} DROP FOREIGN KEY ${quoteIdentifier(foreignKey.constraintName)}`,
      );
    }
    await pool.execute('ALTER TABLE products DROP PRIMARY KEY, ADD PRIMARY KEY (business_id, id)');
  }

  await ensureTenantProductForeignKey('damage_reports', 'fk_damage_reports_product');
  await ensureTenantProductForeignKey('restock_records', 'fk_restock_records_product');
  await ensureTenantProductForeignKey('purchase_order_items', 'fk_purchase_order_items_product');
}
async function ensureUsersTableColumns() {
  await ensureColumn('businesses', 'subscription_package', 'VARCHAR(64) NULL');
  await ensureColumn('businesses', 'subscription_expires_at', 'DATETIME NULL');
  await ensureColumn('users', 'pin_hash', 'VARCHAR(255) NULL');
  await ensureColumn('users', 'business_id', 'VARCHAR(64) NULL');
  await ensureColumn('users', 'contact_number', 'VARCHAR(64) NULL');
  await ensureColumn('users', 'auth_method', "VARCHAR(32) NOT NULL DEFAULT 'password'");
  await ensureColumn('users', 'full_name', "VARCHAR(255) NOT NULL DEFAULT ''");
  await ensureColumn('users', 'is_active', 'TINYINT(1) NOT NULL DEFAULT 1');
  await ensureColumn('users', 'last_login_at', 'DATETIME NULL');
  await ensureColumn('users', 'updated_at', 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');

  await pool.execute("UPDATE users SET auth_method = 'password' WHERE auth_method IS NULL OR auth_method = ''");

  const uniqueIndexes = await getUniqueIndexes('users');
  for (const index of uniqueIndexes) {
    if (index.index_name === 'uq_users_business_email') {
      continue;
    }
    if (String(index.columns_csv || '') === 'email') {
      await pool.execute(`ALTER TABLE users DROP INDEX ${index.index_name}`);
    }
  }

  if (!(await uniqueIndexExists('users', 'uq_users_business_email'))) {
    await pool.execute('ALTER TABLE users ADD UNIQUE KEY uq_users_business_email (business_id, email)');
  }

  if (!(await constraintExists('users', 'fk_users_business'))) {
    await pool.execute(
      'ALTER TABLE users ADD CONSTRAINT fk_users_business FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE ON UPDATE CASCADE',
    );
  }
}

async function ensureSalesAndCustomerRelations() {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS attendance_archive (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      business_id VARCHAR(64) NOT NULL,
      user_id VARCHAR(64) NOT NULL,
      date_key VARCHAR(16) NOT NULL,
      entries LONGTEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_attendance_archive_business (business_id),
      KEY idx_attendance_archive_user (user_id),
      UNIQUE KEY uq_attendance_archive_business_user_date (business_id, user_id, date_key)
    ) ENGINE=InnoDB
  `);

  await ensureColumn('sales', 'customer_id', 'BIGINT NULL');
  await ensureColumn('damage_reports', 'product_id', 'VARCHAR(64) NULL');
  await ensureColumn('customers', 'business_id', 'VARCHAR(64) NULL');
  await ensureColumn('customers', 'marketing_consent', 'TINYINT(1) NOT NULL DEFAULT 0');
  await ensureColumn('products', 'description', 'TEXT NULL');
  await ensureColumn('products', 'buying_price', 'DECIMAL(12, 2) NOT NULL DEFAULT 0.00');
  await ensureColumn('products', 'expiration_date', 'DATE NULL');
  await ensureColumn('sales', 'reference_code', 'VARCHAR(255) NULL');
  await ensureColumn('sales', 'image_path', 'TEXT NULL');
  await ensureColumn('sales', 'cancelled_reason', 'TEXT NULL');
  await ensureColumn('sales', 'cancelled_by', 'VARCHAR(255) NULL');
  await ensureColumn('sales', 'cancelled_at', 'DATETIME NULL');
  await ensureColumn('sales', 'transaction_type', "VARCHAR(32) NOT NULL DEFAULT 'pos'");
  await ensureColumn('sales', 'reservation_fee', 'DECIMAL(12, 2) NULL');
  await ensureColumn('sales', 'courier', 'VARCHAR(255) NULL');
  await ensureColumn('sales', 'delivery_status', 'VARCHAR(64) NULL');
  await ensureColumn('sales', 'loyalty_points_earned', 'INT NOT NULL DEFAULT 0');
  await ensureColumn('sales', 'loyalty_points_redeemed', 'INT NOT NULL DEFAULT 0');
  await ensureColumn('sales', 'updated_at', 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
  await ensureColumn('sale_items', 'shoe_size', 'VARCHAR(32) NULL');
  await ensureColumn('purchase_order_items', 'received_quantity', 'INT NOT NULL DEFAULT 0');
  await ensureColumn('attendance_archive', 'business_id', 'VARCHAR(64) NOT NULL');
  await ensureColumn('attendance_archive', 'user_id', 'VARCHAR(64) NOT NULL');
  await ensureColumn('attendance_archive', 'date_key', 'VARCHAR(16) NOT NULL');
  await ensureColumn('attendance_archive', 'entries', 'LONGTEXT NOT NULL');
  await ensureColumn('attendance_archive', 'created_at', 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP');
  await ensureColumn('attendance_archive', 'updated_at', 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');

  const customerIndexes = await getUniqueIndexes('customers');
  for (const index of customerIndexes) {
    if (index.index_name === 'uq_customers_business_code' || index.index_name === 'uq_customers_business_barcode') {
      continue;
    }
    if (String(index.columns_csv || '') === 'customer_code') {
      await pool.execute(`ALTER TABLE customers DROP INDEX ${index.index_name}`);
    }
    if (String(index.columns_csv || '') === 'barcode_value') {
      await pool.execute(`ALTER TABLE customers DROP INDEX ${index.index_name}`);
    }
  }

  if (!(await uniqueIndexExists('customers', 'uq_customers_business_code'))) {
    await pool.execute(
      'ALTER TABLE customers ADD UNIQUE KEY uq_customers_business_code (business_id, customer_code)',
    );
  }

  if (!(await uniqueIndexExists('customers', 'uq_customers_business_barcode'))) {
    await pool.execute(
      'ALTER TABLE customers ADD UNIQUE KEY uq_customers_business_barcode (business_id, barcode_value)',
    );
  }

  if (!(await constraintExists('sales', 'fk_sales_customer'))) {
    await pool.execute(
      'ALTER TABLE sales ADD CONSTRAINT fk_sales_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL ON UPDATE CASCADE',
    );
  }

  await ensureTenantScopedProductIdentity();

  if (!(await uniqueIndexExists('attendance_archive', 'uq_attendance_archive_business_user_date'))) {
    await pool.execute(
      'ALTER TABLE attendance_archive ADD UNIQUE KEY uq_attendance_archive_business_user_date (business_id, user_id, date_key)',
    );
  }

  if (!(await constraintExists('sales', 'fk_sales_cashier'))) {
    await pool.execute(
      'ALTER TABLE sales ADD CONSTRAINT fk_sales_cashier FOREIGN KEY (cashier_id) REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE',
    );
  }
}

async function ensureActivationCodeColumns() {
  await ensureColumn('activation_codes', 'assigned_at', 'DATETIME NULL');
  await ensureColumn('activation_codes', 'email_sent_at', 'DATETIME NULL');
  await ensureColumn('activation_codes', 'expires_at', 'DATETIME NULL');
  await ensureColumn('activation_codes', 'notes', 'TEXT NULL');
  await ensureColumn('activation_codes', 'used_at', 'DATETIME NULL');
  await ensureColumn('activation_codes', 'created_at', 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP');
}

async function ensureDeveloperAccountsTable() {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS developer_accounts (
      id VARCHAR(32) PRIMARY KEY,
      display_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      password_hash VARCHAR(255) NULL,
      auth_method VARCHAR(32) NOT NULL DEFAULT 'password',
      google_sub VARCHAR(255) NULL,
      avatar_url TEXT,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);

  const [rows] = await pool.execute(
    'SELECT id FROM developer_accounts WHERE id = ? LIMIT 1',
    ['primary'],
  );

  if (!rows.length) {
    const passwordHash = await bcrypt.hash('dev123', 10);
    await pool.execute(
      `INSERT INTO developer_accounts
        (id, display_name, email, password_hash, auth_method, google_sub, avatar_url, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'primary',
        'Developer',
        'developer@smartmonitoring.com',
        passwordHash,
        'password',
        null,
        null,
        1,
      ],
    );
  }
}

async function ensureOwnerPinResetTokensTable() {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS owner_pin_reset_tokens (
      id CHAR(36) NOT NULL PRIMARY KEY,
      user_id VARCHAR(64) NOT NULL,
      email VARCHAR(255) NOT NULL,
      token_hash CHAR(64) NOT NULL,
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_owner_pin_reset_user (user_id),
      KEY idx_owner_pin_reset_email (email),
      KEY idx_owner_pin_reset_token (token_hash),
      KEY idx_owner_pin_reset_expiry (expires_at)
    ) ENGINE=InnoDB
  `);
}

async function ensureLoyaltyLedgerSyncIdentity() {
  // Device-local autoincrement IDs cannot identify ledger entries across
  // phones. Keep a client-generated identity scoped to each business instead.
  await ensureColumn('loyalty_ledger', 'client_entry_id', 'VARCHAR(191) NULL');
  if (!(await uniqueIndexExists('loyalty_ledger', 'uq_loyalty_ledger_business_client_entry'))) {
    await pool.execute(
      'ALTER TABLE loyalty_ledger ADD UNIQUE KEY uq_loyalty_ledger_business_client_entry (business_id, client_entry_id)',
    );
  }
}

async function foreignKeyColumnDefinition(tableName, columnName) {
  const [rows] = await pool.execute(
    `SELECT column_type AS column_type,
            character_set_name AS character_set_name,
            collation_name AS collation_name
       FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?
      LIMIT 1`,
    [tableName, columnName],
  );
  const column = rows[0];
  if (!column?.column_type) {
    throw new Error(`Cannot create expenses: ${tableName}.${columnName} does not exist.`);
  }

  // A foreign-key child must use the same type, charset, and collation as its
  // parent. Older production databases predate the current VARCHAR(64) schema.
  const charset = column.character_set_name ? ` CHARACTER SET ${column.character_set_name}` : '';
  const collation = column.collation_name ? ` COLLATE ${column.collation_name}` : '';
  return `${column.column_type}${charset}${collation}`;
}

async function ensureExpensesTable() {
  const businessIdDefinition = await foreignKeyColumnDefinition('businesses', 'id');
  const userIdDefinition = await foreignKeyColumnDefinition('users', 'id');
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS expenses (
      id CHAR(36) NOT NULL PRIMARY KEY,
      business_id ${businessIdDefinition} NOT NULL,
      category VARCHAR(64) NOT NULL,
      description VARCHAR(255) NOT NULL,
      amount DECIMAL(12, 2) NOT NULL,
      tax_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
      expense_date DATE NOT NULL,
      vendor VARCHAR(255) NULL,
      reference_no VARCHAR(255) NULL,
      created_by ${userIdDefinition} NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_expenses_business_date (business_id, expense_date),
      KEY idx_expenses_business_category (business_id, category),
      CONSTRAINT fk_expenses_business
        FOREIGN KEY (business_id) REFERENCES businesses(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT fk_expenses_creator
        FOREIGN KEY (created_by) REFERENCES users(id)
        ON DELETE SET NULL ON UPDATE CASCADE
    ) ENGINE=InnoDB
  `);
}

async function ensureProductImagesTable() {
  const businessIdDefinition = await foreignKeyColumnDefinition('businesses', 'id');
  const userIdDefinition = await foreignKeyColumnDefinition('users', 'id');
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS product_images (
      id CHAR(36) NOT NULL PRIMARY KEY,
      business_id ${businessIdDefinition} NOT NULL,
      storage_key VARCHAR(512) NOT NULL,
      content_type VARCHAR(64) NOT NULL,
      byte_size INT UNSIGNED NOT NULL,
      created_by ${userIdDefinition} NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_product_images_storage_key (storage_key),
      KEY idx_product_images_business_created (business_id, created_at),
      CONSTRAINT fk_product_images_business
        FOREIGN KEY (business_id) REFERENCES businesses(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT fk_product_images_creator
        FOREIGN KEY (created_by) REFERENCES users(id)
        ON DELETE SET NULL ON UPDATE CASCADE
    ) ENGINE=InnoDB
  `);
}

async function ensureSmartPlusEmailDeliveriesTable() {
  const businessIdDefinition = await foreignKeyColumnDefinition('businesses', 'id');
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS smartplus_email_deliveries (
      id CHAR(36) NOT NULL PRIMARY KEY,
      business_id ${businessIdDefinition} NOT NULL,
      notification_key VARCHAR(128) NOT NULL,
      owner_email VARCHAR(255) NOT NULL,
      status ENUM('pending', 'sent', 'failed') NOT NULL DEFAULT 'pending',
      attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
      last_attempt_at DATETIME NULL,
      next_retry_at DATETIME NULL,
      provider_message_id VARCHAR(255) NULL,
      error_message TEXT NULL,
      sent_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_smartplus_email_delivery (business_id, notification_key),
      KEY idx_smartplus_email_delivery_status (status, created_at),
      KEY idx_smartplus_email_delivery_retry (status, next_retry_at),
      CONSTRAINT fk_smartplus_email_delivery_business
        FOREIGN KEY (business_id) REFERENCES businesses(id)
        ON DELETE CASCADE ON UPDATE CASCADE
    ) ENGINE=InnoDB
  `);
  // Existing installations already have this table, so add retry metadata
  // incrementally rather than requiring a manual migration.
  await ensureColumn('smartplus_email_deliveries', 'attempt_count', 'INT UNSIGNED NOT NULL DEFAULT 0');
  await ensureColumn('smartplus_email_deliveries', 'last_attempt_at', 'DATETIME NULL');
  await ensureColumn('smartplus_email_deliveries', 'next_retry_at', 'DATETIME NULL');
  if (!(await indexExists('smartplus_email_deliveries', 'idx_smartplus_email_delivery_retry'))) {
    await pool.execute(
      'ALTER TABLE smartplus_email_deliveries ADD KEY idx_smartplus_email_delivery_retry (status, next_retry_at)',
    );
  }
}

// Gemini free usage is allocated to the API project. A durable daily counter
// prevents a PM2 restart or a second backend process from bypassing the cap.
async function ensureSmartPlusGeminiDailyUsageTable() {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS smartplus_gemini_daily_usage (
      usage_date DATE NOT NULL PRIMARY KEY,
      request_count INT UNSIGNED NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);
}

// Preferences belong to the tenant, never to a client-supplied business ID.
// The owner-only SmartPlus route resolves this business from the verified JWT.
async function ensureSmartPlusNotificationPreferencesTable() {
  const businessIdDefinition = await foreignKeyColumnDefinition('businesses', 'id');
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS smartplus_notification_preferences (
      business_id ${businessIdDefinition} NOT NULL PRIMARY KEY,
      in_app_enabled TINYINT(1) NOT NULL DEFAULT 1,
      email_enabled TINYINT(1) NOT NULL DEFAULT 1,
      low_stock_enabled TINYINT(1) NOT NULL DEFAULT 1,
      sales_enabled TINYINT(1) NOT NULL DEFAULT 1,
      discount_enabled TINYINT(1) NOT NULL DEFAULT 1,
      forecast_enabled TINYINT(1) NOT NULL DEFAULT 1,
      supplier_delivery_enabled TINYINT(1) NOT NULL DEFAULT 1,
      customer_loyalty_enabled TINYINT(1) NOT NULL DEFAULT 1,
      minimum_severity ENUM('info', 'warning', 'critical') NOT NULL DEFAULT 'info',
      quiet_hours_start TINYINT UNSIGNED NULL,
      quiet_hours_end TINYINT UNSIGNED NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_smartplus_preferences_business
        FOREIGN KEY (business_id) REFERENCES businesses(id)
        ON DELETE CASCADE ON UPDATE CASCADE
    ) ENGINE=InnoDB
  `);
  await ensureColumn(
    'smartplus_notification_preferences',
    'supplier_delivery_enabled',
    'TINYINT(1) NOT NULL DEFAULT 1',
  );
  await ensureColumn(
    'smartplus_notification_preferences',
    'customer_loyalty_enabled',
    'TINYINT(1) NOT NULL DEFAULT 1',
  );
  await ensureColumn(
    'smartplus_notification_preferences',
    'minimum_severity',
    "VARCHAR(16) NOT NULL DEFAULT 'info'",
  );
  await ensureColumn(
    'smartplus_notification_preferences',
    'quiet_hours_start',
    'TINYINT UNSIGNED NULL',
  );
  await ensureColumn(
    'smartplus_notification_preferences',
    'quiet_hours_end',
    'TINYINT UNSIGNED NULL',
  );
}

async function ensureSmartPlusFeedbackTable() {
  const businessIdDefinition = await foreignKeyColumnDefinition('businesses', 'id');
  const userIdDefinition = await foreignKeyColumnDefinition('users', 'id');
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS smartplus_feedback (
      id CHAR(36) NOT NULL PRIMARY KEY,
      business_id ${businessIdDefinition} NOT NULL,
      notification_id VARCHAR(128) NOT NULL,
      owner_id ${userIdDefinition} NOT NULL,
      verdict ENUM('useful', 'ignored', 'inaccurate') NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_smartplus_feedback_business_created (business_id, created_at),
      KEY idx_smartplus_feedback_notification (business_id, notification_id),
      CONSTRAINT fk_smartplus_feedback_business FOREIGN KEY (business_id)
        REFERENCES businesses(id) ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT fk_smartplus_feedback_owner FOREIGN KEY (owner_id)
        REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE
    ) ENGINE=InnoDB
  `);
}

// SmartPlus actions are server-owned review records.  The client may propose
// a draft but cannot provide a business ID, approve for another owner, or
// write an audit row without a verified tenant session.
async function ensureSmartPlusActionTables() {
  const businessIdDefinition = await foreignKeyColumnDefinition('businesses', 'id');
  const userIdDefinition = await foreignKeyColumnDefinition('users', 'id');
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS smartplus_action_drafts (
      id CHAR(36) NOT NULL PRIMARY KEY,
      business_id ${businessIdDefinition} NOT NULL,
      action_type VARCHAR(48) NOT NULL,
      title VARCHAR(255) NOT NULL,
      proposal_json JSON NOT NULL,
      evidence_json JSON NOT NULL,
      status ENUM('draft', 'approved', 'executed', 'rejected', 'failed') NOT NULL DEFAULT 'draft',
      created_by ${userIdDefinition} NOT NULL,
      approved_by ${userIdDefinition} NULL,
      approved_at DATETIME NULL,
      executed_at DATETIME NULL,
      result_message VARCHAR(500) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_smartplus_action_business_status (business_id, status, created_at),
      CONSTRAINT fk_smartplus_action_business
        FOREIGN KEY (business_id) REFERENCES businesses(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT fk_smartplus_action_creator
        FOREIGN KEY (created_by) REFERENCES users(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
      CONSTRAINT fk_smartplus_action_approver
        FOREIGN KEY (approved_by) REFERENCES users(id)
        ON DELETE SET NULL ON UPDATE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS smartplus_action_audit (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      action_id CHAR(36) NOT NULL,
      business_id ${businessIdDefinition} NOT NULL,
      actor_id ${userIdDefinition} NOT NULL,
      event_type VARCHAR(48) NOT NULL,
      details_json JSON NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_smartplus_action_audit_action (action_id, created_at),
      KEY idx_smartplus_action_audit_business (business_id, created_at),
      CONSTRAINT fk_smartplus_action_audit_action
        FOREIGN KEY (action_id) REFERENCES smartplus_action_drafts(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT fk_smartplus_action_audit_business
        FOREIGN KEY (business_id) REFERENCES businesses(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT fk_smartplus_action_audit_actor
        FOREIGN KEY (actor_id) REFERENCES users(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
    ) ENGINE=InnoDB
  `);
}

// Operational events are intentionally server-authored. They provide the
// developer portal with safe, aggregate observability without storing client
// secrets or relying on a device to report its own health.
async function ensureOperationalEventsTable() {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS operational_events (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      business_id VARCHAR(64) NULL,
      event_type VARCHAR(64) NOT NULL,
      severity ENUM('info', 'warning', 'error') NOT NULL DEFAULT 'info',
      message VARCHAR(500) NOT NULL,
      metadata_json JSON NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_operational_events_type_created (event_type, created_at),
      KEY idx_operational_events_severity_created (severity, created_at),
      KEY idx_operational_events_business_created (business_id, created_at)
    ) ENGINE=InnoDB
  `);
}

// SmartPlus delivery alerts query purchase-order lines and their exact restock
// reference. Older production schemas only indexed each column separately,
// which turned the alert check into long table scans when several businesses
// synced at once. These indexes keep that tenant-scoped lookup bounded.
async function ensureSmartPlusPerformanceIndexes() {
  if (!(await indexExists('purchase_orders', 'idx_purchase_orders_business_status_delivery'))) {
    await pool.execute(
      'ALTER TABLE purchase_orders ADD KEY idx_purchase_orders_business_status_delivery (business_id, status, expected_delivery)',
    );
  }
  if (!(await indexExists('purchase_order_items', 'idx_purchase_order_items_business_order_product'))) {
    await pool.execute(
      'ALTER TABLE purchase_order_items ADD KEY idx_purchase_order_items_business_order_product (business_id, order_id, product_id)',
    );
  }
  if (!(await indexExists('restock_records', 'idx_restock_records_business_product_reference'))) {
    await pool.execute(
      'ALTER TABLE restock_records ADD KEY idx_restock_records_business_product_reference (business_id, product_id, referenced_by)',
    );
  }
}

// Purchase-order item IDs are generated by each device's SQLite database.
// They cannot be used as a cloud identity: a restore recreates those IDs and
// a later sync used to insert the same line repeatedly. Use the tenant/order/
// product identity instead, after compacting legacy duplicate rows.
async function ensurePurchaseOrderItemSyncIdentity() {
  if (await uniqueIndexExists(
    'purchase_order_items',
    'uq_purchase_order_items_business_order_product',
  )) {
    return;
  }

  await pool.execute(`
    UPDATE purchase_order_items target
    INNER JOIN (
      SELECT * FROM (
        SELECT business_id, order_id, product_id,
               MAX(product_name) AS product_name,
               MAX(quantity) AS quantity,
               MAX(received_quantity) AS received_quantity,
               MAX(unit_price) AS unit_price,
               MAX(total_price) AS total_price
          FROM purchase_order_items
         GROUP BY business_id, order_id, product_id
        HAVING COUNT(*) > 1
      ) AS grouped_items
    ) merged
      ON merged.business_id = target.business_id
     AND merged.order_id = target.order_id
     AND merged.product_id = target.product_id
       SET target.product_name = merged.product_name,
           target.quantity = merged.quantity,
           target.received_quantity = merged.received_quantity,
           target.unit_price = merged.unit_price,
           target.total_price = merged.total_price
  `);
  // Keep one row per natural identity. Joining every duplicate to every older
  // duplicate is quadratic (and can be catastrophic for a legacy order with
  // tens of thousands of accidental copies), so join only to the one retained
  // minimum ID for each group.
  await pool.execute(`
    DELETE duplicate_item
      FROM purchase_order_items duplicate_item
      INNER JOIN (
        SELECT * FROM (
          SELECT business_id, order_id, product_id, MIN(id) AS retained_id
            FROM purchase_order_items
           GROUP BY business_id, order_id, product_id
          HAVING COUNT(*) > 1
        ) AS grouped_items
      ) retained
        ON retained.business_id = duplicate_item.business_id
       AND retained.order_id = duplicate_item.order_id
       AND retained.product_id = duplicate_item.product_id
     WHERE duplicate_item.id <> retained.retained_id
  `);
  await pool.execute(
    'ALTER TABLE purchase_order_items ADD UNIQUE KEY uq_purchase_order_items_business_order_product (business_id, order_id, product_id)',
  );
}

async function initDb() {
  pool = mysql.createPool({
    host: MYSQL_HOST,
    port: Number(MYSQL_PORT),
    user: MYSQL_USER,
    password: MYSQL_PASSWORD,
    database: MYSQL_DATABASE,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    dateStrings: true,
  });

  const connection = await pool.getConnection();
  await connection.ping();
  await ensureUsersTableColumns();
  await ensureColumn('products', 'is_deleted', 'TINYINT(1) NOT NULL DEFAULT 0');
  await pool.execute(`CREATE TABLE IF NOT EXISTS product_barcode_sequences (
    business_id VARCHAR(64) NOT NULL,
    prefix VARCHAR(24) NOT NULL,
    last_number BIGINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (business_id, prefix)
  ) ENGINE=InnoDB`);
  await ensureSalesAndCustomerRelations();
  await ensureLoyaltyLedgerSyncIdentity();
  await ensureActivationCodeColumns();
  await ensureDeveloperAccountsTable();
  await ensureOwnerPinResetTokensTable();
  await ensureExpensesTable();
  await ensureProductImagesTable();
  await ensureSmartPlusEmailDeliveriesTable();
  await ensureSmartPlusGeminiDailyUsageTable();
  await ensureSmartPlusNotificationPreferencesTable();
  await ensureSmartPlusFeedbackTable();
  await ensureSmartPlusActionTables();
  await ensureOperationalEventsTable();
  await ensureSmartPlusPerformanceIndexes();
  await ensurePurchaseOrderItemSyncIdentity();
  connection.release();

  console.log(`✅ Connected to MySQL database ${MYSQL_DATABASE} at ${MYSQL_HOST}:${MYSQL_PORT}`);
  return pool;
}

async function query(sql, params = []) {
  if (!pool) {
    throw new Error('Database not initialized. Call initDb() before using query().');
  }

  const [rows] = await pool.execute(sql, params);
  return rows;
}

async function execute(sql, params = []) {
  if (!pool) {
    throw new Error('Database not initialized. Call initDb() before using execute().');
  }

  return await pool.execute(sql, params);
}

async function getConnection() {
  if (!pool) {
    throw new Error('Database not initialized. Call initDb() before using getConnection().');
  }
  return await pool.getConnection();
}

module.exports = { initDb, query, execute, getConnection };
