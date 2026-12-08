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
  entityType:
    | 'delivery'
    | 'delivery_bulk'
    | 'client'
    | 'product'
    | 'clientPrice'
    | 'delivery_record'
    | 'return_record'
    | 'daily_stock'
    | 'staff';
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

/** Line item as accepted by the delivery/return/prodhimi write tools. */
export const zItem = z.object({
  product_id: z.string().nullable().optional(),
  product_name: z.string().nullable().optional(),
  quantity: z.number().int().min(0),
  returned_quantity: z.number().int().min(0).nullable().optional(),
});
export type ItemArg = z.infer<typeof zItem>;

export interface ResolvedItem {
  productId: string;
  productName: string;
  quantity: number;
  returnedQuantity: number;
}

/**
 * Resolve product references in a list of items. Rejects duplicates and
 * (when requireActive) inactive products, mirroring the REST controllers.
 */
export async function resolveItems(
  items: ItemArg[] | undefined,
  opts: { requireActive?: boolean; allowZero?: boolean } = {},
): Promise<ResolvedItem[]> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ToolError('ITEMS_REQUIRED', 'Duhet të paktën një artikull.');
  }
  const out: ResolvedItem[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const p = await resolveProduct(it.product_id ?? null, it.product_name ?? null);
    if (opts.requireActive && !p.isActive) {
      throw new ToolError('PRODUCT_INACTIVE', `Produkti '${p.name}' është joaktiv.`);
    }
    if (seen.has(p.id)) throw new ToolError('DUPLICATE_ITEM', `Produkti '${p.name}' është përsëritur.`);
    seen.add(p.id);
    if (!opts.allowZero && it.quantity <= 0) {
      throw new ToolError('INVALID_QUANTITY', `Sasia për '${p.name}' duhet të jetë > 0.`);
    }
    const returned = it.returned_quantity ?? 0;
    if (returned > it.quantity) {
      throw new ToolError('INVALID_QUANTITY', `Sasia e kthyer për '${p.name}' s'mund të jetë më e madhe se sasia.`);
    }
    out.push({ productId: p.id, productName: p.name, quantity: it.quantity, returnedQuantity: returned });
  }
  return out;
}

/** "Bukë ×20, Simite ×10" — compact text for previews/summaries. */
export function itemsText(items: { productName: string; quantity: number; returnedQuantity?: number }[]): string {
  return items
    .map((i) => `${i.productName} ×${i.quantity}${i.returnedQuantity ? ` (kthyer ${i.returnedQuantity})` : ''}`)
    .join(', ');
}

/**
 * Parse a delivery/return timestamp. Accepts YYYY-MM-DD (kept on that day, at
 * the current time of day) or a full ISO datetime. Defaults to now.
 */
export function parseWhen(value: unknown, field: string): Date {
  if (value === undefined || value === null || value === '') return new Date();
  if (typeof value !== 'string') throw new ToolError('INVALID_DATE', `Fusha '${field}' është e pavlefshme.`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    const now = new Date();
    const dt = new Date(y, m - 1, d, now.getHours(), now.getMinutes(), now.getSeconds());
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
      throw new ToolError('INVALID_DATE', `Data '${value}' nuk është e vlefshme.`);
    }
    return dt;
  }
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) throw new ToolError('INVALID_DATE', `Data '${value}' nuk është e vlefshme.`);
  return dt;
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
