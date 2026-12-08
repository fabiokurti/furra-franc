import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { prodhimiToday, stockDateISO } from '../../lib/prodhimiDay';
import { McpTool, ToolError, parseDay, zNullableStr } from '../lib';
import {
  ItemArg,
  assertWritesEnabled,
  isConfirmed,
  itemsText,
  preview,
  recordChange,
  resolveItems,
  resolveProduct,
  zConfirm,
  zItem,
} from '../writes';
import { snapDailyStock } from '../snapshots';

/**
 * Prodhimi (DailyStock) write tools. Dates are the UTC-midnight business-day
 * label. When `date` is omitted the current prodhimi day is used, which flips
 * at 16:00 Albania time (see lib/prodhimiDay.ts).
 */

const zStockDate = zNullableStr.describe('Data e prodhimit YYYY-MM-DD; parazgjedhje: dita aktuale e prodhimit (ndryshon në 16:00)');

function stockDate(value: unknown): Date {
  if (typeof value === 'string' && value) {
    parseDay(value, 'date'); // validates format and calendar date
    return new Date(`${value}T00:00:00Z`);
  }
  return prodhimiToday();
}

async function loadEntry(date: Date) {
  return prisma.dailyStock.findUnique({
    where: { date },
    include: { items: { include: { product: { select: { name: true } } } } },
  });
}

function entryItemsText(entry: NonNullable<Awaited<ReturnType<typeof loadEntry>>>) {
  return itemsText(entry.items.map((i) => ({ productName: i.product.name, quantity: i.quantity }))) || '(bosh)';
}

const openDailyStock: McpTool = {
  name: 'open_daily_stock',
  description:
    'Hap prodhimin ditor për një datë me sasitë e prodhuara për çdo produkt. Gabim nëse prodhimi për atë datë ekziston tashmë (përdor set_daily_stock_item). Pa confirm:true kthen parapamje.',
  inputSchema: {
    date: zStockDate,
    items: z.array(zItem).min(1),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const date = stockDate(args.date);
    const iso = stockDateISO(date);
    if (await loadEntry(date)) {
      throw new ToolError('STOCK_EXISTS', `Prodhimi për ${iso} është hapur tashmë. Përdor set_daily_stock_item.`);
    }
    const items = await resolveItems(args.items as ItemArg[], { requireActive: true });
    const summary = `Hap prodhimin për ${iso}: ${itemsText(items)}`;
    if (!isConfirmed(args)) return preview(summary, { date: iso });

    const change = await prisma.$transaction(async (tx) => {
      const created = await tx.dailyStock.create({
        data: { date, items: { create: items.map((i) => ({ productId: i.productId, quantity: i.quantity })) } },
      });
      const after = await snapDailyStock(tx, created.id);
      return recordChange(tx, {
        toolName: 'open_daily_stock',
        entityType: 'daily_stock',
        entityId: created.id,
        action: 'create',
        summary,
        before: null,
        after,
      });
    });
    return { applied: true, change_id: change.id, date: iso, summary };
  },
};

