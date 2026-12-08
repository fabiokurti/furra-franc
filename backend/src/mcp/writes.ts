import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { ToolError } from './lib';

/**
 * Shared infrastructure for MCP write tools (Phase 2).
 *
 * Safety model:
 *  - Every write tool takes an optional `confirm` flag. Without `confirm: true`
 *    the tool computes and returns a PREVIEW of exactly what would change and
 *    mutates nothing. ChatGPT shows that preview to the user; only after the
 *    user agrees does it call again with `confirm: true` to apply.
 *  - Each applied change is written to the ChangeLog table IN THE SAME
 *    transaction as the mutation, with a before/after snapshot, so a change is
 *    never applied without an undo record. `revert_change` restores `before`.
 *  - Writes can be disabled entirely via MCP_ENABLE_WRITES=false (kill switch).
 */

export type Tx = Prisma.TransactionClient;

export const zConfirm = z
  .boolean()
  .nullable()
  .optional()
  .describe('Vendos true për ta aplikuar ndryshimin. Pa të kthehet vetëm një parapamje (asgjë nuk ndryshon).');

export function writesEnabled(): boolean {
  return process.env.MCP_ENABLE_WRITES !== 'false';
}

export function assertWritesEnabled(): void {
  if (!writesEnabled()) {
    throw new ToolError('WRITES_DISABLED', 'Modifikimet nëpërmjet MCP janë çaktivizuar.');
  }
}

export function isConfirmed(args: Record<string, unknown>): boolean {
  return args.confirm === true;
}

/** Standard preview payload returned when `confirm` is not true. */
export function preview(summary: string, details: Record<string, unknown> = {}) {
  return {
    preview: true,
    applied: false,
    summary,
    ...details,
    message: 'Parapamje — asgjë nuk u ndryshua. Konfirmo me përdoruesin, pastaj thirr sërish me confirm:true.',
  };
}

export interface ChangeInput {
  toolName: string;
  entityType: 'delivery' | 'delivery_bulk' | 'client' | 'product' | 'clientPrice';
  entityId?: string | null;
  action: 'create' | 'update' | 'bulk_update' | 'delete';
  summary: string;
  before?: unknown;
  after?: unknown;
}

/** Insert a ChangeLog row inside the given transaction. */
export async function recordChange(tx: Tx, c: ChangeInput) {
  return tx.changeLog.create({
    data: {
      toolName: c.toolName,
      entityType: c.entityType,
      entityId: c.entityId ?? null,
      action: c.action,
      summary: c.summary,
      before: (c.before as Prisma.InputJsonValue) ?? undefined,
      after: (c.after as Prisma.InputJsonValue) ?? undefined,
    },
  });
}

/** Resolve a product by id or (unique-ish) name. */
export async function resolveProduct(productId?: string | null, productName?: string | null) {
  if (productId) {
    const p = await prisma.product.findUnique({ where: { id: productId } });
    if (!p) throw new ToolError('PRODUCT_NOT_FOUND', 'Produkti nuk u gjet.');
    return p;
  }
  if (productName) {
    const matches = await prisma.product.findMany({
      where: { name: { contains: productName, mode: 'insensitive' } },
      take: 2,
    });
    if (!matches.length) throw new ToolError('PRODUCT_NOT_FOUND', `Produkti '${productName}' nuk u gjet.`);
    if (matches.length > 1) {
      throw new ToolError('PRODUCT_AMBIGUOUS', `Më shumë se një produkt përputhet me '${productName}'. Përdor product_id.`);
    }
    return matches[0];
  }
  throw new ToolError('PRODUCT_REQUIRED', 'Nevojitet product_id ose product_name.');
}

/** Resolve a STAFF user by id or name (used for client assignment). */
export async function resolveStaff(staffId?: string | null, staffName?: string | null) {
  if (staffId) {
    const u = await prisma.user.findFirst({ select: { id: true, name: true }, where: { id: staffId, role: 'STAFF' } });
    if (!u) throw new ToolError('STAFF_NOT_FOUND', 'Stafi nuk u gjet.');
    return u;
  }
  if (staffName) {
    const matches = await prisma.user.findMany({
      select: { id: true, name: true },
      where: { name: { contains: staffName, mode: 'insensitive' }, role: 'STAFF' },
      take: 2,
    });
    if (!matches.length) throw new ToolError('STAFF_NOT_FOUND', `Stafi '${staffName}' nuk u gjet.`);
    if (matches.length > 1) {
      throw new ToolError('STAFF_AMBIGUOUS', `Më shumë se një staf përputhet me '${staffName}'. Përdor staff_id.`);
    }
    return matches[0];
  }
  throw new ToolError('STAFF_REQUIRED', 'Nevojitet staff_id ose staff_name.');
}
