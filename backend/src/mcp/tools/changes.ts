import { z } from 'zod';
import type { ChangeLog } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { McpTool, ToolError, clampLimit, zNullableStr } from '../lib';
import { assertWritesEnabled, isConfirmed, preview, Tx, zConfirm } from '../writes';
import {
  DailyStockSnap,
  DeliverySnap,
  ReturnSnap,
  StaffSnap,
  deleteCreated,
  restoreDailyStock,
  restoreDelivery,
  restoreReturn,
  restoreStaff,
} from '../snapshots';

/** Entity types whose ChangeLog rows hold full-record snapshots. */
const SNAPSHOT_TYPES = new Set(['delivery_record', 'return_record', 'daily_stock', 'staff']);

const listChanges: McpTool = {
  name: 'list_changes',
  description:
    'Kthen historikun e ndryshimeve të bëra nëpërmjet MCP (më të rejat të parat), për rishikim ose për të gjetur një ndryshim për ta kthyer (revert).',
  inputSchema: {
    entity_type: zNullableStr,
    include_reverted: z.boolean().nullable().optional().describe('Përfshi edhe ndryshimet e kthyera tashmë (parazgjedhje: true)'),
    limit: z.number().int().nullable().optional(),
  },
  async handler(args) {
    const limit = clampLimit(args.limit as number | null, 50, 200);
    const includeReverted = args.include_reverted !== false;
    const where: Record<string, unknown> = {};
    if (typeof args.entity_type === 'string') where.entityType = args.entity_type;
    if (!includeReverted) where.reverted = false;

    const rows = await prisma.changeLog.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: limit,
    });

    return {
      changes: rows.map((r) => ({
        change_id: r.id,
        timestamp: r.timestamp.toISOString(),
        tool: r.toolName,
        entity_type: r.entityType,
        entity_id: r.entityId,
        action: r.action,
        summary: r.summary,
        reverted: r.reverted,
      })),
    };
  },
};

/** Restore the `before` snapshot of a change. Runs inside a transaction. */
async function applyRevert(tx: Tx, change: ChangeLog): Promise<void> {
  const before = change.before as unknown;

  // Full-snapshot entities: a null `before` means the change was a create.
  if (SNAPSHOT_TYPES.has(change.entityType)) {
    if (before === null || before === undefined) {
      await deleteCreated(tx, change.entityType, change.entityId!);
      return;
    }
    switch (change.entityType) {
      case 'delivery_record':
        return restoreDelivery(tx, before as DeliverySnap);
      case 'return_record':
        return restoreReturn(tx, before as ReturnSnap);
      case 'daily_stock':
        return restoreDailyStock(tx, before as DailyStockSnap);
      case 'staff':
        return restoreStaff(tx, before as StaffSnap);
    }
  }

  switch (change.entityType) {
    case 'delivery': {
      const b = before as { isPaid: boolean; paidAt: string | null };
      await tx.delivery.update({
        where: { id: change.entityId! },
        data: { isPaid: b.isPaid, paidAt: b.paidAt ? new Date(b.paidAt) : null },
      });
      break;
    }
    case 'delivery_bulk': {
      const list = before as { id: string; isPaid: boolean; paidAt: string | null }[];
      for (const b of list) {
        await tx.delivery.update({
          where: { id: b.id },
          data: { isPaid: b.isPaid, paidAt: b.paidAt ? new Date(b.paidAt) : null },
        });
      }
      break;
    }
    case 'client': {
      if (change.action === 'create') {
        // Reverting a creation = soft-deactivate (deliveries may already reference it).
        await tx.client.update({ where: { id: change.entityId! }, data: { isActive: false } });
      } else {
        const b = before as {
          name: string;
          phone: string | null;
          address: string | null;
          notes: string | null;
          isActive: boolean;
          staffId: string;
        };
        await tx.client.update({
          where: { id: change.entityId! },
          data: {
            name: b.name,
            phone: b.phone,
            address: b.address,
            notes: b.notes,
            isActive: b.isActive,
            staffId: b.staffId,
          },
        });
      }
      break;
    }
    case 'product': {
      const b = before as {
        name: string;
        price: number;
        stock: number;
        category: string;
        isActive: boolean;
        showInDelivery: boolean;
      };
      await tx.product.update({
        where: { id: change.entityId! },
        data: {
          name: b.name,
          price: b.price,
          stock: b.stock,
          category: b.category,
          isActive: b.isActive,
          showInDelivery: b.showInDelivery,
        },
      });
      break;
    }
    case 'clientPrice': {
      const b = before as { existed: boolean; clientId: string; productId: string; price?: number };
      const key = { clientId_productId: { clientId: b.clientId, productId: b.productId } };
      if (b.existed) {
        await tx.clientProductPrice.update({ where: key, data: { price: b.price! } });
      } else {
        await tx.clientProductPrice.deleteMany({ where: { clientId: b.clientId, productId: b.productId } });
      }
      break;
    }
    default:
      throw new ToolError('REVERT_UNSUPPORTED', `Kthimi nuk mbështetet për '${change.entityType}'.`);
  }
}

const revertChange: McpTool = {
  name: 'revert_change',
  description:
    'Kthen mbrapsht (anulon) një ndryshim të bërë më parë nëpërmjet MCP, duke përdorur change_id nga list_changes. Rikthen gjendjen e mëparshme. Pa confirm:true kthen parapamje.',
  inputSchema: {
    change_id: z.string(),
    force: z
      .boolean()
      .nullable()
      .optional()
      .describe('true = kthe edhe nëse ka ndryshime më të reja në të njëjtin rekord (ato do të mbishkruhen)'),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const changeId = args.change_id as string;
    const change = await prisma.changeLog.findUnique({ where: { id: changeId } });
    if (!change) throw new ToolError('CHANGE_NOT_FOUND', 'Ndryshimi nuk u gjet.');
    if (change.reverted) throw new ToolError('ALREADY_REVERTED', 'Ky ndryshim është kthyer tashmë.');
    if (change.action === 'create' && change.entityType !== 'client' && !SNAPSHOT_TYPES.has(change.entityType)) {
      throw new ToolError('REVERT_UNSUPPORTED', 'Kthimi i këtij krijimi nuk mbështetet automatikisht.');
    }

    // Reverting an old change restores an old snapshot; refuse if newer,
    // still-active changes touched the same record, unless explicitly forced.
    const newer = change.entityId
      ? await prisma.changeLog.findMany({
          where: { entityId: change.entityId, reverted: false, timestamp: { gt: change.timestamp } },
          orderBy: { timestamp: 'asc' },
          select: { id: true, summary: true },
        })
      : [];
    if (newer.length > 0 && args.force !== true) {
      throw new ToolError(
        'NEWER_CHANGES_EXIST',
        `Ka ${newer.length} ndryshim(e) më të reja në të njëjtin rekord (p.sh. "${newer[0].summary}"). ` +
          'Ktheji ato fillimisht (nga më i riu), ose përdor force:true për t\'i mbishkruar.',
      );
    }

    const summary = `KTHIM: ${change.summary}`;
    if (!isConfirmed(args)) {
      return preview(summary, {
        change_id: change.id,
        original: change.summary,
        ...(newer.length ? { warning: `Do mbishkruhen ${newer.length} ndryshime më të reja.` } : {}),
      });
    }

    await prisma.$transaction(async (tx) => {
      await applyRevert(tx, change);
      await tx.changeLog.update({
        where: { id: change.id },
        data: { reverted: true, revertedAt: new Date() },
      });
    });

    return { applied: true, change_id: change.id, summary };
  },
};

export const changeTools: McpTool[] = [listChanges, revertChange];
