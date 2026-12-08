import { ToolError } from './lib';
import type { Tx } from './writes';

/**
 * Full-record snapshots used by the Phase 3 write tools. A ChangeLog row stores
 * `before` = snapshot prior to the change (null for a create). Reverting:
 *  - before === null  -> the change was a create -> delete the record
 *  - otherwise        -> restore the snapshot (re-creating the record with the
 *                        same id if it was deleted)
 * Dates are stored as ISO strings inside the JSON.
 */

export interface DeliverySnap {
  id: string;
  status: 'PENDING' | 'COMPLETED' | 'CANCELLED';
  isPaid: boolean;
  paidAt: string | null;
  notes: string | null;
  deliveryDate: string;
  clientId: string;
  staffId: string;
  items: { productId: string; quantity: number; returnedQuantity: number }[];
}

export interface ReturnSnap {
  id: string;
  status: 'PENDING' | 'COMPLETED' | 'CANCELLED';
  isPaid: boolean;
  notes: string | null;
  returnDate: string;
  clientId: string;
  staffId: string;
  items: { productId: string; quantity: number }[];
}

export interface DailyStockSnap {
  id: string;
  date: string; // YYYY-MM-DD
  status: 'OPEN' | 'CLOSED';
  items: { productId: string; quantity: number }[];
}

/** Password hashes are deliberately never snapshotted. */
export interface StaffSnap {
  id: string;
  name: string;
  email: string;
}

// ---------- snapshot ----------

export async function snapDelivery(tx: Tx, id: string): Promise<DeliverySnap | null> {
  const d = await tx.delivery.findUnique({ where: { id }, include: { items: true } });
  if (!d) return null;
  return {
    id: d.id,
    status: d.status,
    isPaid: d.isPaid,
    paidAt: d.paidAt ? d.paidAt.toISOString() : null,
    notes: d.notes,
    deliveryDate: d.deliveryDate.toISOString(),
    clientId: d.clientId,
    staffId: d.staffId,
    items: d.items.map((i) => ({ productId: i.productId, quantity: i.quantity, returnedQuantity: i.returnedQuantity })),
  };
}

export async function snapReturn(tx: Tx, id: string): Promise<ReturnSnap | null> {
  const r = await tx.return.findUnique({ where: { id }, include: { items: true } });
  if (!r) return null;
  return {
    id: r.id,
    status: r.status,
    isPaid: r.isPaid,
    notes: r.notes,
    returnDate: r.returnDate.toISOString(),
    clientId: r.clientId,
    staffId: r.staffId,
    items: r.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
  };
}

export async function snapDailyStock(tx: Tx, id: string): Promise<DailyStockSnap | null> {
  const s = await tx.dailyStock.findUnique({ where: { id }, include: { items: true } });
  if (!s) return null;
  return {
    id: s.id,
    date: s.date.toISOString().slice(0, 10),
    status: s.status,
    items: s.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
  };
}

export async function snapStaff(tx: Tx, id: string): Promise<StaffSnap | null> {
  const u = await tx.user.findUnique({ where: { id }, select: { id: true, name: true, email: true } });
  return u ?? null;
}

// ---------- restore ----------

export async function restoreDelivery(tx: Tx, s: DeliverySnap): Promise<void> {
  const fields = {
    status: s.status,
    isPaid: s.isPaid,
    paidAt: s.paidAt ? new Date(s.paidAt) : null,
    notes: s.notes,
    deliveryDate: new Date(s.deliveryDate),
    clientId: s.clientId,
    staffId: s.staffId,
  };
  const exists = await tx.delivery.findUnique({ where: { id: s.id }, select: { id: true } });
  if (exists) {
    await tx.deliveryItem.deleteMany({ where: { deliveryId: s.id } });
    await tx.delivery.update({ where: { id: s.id }, data: { ...fields, items: { create: s.items } } });
  } else {
    await tx.delivery.create({ data: { id: s.id, ...fields, items: { create: s.items } } });
  }
}

export async function restoreReturn(tx: Tx, s: ReturnSnap): Promise<void> {
  const fields = {
    status: s.status,
    isPaid: s.isPaid,
    notes: s.notes,
    returnDate: new Date(s.returnDate),
    clientId: s.clientId,
    staffId: s.staffId,
  };
  const exists = await tx.return.findUnique({ where: { id: s.id }, select: { id: true } });
  if (exists) {
    await tx.returnItem.deleteMany({ where: { returnId: s.id } });
    await tx.return.update({ where: { id: s.id }, data: { ...fields, items: { create: s.items } } });
  } else {
    await tx.return.create({ data: { id: s.id, ...fields, items: { create: s.items } } });
  }
}

export async function restoreDailyStock(tx: Tx, s: DailyStockSnap): Promise<void> {
  const exists = await tx.dailyStock.findUnique({ where: { id: s.id }, select: { id: true } });
  if (exists) {
    await tx.dailyStockItem.deleteMany({ where: { dailyStockId: s.id } });
    await tx.dailyStock.update({ where: { id: s.id }, data: { status: s.status, items: { create: s.items } } });
  } else {
    const clash = await tx.dailyStock.findUnique({ where: { date: new Date(`${s.date}T00:00:00Z`) } });
    if (clash) {
      throw new ToolError('REVERT_CONFLICT', `Ekziston tashmë një prodhim tjetër për ${s.date}; fshije atë fillimisht.`);
    }
    await tx.dailyStock.create({
      data: { id: s.id, date: new Date(`${s.date}T00:00:00Z`), status: s.status, items: { create: s.items } },
    });
  }
}

export async function restoreStaff(tx: Tx, s: StaffSnap): Promise<void> {
  const clash = await tx.user.findFirst({ where: { email: s.email, NOT: { id: s.id } }, select: { id: true } });
  if (clash) throw new ToolError('REVERT_CONFLICT', `Email-i '${s.email}' përdoret tashmë nga një përdorues tjetër.`);
  await tx.user.update({ where: { id: s.id }, data: { name: s.name, email: s.email } });
}

// ---------- delete (revert of a create) ----------

export async function deleteCreated(tx: Tx, entityType: string, id: string): Promise<void> {
  switch (entityType) {
    case 'delivery_record':
      await tx.delivery.deleteMany({ where: { id } });
      return;
    case 'return_record':
      await tx.return.deleteMany({ where: { id } });
      return;
    case 'daily_stock':
      await tx.dailyStock.deleteMany({ where: { id } });
      return;
    case 'staff': {
      const [clients, deliveries, returns, orders, shopSales, shopProducts] = await Promise.all([
        tx.client.count({ where: { staffId: id } }),
        tx.delivery.count({ where: { staffId: id } }),
        tx.return.count({ where: { staffId: id } }),
        tx.order.count({ where: { userId: id } }),
        tx.shopSale.count({ where: { userId: id } }),
        tx.shopProduct.count({ where: { userId: id } }),
      ]);
      if (clients + deliveries + returns + orders + shopSales + shopProducts > 0) {
        throw new ToolError(
          'REVERT_CONFLICT',
          'Stafi ka tashmë klientë/dërgesa/kthime të lidhura; nuk mund të fshihet automatikisht.',
        );
      }
      await tx.user.deleteMany({ where: { id } });
      return;
    }
    default:
      throw new ToolError('REVERT_UNSUPPORTED', `Kthimi i krijimit nuk mbështetet për '${entityType}'.`);
  }
}
