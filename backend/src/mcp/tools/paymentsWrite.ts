import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import {
  CURRENCY,
  McpTool,
  ToolError,
  buildPriceMap,
  deliveryRevenue,
  deliveryWithItems,
  rangeFilter,
  resolveClient,
  resolveDriver,
  round2,
  zDate,
  zNullableStr,
} from '../lib';
import { assertWritesEnabled, isConfirmed, preview, recordChange, zConfirm } from '../writes';

/**
 * Payments map onto the Delivery.isPaid flag (there is no separate ledger — see
 * lib.ts). Marking a delivery paid sets paidAt=now; unpaid clears it.
 */

const setDeliveryPaid: McpTool = {
  name: 'set_delivery_paid',
  description:
    'Shëno një dërgesë të vetme si të paguar ose të papaguar. Pa confirm:true kthen vetëm parapamje; me confirm:true e aplikon.',
  inputSchema: {
    delivery_id: z.string().describe('ID e dërgesës'),
    paid: z.boolean().describe('true = e paguar, false = e papaguar'),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const deliveryId = args.delivery_id as string;
    const paid = args.paid as boolean;

    const d = await prisma.delivery.findUnique({ where: { id: deliveryId }, include: deliveryWithItems });
    if (!d) throw new ToolError('DELIVERY_NOT_FOUND', 'Dërgesa nuk u gjet.');

    const priceMap = await buildPriceMap([d.clientId]);
    const amount = round2(deliveryRevenue(d, priceMap));
    const summary = `Dërgesa e ${d.client?.name ?? '—'} (${amount} ${CURRENCY}) → ${paid ? 'E PAGUAR' : 'E PAPAGUAR'}`;

    if (d.isPaid === paid) {
      return { applied: false, noop: true, summary: `Dërgesa është tashmë ${paid ? 'e paguar' : 'e papaguar'}.` };
    }
    if (!isConfirmed(args)) {
      return preview(summary, {
        delivery_id: d.id,
        client: d.client?.name ?? null,
        amount,
        currency: CURRENCY,
        from: d.isPaid ? 'e paguar' : 'e papaguar',
        to: paid ? 'e paguar' : 'e papaguar',
      });
    }

    const before = { isPaid: d.isPaid, paidAt: d.paidAt };
    const change = await prisma.$transaction(async (tx) => {
      await tx.delivery.update({
        where: { id: d.id },
        data: { isPaid: paid, paidAt: paid ? new Date() : null },
      });
      return recordChange(tx, {
        toolName: 'set_delivery_paid',
        entityType: 'delivery',
        entityId: d.id,
        action: 'update',
        summary,
        before,
        after: { isPaid: paid },
      });
    });

    return { applied: true, change_id: change.id, summary, amount, currency: CURRENCY };
  },
};

/** Shared engine for bulk paid/unpaid changes. */
async function execBulkPaid(opts: {
  toolName: string;
  where: Prisma.DeliveryWhereInput;
  paid: boolean;
  label: string;
  confirm: boolean;
}) {
  const targets = await prisma.delivery.findMany({
    where: { ...opts.where, status: 'COMPLETED', isPaid: !opts.paid },
    include: deliveryWithItems,
  });

  if (targets.length === 0) {
    return { applied: false, noop: true, count: 0, summary: `Nuk ka dërgesa për të ndryshuar (${opts.label}).` };
  }

  const priceMap = await buildPriceMap(targets.map((d) => d.clientId));
  const total = round2(targets.reduce((s, d) => s + deliveryRevenue(d, priceMap), 0));
  const summary = `${targets.length} dërgesa (${total} ${CURRENCY}) → ${opts.paid ? 'TË PAGUARA' : 'TË PAPAGUARA'} — ${opts.label}`;

  if (!opts.confirm) {
    return preview(summary, {
      count: targets.length,
      total,
      currency: CURRENCY,
      sample: targets.slice(0, 20).map((d) => ({ delivery_id: d.id, client: d.client?.name ?? null })),
    });
  }

  const before = targets.map((d) => ({ id: d.id, isPaid: d.isPaid, paidAt: d.paidAt }));
  const now = new Date();
  const change = await prisma.$transaction(async (tx) => {
    await tx.delivery.updateMany({
      where: { id: { in: targets.map((d) => d.id) } },
      data: { isPaid: opts.paid, paidAt: opts.paid ? now : null },
    });
    return recordChange(tx, {
      toolName: opts.toolName,
      entityType: 'delivery_bulk',
      entityId: null,
      action: 'bulk_update',
      summary,
      before,
      after: { isPaid: opts.paid, count: targets.length },
    });
  });

  return { applied: true, change_id: change.id, count: targets.length, total, currency: CURRENCY, summary };
}

const bulkMarkPaid: McpTool = {
  name: 'bulk_mark_paid',
  description:
    'Shëno në grup dërgesat si të paguara (ose të papaguara) brenda një periudhe, me filtra opsionalë sipas klientit dhe/ose shoferit. Pa confirm:true kthen parapamje me numrin dhe shumën totale.',
  inputSchema: {
    date_from: zDate,
    date_to: zDate,
    client_id: zNullableStr,
    client_name: zNullableStr,
    driver_id: zNullableStr,
    driver_name: zNullableStr,
    paid: z.boolean().nullable().optional().describe('true (parazgjedhje) = shëno si të paguara; false = si të papaguara'),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const range = rangeFilter(args.date_from as string, args.date_to as string);
    const paid = args.paid !== false; // default true

    const labelParts: string[] = [`${args.date_from} … ${args.date_to}`];
    const where: Prisma.DeliveryWhereInput = { deliveryDate: range };

    if (args.client_id || args.client_name) {
      const c = await resolveClient(args.client_id as string | null, args.client_name as string | null);
      where.clientId = c.id;
      labelParts.push(`klienti ${c.name}`);
    }
    if (args.driver_id || args.driver_name) {
      const u = await resolveDriver(args.driver_id as string | null, args.driver_name as string | null);
      where.staffId = u.id;
      labelParts.push(`shoferi ${u.name}`);
    }

    return execBulkPaid({
      toolName: 'bulk_mark_paid',
      where,
      paid,
      label: labelParts.join(', '),
      confirm: isConfirmed(args),
    });
  },
};

const payClient: McpTool = {
  name: 'pay_client',
  description:
    'Regjistro pagesë për një klient: shëno dërgesat e papaguara të klientit si të paguara. Pa periudhë preken të gjitha të papaguarat; me date_from/date_to kufizohet. Pa confirm:true kthen parapamje.',
  inputSchema: {
    client_id: zNullableStr,
    client_name: zNullableStr,
    date_from: zNullableStr,
    date_to: zNullableStr,
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const client = await resolveClient(args.client_id as string | null, args.client_name as string | null);

    const where: Prisma.DeliveryWhereInput = { clientId: client.id };
    let label = `klienti ${client.name}`;
    const from = args.date_from as string | null;
    const to = args.date_to as string | null;
    if (from && to) {
      where.deliveryDate = rangeFilter(from, to);
      label += `, ${from} … ${to}`;
    } else if (from || to) {
      throw new ToolError('INVALID_RANGE', 'Jep ose të dyja date_from dhe date_to, ose asnjërën.');
    }

    return execBulkPaid({
      toolName: 'pay_client',
      where,
      paid: true,
      label,
      confirm: isConfirmed(args),
    });
  },
};

export const paymentWriteTools: McpTool[] = [setDeliveryPaid, bulkMarkPaid, payClient];
