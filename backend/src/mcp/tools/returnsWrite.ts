import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { McpTool, ToolError, resolveClient, resolveDriver, zNullableStr } from '../lib';
import {
  ItemArg,
  ResolvedItem,
  assertWritesEnabled,
  isConfirmed,
  itemsText,
  parseWhen,
  preview,
  recordChange,
  resolveItems,
  zConfirm,
  zItem,
} from '../writes';
import { snapReturn } from '../snapshots';

const zStatus = z.enum(['PENDING', 'COMPLETED', 'CANCELLED']);

const createReturn: McpTool = {
  name: 'create_return',
  description:
    'Regjistro një kthim (mall i kthyer nga klienti), i marrë nga një shofer. Artikujt: product_id/product_name + quantity. Statusi parazgjedhur COMPLETED. Pa confirm:true kthen parapamje.',
  inputSchema: {
    client_id: zNullableStr,
    client_name: zNullableStr,
    driver_id: zNullableStr,
    driver_name: zNullableStr,
    items: z.array(zItem).min(1),
    return_date: zNullableStr.describe('YYYY-MM-DD ose datë-orë ISO; parazgjedhje: tani'),
    notes: zNullableStr,
    status: zStatus.nullable().optional(),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const client = await resolveClient(args.client_id as string | null, args.client_name as string | null);
    const driver = await resolveDriver(args.driver_id as string | null, args.driver_name as string | null);
    const items = await resolveItems(args.items as ItemArg[], { requireActive: true });
    const when = parseWhen(args.return_date, 'return_date');
    const status = (args.status as z.infer<typeof zStatus> | null) ?? 'COMPLETED';

    const summary = `Kthim i ri: ${client.name} (shofer ${driver.name}) — ${itemsText(items)}, ${status}`;
    if (!isConfirmed(args)) {
      return preview(summary, { client: client.name, driver: driver.name, return_date: when.toISOString(), status });
    }

    const change = await prisma.$transaction(async (tx) => {
      const created = await tx.return.create({
        data: {
          clientId: client.id,
          staffId: driver.id,
          notes: (args.notes as string | null) ?? null,
          returnDate: when,
          status,
          items: { create: items.map((i) => ({ productId: i.productId, quantity: i.quantity })) },
        },
      });
      const after = await snapReturn(tx, created.id);
      const log = await recordChange(tx, {
        toolName: 'create_return',
        entityType: 'return_record',
        entityId: created.id,
        action: 'create',
        summary,
        before: null,
        after,
      });
      return { id: created.id, log };
    });

    return { applied: true, change_id: change.log.id, return_id: change.id, summary };
  },
};

const updateReturn: McpTool = {
  name: 'update_return',
  description:
    'Modifiko një kthim ekzistues: artikujt (zëvendësohen të gjithë), shënimet, statusin, datën, ose shënimin e paguar. Vetëm fushat e dhëna ndryshojnë. Pa confirm:true kthen parapamje.',
  inputSchema: {
    return_id: z.string(),
    items: z.array(zItem).nullable().optional(),
    notes: zNullableStr,
    status: zStatus.nullable().optional(),
    return_date: zNullableStr,
    paid: z.boolean().nullable().optional(),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const existing = await prisma.return.findUnique({
      where: { id: args.return_id as string },
      include: { client: { select: { name: true } }, items: { include: { product: { select: { name: true } } } } },
    });
    if (!existing) throw new ToolError('RETURN_NOT_FOUND', 'Kthimi nuk u gjet.');

    const data: Record<string, unknown> = {};
    const changes: string[] = [];
    let newItems: ResolvedItem[] | null = null;

    if (Array.isArray(args.items) && args.items.length > 0) {
      newItems = await resolveItems(args.items as ItemArg[]);
      changes.push(`artikujt → ${itemsText(newItems)}`);
    }
    if (typeof args.notes === 'string') {
      data.notes = args.notes;
      changes.push('shënimet');
    }
    if (typeof args.status === 'string') {
      data.status = args.status;
      changes.push(`statusi → ${args.status}`);
    }
    if (typeof args.return_date === 'string' && args.return_date) {
      data.returnDate = parseWhen(args.return_date, 'return_date');
      changes.push(`data → ${(data.returnDate as Date).toISOString()}`);
    }
    if (typeof args.paid === 'boolean') {
      data.isPaid = args.paid;
      changes.push(args.paid ? 'e paguar' : 'e papaguar');
    }
    if (changes.length === 0) throw new ToolError('NO_CHANGES', 'Nuk u dha asnjë fushë për të ndryshuar.');

    const summary = `Modifiko kthimin e ${existing.client.name} (${existing.returnDate.toISOString().slice(0, 10)}): ${changes.join('; ')}`;
    if (!isConfirmed(args)) {
      return preview(summary, {
        return_id: existing.id,
        current_items: itemsText(existing.items.map((i) => ({ productName: i.product.name, quantity: i.quantity }))),
      });
    }

    const change = await prisma.$transaction(async (tx) => {
      const before = await snapReturn(tx, existing.id);
      if (newItems) {
        await tx.returnItem.deleteMany({ where: { returnId: existing.id } });
        data.items = { create: newItems.map((i) => ({ productId: i.productId, quantity: i.quantity })) };
      }
      await tx.return.update({ where: { id: existing.id }, data });
      const after = await snapReturn(tx, existing.id);
      return recordChange(tx, {
        toolName: 'update_return',
        entityType: 'return_record',
        entityId: existing.id,
        action: 'update',
        summary,
        before,
        after,
      });
    });

    return { applied: true, change_id: change.id, return_id: existing.id, summary };
  },
};

const deleteReturn: McpTool = {
  name: 'delete_return',
  description:
    'Fshi një kthim. Ruhet kopje e plotë në historik, ndaj mund të rikthehet me revert_change. Pa confirm:true kthen parapamje.',
  inputSchema: {
    return_id: z.string(),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const r = await prisma.return.findUnique({
      where: { id: args.return_id as string },
      include: { client: { select: { name: true } }, items: { include: { product: { select: { name: true } } } } },
    });
    if (!r) throw new ToolError('RETURN_NOT_FOUND', 'Kthimi nuk u gjet.');

    const summary = `Fshi kthimin e ${r.client.name} (${r.returnDate.toISOString().slice(0, 10)}): ${itemsText(
      r.items.map((i) => ({ productName: i.product.name, quantity: i.quantity })),
    )}`;
    if (!isConfirmed(args)) return preview(summary, { return_id: r.id });

    const change = await prisma.$transaction(async (tx) => {
      const before = await snapReturn(tx, r.id);
      await tx.return.delete({ where: { id: r.id } });
      return recordChange(tx, {
        toolName: 'delete_return',
        entityType: 'return_record',
        entityId: r.id,
        action: 'delete',
        summary,
        before,
        after: null,
      });
    });

    return { applied: true, change_id: change.id, summary };
  },
};

export const returnWriteTools: McpTool[] = [createReturn, updateReturn, deleteReturn];