const setDailyStockItem: McpTool = {
  name: 'set_daily_stock_item',
  description:
    'Vendos (korrigjo) sasinë e prodhuar të një produkti në prodhimin e një date. Sasia 0 e heq produktin. Prodhimi duhet të jetë i hapur (OPEN). Pa confirm:true kthen parapamje.',
  inputSchema: {
    date: zStockDate,
    product_id: zNullableStr,
    product_name: zNullableStr,
    quantity: z.number().int().min(0),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const date = stockDate(args.date);
    const iso = stockDateISO(date);
    const entry = await loadEntry(date);
    if (!entry) throw new ToolError('STOCK_NOT_FOUND', `Nuk ka prodhim për ${iso}. Hape me open_daily_stock.`);
    if (entry.status === 'CLOSED') {
      throw new ToolError('STOCK_CLOSED', `Prodhimi për ${iso} është i mbyllur. Rihape me set_daily_stock_status.`);
    }
    const product = await resolveProduct(args.product_id as string | null, args.product_name as string | null);
    const quantity = args.quantity as number;
    const current = entry.items.find((i) => i.productId === product.id);
    if ((current?.quantity ?? 0) === quantity) {
      return { applied: false, noop: true, summary: `'${product.name}' është tashmë ${quantity} për ${iso}.` };
    }

    const summary = `Prodhimi ${iso}: '${product.name}' ${current?.quantity ?? 0} → ${quantity}${quantity === 0 ? ' (hiqet)' : ''}`;
    if (!isConfirmed(args)) return preview(summary, { date: iso, current_items: entryItemsText(entry) });

    const change = await prisma.$transaction(async (tx) => {
      const before = await snapDailyStock(tx, entry.id);
      if (quantity === 0) {
        await tx.dailyStockItem.deleteMany({ where: { dailyStockId: entry.id, productId: product.id } });
      } else {
        await tx.dailyStockItem.upsert({
          where: { dailyStockId_productId: { dailyStockId: entry.id, productId: product.id } },
          create: { dailyStockId: entry.id, productId: product.id, quantity },
          update: { quantity },
        });
      }
      const after = await snapDailyStock(tx, entry.id);
      return recordChange(tx, {
        toolName: 'set_daily_stock_item',
        entityType: 'daily_stock',
        entityId: entry.id,
        action: 'update',
        summary,
        before,
        after,
      });
    });
    return { applied: true, change_id: change.id, date: iso, summary };
  },
};

const setDailyStockStatus: McpTool = {
  name: 'set_daily_stock_status',
  description: 'Mbyll (CLOSED) ose rihap (OPEN) prodhimin e një date. Pa confirm:true kthen parapamje.',
  inputSchema: {
    date: zStockDate,
    status: z.enum(['OPEN', 'CLOSED']),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const date = stockDate(args.date);
    const iso = stockDateISO(date);
    const entry = await loadEntry(date);
    if (!entry) throw new ToolError('STOCK_NOT_FOUND', `Nuk ka prodhim për ${iso}.`);
    const status = args.status as 'OPEN' | 'CLOSED';
    if (entry.status === status) {
      return { applied: false, noop: true, summary: `Prodhimi për ${iso} është tashmë ${status}.` };
    }

    const summary = `Prodhimi ${iso}: ${entry.status} → ${status}`;
    if (!isConfirmed(args)) return preview(summary, { date: iso });

    const change = await prisma.$transaction(async (tx) => {
      const before = await snapDailyStock(tx, entry.id);
      await tx.dailyStock.update({ where: { id: entry.id }, data: { status } });
      const after = await snapDailyStock(tx, entry.id);
      return recordChange(tx, {
        toolName: 'set_daily_stock_status',
        entityType: 'daily_stock',
        entityId: entry.id,
        action: 'update',
        summary,
        before,
        after,
      });
    });
    return { applied: true, change_id: change.id, date: iso, summary };
  },
};

const deleteDailyStock: McpTool = {
  name: 'delete_daily_stock',
  description:
    'Fshi tërë prodhimin e një date. Ruhet kopje e plotë në historik, ndaj mund të rikthehet me revert_change. Pa confirm:true kthen parapamje.',
  inputSchema: {
    date: zStockDate,
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const date = stockDate(args.date);
    const iso = stockDateISO(date);
    const entry = await loadEntry(date);
    if (!entry) throw new ToolError('STOCK_NOT_FOUND', `Nuk ka prodhim për ${iso}.`);

    const summary = `Fshi prodhimin e ${iso} (${entry.status}): ${entryItemsText(entry)}`;
    if (!isConfirmed(args)) return preview(summary, { date: iso });

    const change = await prisma.$transaction(async (tx) => {
      const before = await snapDailyStock(tx, entry.id);
      await tx.dailyStock.delete({ where: { id: entry.id } });
      return recordChange(tx, {
        toolName: 'delete_daily_stock',
        entityType: 'daily_stock',
        entityId: entry.id,
        action: 'delete',
        summary,
        before,
        after: null,
      });
    });
    return { applied: true, change_id: change.id, date: iso, summary };
  },
};

export const dailyStockWriteTools: McpTool[] = [openDailyStock, setDailyStockItem, setDailyStockStatus, deleteDailyStock];
