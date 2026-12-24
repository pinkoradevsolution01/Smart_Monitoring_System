const express = require('express');
const { query, getConnection } = require('../db');
const { dispatchOwnerAlert } = require('../services/smartplus_owner_notifications');
const { recordOperationalEvent } = require('../services/operational_events');
const { activeEntitlementForOwner } = require('../security/business_access');
const router = express.Router();
const SYNC_ROLES = new Set(['owner', 'admin', 'manager']);

// Flutter serializes DateTime values as ISO-8601 (for example
// 2026-10-04T10:42:35.094Z). MySQL DATETIME in strict mode does not accept
// that representation, so normalize dates at the API boundary.
function toMySqlDateTime(value, fallback = null) {
  const source = value ?? fallback;
  if (source === null || source === undefined || source === '') return null;
  const date = source instanceof Date ? source : new Date(source);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid synchronization datetime: ${String(source)}`);
  }
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function toMySqlDate(value, fallback = null) {
  const dateTime = toMySqlDateTime(value, fallback);
  return dateTime === null ? null : dateTime.slice(0, 10);
}

// Device-local filesystem paths are not portable and must never replace a
// secure server image reference during synchronization.
function syncedProductImageReference(value) {
  const reference = String(value || '').trim();
  return /^server-image:[0-9a-f-]{36}$/i.test(reference) ? reference : null;
}

async function resolveAuthenticatedBusiness(req) {
  const auth = req.auth;
  if (!auth?.userId || !auth?.businessId || !SYNC_ROLES.has(String(auth.role || '').toLowerCase())) {
    return { status: 401, message: 'A valid owner session is required for synchronization.' };
  }

  const rows = await query(
    `SELECT u.business_id, u.role, b.owner_email FROM users u INNER JOIN businesses b ON b.id = u.business_id
      WHERE u.id = ? AND u.business_id = ? AND u.is_active = 1 AND b.is_active = 1 LIMIT 1`,
    [auth.userId, auth.businessId],
  );
  if (!rows.length) return { status: 403, message: 'The account or business is inactive.' };
  if (String(rows[0].role || '').toLowerCase() !== String(auth.role || '').toLowerCase()) {
    return { status: 403, message: 'The signed-in role is no longer authorized for synchronization.' };
  }
  const entitlement = await activeEntitlementForOwner(rows[0].owner_email);
  if (!entitlement) {
    return {
      status: 403,
      message: 'This business subscription is inactive, cancelled, revoked, or expired.',
    };
  }
  return { businessId: rows[0].business_id };
}

function hasMismatchedRecordBusiness(payload, businessId) {
  const collections = ['users', 'customers', 'loyaltyLedger', 'cameras', 'cctvTimestamps', 'attendanceEntries', 'attendanceLeaves', 'attendanceArchive', 'activityLogs', 'products', 'suppliers', 'sales', 'saleItems', 'purchaseOrders', 'purchaseOrderItems', 'inventoryMovements', 'restockRecords', 'damageReports'];
  for (const name of collections) {
    if (!Array.isArray(payload[name])) continue;
    for (const record of payload[name]) {
      const recordBusinessId = record?.business_id || record?.businessId;
      if (recordBusinessId && String(recordBusinessId) !== String(businessId)) return name;
    }
  }
  return null;
}

router.post('/push', async (req, res) => {
  const {
    businessId,
    users,
    customers,
    loyaltyLedger,
    cameras,
    cctvTimestamps,
    attendanceEntries,
    attendanceLeaves,
    attendanceSchedule,
    attendanceArchive,
    activityLogs,
    products,
    suppliers,
    sales,
    saleItems,
    purchaseOrders,
    purchaseOrderItems,
    inventoryMovements,
    restockRecords,
    damageReports,
  } = req.body;

  const authenticated = await resolveAuthenticatedBusiness(req);
  if (!authenticated.businessId) {
    return res.status(authenticated.status).json({ success: false, message: authenticated.message });
  }
  const resolvedBusinessId = authenticated.businessId;
  const submittedBusinessId = businessId || req.headers['x-business-id'];
  if (submittedBusinessId && String(submittedBusinessId) !== String(resolvedBusinessId)) {
    return res.status(403).json({ success: false, message: 'Sync business does not match the signed-in owner.' });
  }
  const mismatchedCollection = hasMismatchedRecordBusiness(req.body, resolvedBusinessId);
  if (mismatchedCollection) {
    return res.status(403).json({ success: false, message: `Sync payload contains records for another business (${mismatchedCollection}).` });
  }
  // A deactivated subscriber's local client may still retry a queued payload.
  // Do not recreate child records for a business that was intentionally purged.
  const existingBusiness = await query(
    'SELECT id FROM businesses WHERE id = ? LIMIT 1',
    [resolvedBusinessId],
  );
  if (!existingBusiness.length) {
    return res.json({
      success: true,
      skipped: true,
      reason: 'business_cancelled',
      message: 'Sync skipped because the business is no longer active.',
    });
  }

  const connection = await getConnection();
  try {
    await connection.beginTransaction();

    const stats = {
      users: 0,
      customers: 0,
      loyaltyLedger: 0,
      cameras: 0,
      cctvTimestamps: 0,
      attendanceEntries: 0,
      attendanceLeaves: 0,
      attendanceSchedule: 0,
      attendanceArchive: 0,
      activityLogs: 0,
      products: 0,
      suppliers: 0,
      sales: 0,
      saleItems: 0,
      purchaseOrders: 0,
      purchaseOrderItems: 0,
      inventoryMovements: 0,
      restockRecords: 0,
      damageReports: 0,
    };

    if (Array.isArray(users)) {
      for (const user of users) {
        await connection.execute(
          `INSERT INTO users
            (id, business_id, email, password_hash, role, full_name, contact_number, auth_method, is_active, last_login_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              business_id = VALUES(business_id),
              email = VALUES(email),
              password_hash = VALUES(password_hash),
              role = VALUES(role),
              full_name = VALUES(full_name),
              contact_number = VALUES(contact_number),
              auth_method = VALUES(auth_method),
              is_active = VALUES(is_active),
              last_login_at = VALUES(last_login_at),
              updated_at = VALUES(updated_at)`,
          [
            user.id,
            resolvedBusinessId,
            user.email,
            user.password_hash,
            user.role,
            user.full_name,
            user.contact_number,
            user.auth_method,
            user.is_active ? 1 : 0,
            toMySqlDateTime(user.last_login_at),
            toMySqlDateTime(user.created_at, new Date()),
            toMySqlDateTime(user.updated_at, new Date()),
          ],
        );
        stats.users += 1;
      }
    }

    if (Array.isArray(customers)) {
      for (const customer of customers) {
        await connection.execute(
          `INSERT INTO customers
            (business_id, customer_code, full_name, phone_number, email, address, points_balance, lifetime_points, marketing_consent, barcode_value, created_at, updated_at, is_active)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              full_name = VALUES(full_name),
              phone_number = VALUES(phone_number),
              email = VALUES(email),
              address = VALUES(address),
              points_balance = VALUES(points_balance),
              lifetime_points = VALUES(lifetime_points),
              marketing_consent = VALUES(marketing_consent),
              barcode_value = VALUES(barcode_value),
              updated_at = VALUES(updated_at),
              is_active = VALUES(is_active)`,
          [
            resolvedBusinessId,
            customer.customer_code,
            customer.full_name,
            customer.phone_number,
            customer.email,
            customer.address,
            customer.points_balance,
            customer.lifetime_points,
            customer.marketing_consent ? 1 : 0,
            customer.barcode_value,
            toMySqlDateTime(customer.created_at, new Date()),
            toMySqlDateTime(customer.updated_at, new Date()),
            customer.is_active ? 1 : 0,
          ],
        );
        stats.customers += 1;
      }
    }

    if (Array.isArray(loyaltyLedger)) {
      for (const entry of loyaltyLedger) {
        const customerCode = String(entry.customer_code ?? entry.customerCode ?? '').trim();
        const clientEntryId = String(entry.client_entry_id ?? entry.clientEntryId ?? '').trim();
        if (!customerCode || !clientEntryId) {
          throw new Error('Loyalty ledger entries require customer_code and client_entry_id.');
        }

        // The phone's SQLite customer ID is device-local and must never be
        // written to MySQL. Resolve the tenant's actual customer record using
        // its stable customer code inside this same transaction.
        const [customerRows] = await connection.execute(
          'SELECT id FROM customers WHERE business_id = ? AND customer_code = ? LIMIT 1',
          [resolvedBusinessId, customerCode],
        );
        if (!customerRows.length) {
          throw new Error(`No customer exists for loyalty ledger customer_code ${customerCode}.`);
        }

        let saleId = null;
        const saleNumber = String(entry.sale_number ?? entry.saleNumber ?? '').trim();
        if (saleNumber) {
          const [saleRows] = await connection.execute(
            'SELECT id FROM sales WHERE business_id = ? AND id = ? LIMIT 1',
            [resolvedBusinessId, saleNumber],
          );
          saleId = saleRows[0]?.id ?? null;
        }

        await connection.execute(
          `INSERT INTO loyalty_ledger
            (client_entry_id, business_id, customer_id, sale_id, entry_type, points, balance_after, notes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              customer_id = VALUES(customer_id),
              sale_id = COALESCE(VALUES(sale_id), sale_id),
              entry_type = VALUES(entry_type),
              points = VALUES(points),
              balance_after = VALUES(balance_after),
              notes = VALUES(notes),
              created_at = VALUES(created_at)`,
          [
            clientEntryId,
            resolvedBusinessId,
            customerRows[0].id,
            saleId,
            entry.entry_type,
            entry.points,
            entry.balance_after,
            entry.notes,
            toMySqlDateTime(entry.created_at, new Date()),
          ],
        );
        stats.loyaltyLedger += 1;
      }
    }

    if (Array.isArray(cameras)) {
      for (const camera of cameras) {
        await connection.execute(
          `INSERT INTO cameras
            (id, business_id, name, location, stream_url, type, position, is_active, username, password, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              name = VALUES(name),
              location = VALUES(location),
              stream_url = VALUES(stream_url),
              type = VALUES(type),
              position = VALUES(position),
              is_active = VALUES(is_active),
              username = VALUES(username),
              password = VALUES(password)`,
          [
            camera.id,
            resolvedBusinessId,
            camera.name,
            camera.location,
            camera.stream_url,
            camera.type,
            camera.position,
            camera.is_active ? 1 : 0,
            camera.username,
            camera.password,
            toMySqlDateTime(camera.created_at, new Date()),
          ],
        );
        stats.cameras += 1;
      }
    }

    if (Array.isArray(cctvTimestamps)) {
      for (const ts of cctvTimestamps) {
        await connection.execute(
          `INSERT INTO cctv_timestamps
            (id, business_id, camera_id, label, description, timestamp, notes, video_path, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              camera_id = VALUES(camera_id),
              label = VALUES(label),
              description = VALUES(description),
              timestamp = VALUES(timestamp),
              notes = VALUES(notes),
              video_path = VALUES(video_path),
              created_by = VALUES(created_by)`,
          [
            ts.id,
            resolvedBusinessId,
            ts.camera_id,
            ts.label,
            ts.description,
            toMySqlDateTime(ts.timestamp, new Date()),
            ts.notes,
            ts.video_path,
            ts.created_by,
            toMySqlDateTime(ts.created_at, new Date()),
          ],
        );
        stats.cctvTimestamps += 1;
      }
    }

    if (Array.isArray(attendanceEntries)) {
      for (const entry of attendanceEntries) {
        await connection.execute(
          `INSERT INTO attendance_entries
            (id, business_id, user_id, time, type, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              user_id = VALUES(user_id),
              time = VALUES(time),
              type = VALUES(type)`,
          [
            entry.id,
            resolvedBusinessId,
            entry.user_id,
            toMySqlDateTime(entry.time, new Date()),
            entry.type,
            toMySqlDateTime(entry.created_at, new Date()),
          ],
        );
        stats.attendanceEntries += 1;
      }
    }

    if (Array.isArray(attendanceLeaves)) {
      for (const leave of attendanceLeaves) {
        await connection.execute(
          `INSERT INTO attendance_leaves
            (id, business_id, user_id, date_key, payload, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              user_id = VALUES(user_id),
              date_key = VALUES(date_key),
              payload = VALUES(payload),
              updated_at = VALUES(updated_at)`,
          [
            leave.id,
            resolvedBusinessId,
            leave.user_id,
            leave.date_key,
            leave.payload,
            toMySqlDateTime(leave.created_at, new Date()),
            toMySqlDateTime(leave.updated_at, new Date()),
          ],
        );
        stats.attendanceLeaves += 1;
      }
    }

    if (Array.isArray(attendanceArchive)) {
      await connection.execute(
        'DELETE FROM attendance_archive WHERE business_id = ?',
        [resolvedBusinessId],
      );

      for (const archiveRow of attendanceArchive) {
        await connection.execute(
          `INSERT INTO attendance_archive
            (id, business_id, user_id, date_key, entries, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              entries = VALUES(entries),
              updated_at = VALUES(updated_at)`,
          [
            archiveRow.id,
            resolvedBusinessId,
            archiveRow.user_id,
            archiveRow.date_key,
            archiveRow.entries,
            toMySqlDateTime(archiveRow.created_at, new Date()),
            toMySqlDateTime(archiveRow.updated_at, new Date()),
          ],
        );
        stats.attendanceArchive += 1;
      }
    }

    if (attendanceSchedule && typeof attendanceSchedule === 'object') {
      const scheduleRows = Array.isArray(attendanceSchedule)
        ? attendanceSchedule
        : [attendanceSchedule];
      for (const schedule of scheduleRows) {
        await connection.execute(
          `INSERT INTO attendance_schedule
            (business_id, \`key\`, value, updated_at)
            VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              value = VALUES(value),
              updated_at = VALUES(updated_at)`,
          [
            resolvedBusinessId,
            schedule.key ?? 'global',
            typeof schedule.value === 'string' ? schedule.value : JSON.stringify(schedule.value),
            toMySqlDateTime(schedule.updated_at, new Date()),
          ],
        );
        stats.attendanceSchedule += 1;
      }
    }

    if (Array.isArray(activityLogs)) {
      for (const log of activityLogs) {
        await connection.execute(
          `INSERT INTO activity_logs
            (id, business_id, type, message, meta, created_at, sent)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              type = VALUES(type),
              message = VALUES(message),
              meta = VALUES(meta),
              sent = VALUES(sent)`,
          [
            log.id,
            resolvedBusinessId,
            log.type,
            log.message,
            log.meta,
            toMySqlDateTime(log.created_at, new Date()),
            log.sent ? 1 : 0,
          ],
        );
        stats.activityLogs += 1;
      }
    }

    if (Array.isArray(products)) {
      for (const product of products) {
        // Lock the existing product so an archive racing this sync cannot be
        // overwritten by a stale client. Archived rows are never revived.
        const [existing] = await connection.execute(
          'SELECT is_deleted FROM products WHERE business_id = ? AND id = ? FOR UPDATE',
          [resolvedBusinessId, product.id],
        );
        if (existing.length && Number(existing[0].is_deleted) === 1) continue;
        await connection.execute(
          `INSERT INTO products
            (id, business_id, barcode, name, description, buying_price, category, selling_price, quantity, image_path, low_stock_threshold, shoe_sizes, size_type, expiration_date, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              barcode = VALUES(barcode),
              name = VALUES(name),
              description = VALUES(description),
              buying_price = VALUES(buying_price),
              category = VALUES(category),
              selling_price = VALUES(selling_price),
              quantity = VALUES(quantity),
              image_path = COALESCE(VALUES(image_path), image_path),
              low_stock_threshold = VALUES(low_stock_threshold),
              shoe_sizes = VALUES(shoe_sizes),
              size_type = VALUES(size_type),
              expiration_date = VALUES(expiration_date),
              updated_at = VALUES(updated_at)`,
          [
            product.id,
            resolvedBusinessId,
            product.barcode,
            product.name,
            product.description,
            product.buying_price,
            product.category,
            product.selling_price,
            product.quantity,
            syncedProductImageReference(product.image_path),
            product.low_stock_threshold,
            product.shoe_sizes,
            product.size_type,
            toMySqlDate(product.expiration_date),
            toMySqlDateTime(product.created_at, new Date()),
            toMySqlDateTime(product.updated_at, new Date()),
          ],
        );
        stats.products += 1;
      }
    }

    if (Array.isArray(suppliers)) {
      for (const supplier of suppliers) {
        await connection.execute(
          `INSERT INTO suppliers
            (id, business_id, name, contact_person, email, phone, address, notes, is_active, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              name = VALUES(name),
              contact_person = VALUES(contact_person),
              email = VALUES(email),
              phone = VALUES(phone),
              address = VALUES(address),
              notes = VALUES(notes),
              is_active = VALUES(is_active)`,
          [
            supplier.id,
            resolvedBusinessId,
            supplier.name,
            supplier.contact_person,
            supplier.email,
            supplier.phone,
            supplier.address,
            supplier.notes,
            supplier.is_active ? 1 : 0,
            toMySqlDateTime(supplier.created_at, new Date()),
          ],
        );
        stats.suppliers += 1;
      }
    }

    if (Array.isArray(sales)) {
      for (const sale of sales) {
        // Accept both numeric/string id or sale_number from clients
        const saleId = sale.id || sale.sale_number || sale.saleNumber || null;
        let customerId = null;
        const customerCode = String(sale.customer_code ?? sale.customerCode ?? '').trim();
        if (customerCode) {
          const [customerRows] = await connection.execute(
            'SELECT id FROM customers WHERE business_id = ? AND customer_code = ? LIMIT 1',
            [resolvedBusinessId, customerCode],
          );
          if (!customerRows.length) {
            throw new Error(`No customer exists for sale customer_code ${customerCode}.`);
          }
          customerId = customerRows[0].id;
        }
        await connection.execute(
          `INSERT INTO sales
            (id, business_id, cashier_id, cashier_name, customer_name, customer_id, payment_method, status, subtotal, discount, total_amount, amount_paid, change_amount, item_count, datetime, notes, reference_code, image_path, cancelled_reason, cancelled_by, cancelled_at, transaction_type, reservation_fee, courier, delivery_status, loyalty_points_earned, loyalty_points_redeemed, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              cashier_name = VALUES(cashier_name),
              customer_name = VALUES(customer_name),
              customer_id = VALUES(customer_id),
              payment_method = VALUES(payment_method),
              status = VALUES(status),
              subtotal = VALUES(subtotal),
              discount = VALUES(discount),
              total_amount = VALUES(total_amount),
              amount_paid = VALUES(amount_paid),
              change_amount = VALUES(change_amount),
              item_count = VALUES(item_count),
              datetime = VALUES(datetime),
              notes = VALUES(notes),
              reference_code = VALUES(reference_code),
              image_path = VALUES(image_path),
              cancelled_reason = VALUES(cancelled_reason),
              cancelled_by = VALUES(cancelled_by),
              cancelled_at = VALUES(cancelled_at),
              transaction_type = VALUES(transaction_type),
              reservation_fee = VALUES(reservation_fee),
              courier = VALUES(courier),
              delivery_status = VALUES(delivery_status),
              loyalty_points_earned = VALUES(loyalty_points_earned),
              loyalty_points_redeemed = VALUES(loyalty_points_redeemed),
              updated_at = VALUES(updated_at)`,
          [
            saleId,
            resolvedBusinessId,
            sale.cashier_id,
            sale.cashier_name,
            sale.customer_name,
            customerId,
            sale.payment_method,
            sale.status,
            sale.subtotal,
            sale.discount,
            sale.total_amount,
            sale.amount_paid,
            sale.change_amount,
            sale.item_count,
            toMySqlDateTime(sale.datetime, new Date()),
            sale.notes,
            sale.reference_code ?? sale.referenceCode ?? null,
            sale.image_path ?? sale.imagePath ?? null,
            sale.cancelled_reason ?? sale.cancelledReason ?? null,
            sale.cancelled_by ?? sale.cancelledBy ?? null,
            toMySqlDateTime(sale.cancelled_at ?? sale.cancelledAt ?? null),
            sale.transaction_type ?? sale.transactionType ?? 'pos',
            sale.reservation_fee ?? sale.reservationFee ?? null,
            sale.courier ?? sale.courier ?? null,
            sale.delivery_status ?? sale.deliveryStatus ?? null,
            sale.loyalty_points_earned ?? sale.loyaltyPointsEarned ?? 0,
            sale.loyalty_points_redeemed ?? sale.loyaltyPointsRedeemed ?? 0,
            toMySqlDateTime(sale.updated_at ?? sale.updatedAt ?? sale.created_at, new Date()),
          ],
        );
        stats.sales += 1;
      }
    }

    if (Array.isArray(saleItems)) {
      for (const item of saleItems) {
        // Accept sale reference as sale_id or sale_number
        const refSaleId = item.sale_id || item.saleId || item.sale_number || item.saleNumber || null;
        await connection.execute(
          `INSERT INTO sale_items
            (sale_id, business_id, product_id, product_name, quantity, unit_price, discount, subtotal, shoe_size, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              product_name = VALUES(product_name),
              quantity = VALUES(quantity),
              unit_price = VALUES(unit_price),
              discount = VALUES(discount),
              subtotal = VALUES(subtotal),
              shoe_size = VALUES(shoe_size)`,
          [
            refSaleId,
            resolvedBusinessId,
            item.product_id,
            item.product_name,
            item.quantity,
            item.unit_price,
            item.discount,
            item.subtotal,
            item.shoe_size,
            toMySqlDateTime(item.created_at, new Date()),
          ],
        );
        stats.saleItems += 1;
      }
    }

    if (Array.isArray(purchaseOrders)) {
      for (const order of purchaseOrders) {
        await connection.execute(
          `INSERT INTO purchase_orders
            (id, business_id, supplier_id, order_number, order_date, expected_delivery, status, total_amount, notes, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              supplier_id = VALUES(supplier_id),
              order_number = VALUES(order_number),
              order_date = VALUES(order_date),
              expected_delivery = VALUES(expected_delivery),
              status = VALUES(status),
              total_amount = VALUES(total_amount),
              notes = VALUES(notes),
              created_by = VALUES(created_by)`,
          [
            order.id,
            resolvedBusinessId,
            order.supplier_id,
            order.order_number,
            toMySqlDate(order.order_date, new Date()),
            toMySqlDate(order.expected_delivery),
            order.status,
            order.total_amount,
            order.notes,
            order.created_by,
            toMySqlDateTime(order.created_at, new Date()),
          ],
        );
        stats.purchaseOrders += 1;
      }
    }

    if (Array.isArray(purchaseOrderItems)) {
      for (const item of purchaseOrderItems) {
        const refOrderId = item.purchase_order_id || item.order_id || item.orderId || null;
        await connection.execute(
          `INSERT INTO purchase_order_items
            (business_id, order_id, product_id, product_name, quantity, received_quantity, unit_price, total_price, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              product_id = VALUES(product_id),
              product_name = VALUES(product_name),
              quantity = VALUES(quantity),
              received_quantity = VALUES(received_quantity),
              unit_price = VALUES(unit_price),
              total_price = VALUES(total_price)`,
          [
            resolvedBusinessId,
            refOrderId,
            item.product_id,
            item.product_name,
            item.quantity,
            item.received_quantity ?? item.receivedQuantity ?? 0,
            item.unit_price,
            item.total_price,
            toMySqlDateTime(item.created_at, new Date()),
          ],
        );
        stats.purchaseOrderItems += 1;
      }
    }

    if (Array.isArray(restockRecords)) {
      for (const record of restockRecords) {
        const productId = String(record.product_id || record.productId || '').trim();
        const referencedBy = String(record.referenced_by || record.referencedBy || '').trim();
        const restockDate = toMySqlDateTime(record.restock_date || record.restockDate, new Date());
        if (!productId || !referencedBy) {
          throw new Error('A restock record requires a product and purchase-order reference.');
        }
        const receipt = String(record.delivery_receipt_no || record.deliveryReceiptNo || '').trim();
        await connection.execute(
          `INSERT INTO restock_records
            (business_id, product_id, product_name, quantity, supplier_id, supplier_name,
             delivery_receipt_no, damage_quantity, damage_reason, notes, referenced_by, restock_date)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM restock_records
               WHERE business_id = ? AND product_id = ? AND referenced_by = ?
                 AND COALESCE(delivery_receipt_no, '') = ? AND restock_date = ?
            )`,
          [
            resolvedBusinessId,
            productId,
            record.product_name || record.productName || '',
            Number(record.quantity || 0),
            record.supplier_id || record.supplierId || null,
            record.supplier_name || record.supplierName || null,
            receipt || null,
            Number(record.damage_quantity ?? record.damageQuantity ?? 0),
            record.damage_reason || record.damageReason || null,
            record.notes || null,
            referencedBy,
            restockDate,
            resolvedBusinessId,
            productId,
            referencedBy,
            receipt,
            restockDate,
          ],
        );
        stats.restockRecords += 1;
      }
    }

    if (Array.isArray(inventoryMovements)) {
      for (const movement of inventoryMovements) {
        await connection.execute(
          `INSERT INTO inventory_movements
            (id, business_id, product_id, product_name, movement_type, quantity, reference, notes, performed_by, timestamp, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              product_name = VALUES(product_name),
              movement_type = VALUES(movement_type),
              quantity = VALUES(quantity),
              reference = VALUES(reference),
              notes = VALUES(notes),
              performed_by = VALUES(performed_by),
              timestamp = VALUES(timestamp)`,
          [
            movement.id,
            resolvedBusinessId,
            movement.product_id,
            movement.product_name,
            movement.movement_type,
            movement.quantity,
            movement.reference,
            movement.notes,
            movement.performed_by,
            toMySqlDateTime(movement.timestamp, new Date()),
            toMySqlDateTime(movement.created_at, new Date()),
          ],
        );
        stats.inventoryMovements += 1;
      }
    }

    if (Array.isArray(damageReports)) {
      for (const report of damageReports) {
        await connection.execute(
          `INSERT INTO damage_reports
            (id, business_id, product_id, product_name, quantity, damage_type, description, reported_by, reported_at, status, resolution_notes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              product_name = VALUES(product_name),
              quantity = VALUES(quantity),
              damage_type = VALUES(damage_type),
              description = VALUES(description),
              reported_by = VALUES(reported_by),
              reported_at = VALUES(reported_at),
              status = VALUES(status),
              resolution_notes = VALUES(resolution_notes)`,
          [
            report.id,
            resolvedBusinessId,
            report.product_id,
            report.product_name,
            report.quantity,
            report.damage_type,
            report.description,
            report.reported_by,
            toMySqlDateTime(report.reported_at, new Date()),
            report.status,
            report.resolution_notes,
            toMySqlDateTime(report.created_at, new Date()),
          ],
        );
        stats.damageReports += 1;
      }
    }

    await connection.commit();
    // The server evaluates tenant-scoped data only after it is committed. It
    // is deliberately fire-and-forget so an email provider issue can never
    // cause a successful POS/inventory sync to fail.
    void dispatchOwnerAlert(resolvedBusinessId).catch((error) => {
      console.error('SmartPlus owner email notification error:', error.message);
    });
    void recordOperationalEvent({
      businessId: resolvedBusinessId,
      eventType: 'sync_success',
      message: 'Business synchronization completed.',
      metadata: { collections: Object.keys(stats).filter((key) => stats[key] > 0) },
    });
    return res.json({ success: true, stats });
  } catch (error) {
    await connection.rollback();
    console.error('Sync /push error:', error);
    void recordOperationalEvent({
      businessId: resolvedBusinessId,
      eventType: 'sync_failed',
      severity: 'error',
      message: 'Business synchronization failed.',
      metadata: { error: String(error.message || 'Unknown synchronization error').slice(0, 200) },
    });
    return res.status(500).json({ success: false, message: 'Failed to push sync payload to backend.' });
  } finally {
    connection.release();
  }
});

router.get('/pull', async (req, res) => {
  const authenticated = await resolveAuthenticatedBusiness(req);
  if (!authenticated.businessId) {
    return res.status(authenticated.status).json({ success: false, message: authenticated.message });
  }
  const businessId = authenticated.businessId;
  const submittedBusinessId = req.query.businessId || req.query.business_id || req.headers['x-business-id'];
  if (submittedBusinessId && String(submittedBusinessId) !== String(businessId)) {
    return res.status(403).json({ success: false, message: 'Sync business does not match the signed-in owner.' });
  }
  try {
    const [
      users,
      customers,
      loyaltyLedger,
      cameras,
      cctvTimestamps,
      attendanceEntries,
      attendanceLeaves,
      attendanceSchedule,
      attendanceArchive,
      activityLogs,
      products,
      deletedProducts,
      suppliers,
      sales,
      saleItems,
      purchaseOrders,
      purchaseOrderItems,
      inventoryMovements,
      damageReports,
    ] = await Promise.all([
      query('SELECT * FROM users WHERE business_id = ?', [businessId]),
      query('SELECT * FROM customers WHERE business_id = ?', [businessId]),
      query(
        `SELECT l.*, c.customer_code, s.id AS sale_number
           FROM loyalty_ledger l
           INNER JOIN customers c
             ON c.id = l.customer_id AND c.business_id = l.business_id
           LEFT JOIN sales s
             ON s.id = l.sale_id AND s.business_id = l.business_id
          WHERE l.business_id = ?`,
        [businessId],
      ),
      query('SELECT * FROM cameras WHERE business_id = ?', [businessId]),
      query('SELECT * FROM cctv_timestamps WHERE business_id = ?', [businessId]),
      query('SELECT * FROM attendance_entries WHERE business_id = ?', [businessId]),
      query('SELECT * FROM attendance_leaves WHERE business_id = ?', [businessId]),
      query('SELECT * FROM attendance_schedule WHERE business_id = ?', [businessId]),
      query('SELECT * FROM attendance_archive WHERE business_id = ?', [businessId]),
      query('SELECT * FROM activity_logs WHERE business_id = ?', [businessId]),
      query('SELECT * FROM products WHERE business_id = ? AND is_deleted = 0', [businessId]),
      // Separate archived rows so older clients do not restore them as active.
      query('SELECT * FROM products WHERE business_id = ? AND is_deleted = 1', [businessId]),
      query('SELECT * FROM suppliers WHERE business_id = ?', [businessId]),
      query(
        `SELECT s.*, c.customer_code
           FROM sales s
           LEFT JOIN customers c
             ON c.id = s.customer_id AND c.business_id = s.business_id
          WHERE s.business_id = ?`,
        [businessId],
      ),
      query('SELECT * FROM sale_items WHERE business_id = ?', [businessId]),
      query('SELECT * FROM purchase_orders WHERE business_id = ?', [businessId]),
      query('SELECT * FROM purchase_order_items WHERE business_id = ?', [
        businessId,
      ]),
      query('SELECT * FROM inventory_movements WHERE business_id = ?', [businessId]),
      query('SELECT * FROM damage_reports WHERE business_id = ?', [businessId]),
    ]);

    return res.json({
      success: true,
      users,
      customers,
      loyaltyLedger,
      cameras,
      cctvTimestamps,
      attendanceEntries,
      attendanceLeaves,
      attendanceSchedule,
      attendanceArchive,
      activityLogs,
      products,
      deletedProducts,
      suppliers,
      sales,
      saleItems,
      purchaseOrders,
      purchaseOrderItems,
      inventoryMovements,
      damageReports,
    });
  } catch (error) {
    console.error('Sync /pull error:', error);
    return res.status(500).json({ success: false, message: 'Failed to pull sync payload from backend.' });
  }
});

module.exports = router;
