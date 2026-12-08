import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import {
  CURRENCY,
  McpTool,
  ToolError,
  buildPriceMap,
  resolveClient,
  resolveDriver,
  round2,
  unitPriceFor,
  zNullableStr,
} from '../lib';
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
import { snapDelivery } from '../snapshots';

const zStatus = z.enum(['PENDING', 'COMPLETED', 'CANCELLED']);

/** Net value of a set of delivery items for a client (client price, else base price). */
async function itemsAmount(clientId: string, items: ResolvedItem[]): Promise<number> {
  const products = await prisma.product.findMany({
    where: { id: { in: items.map((i) => i.productId) } },
    select: { id: true, price: true },
  });
  const base = new Map(products.map((p) => [p.id, p.price]));
  const priceMap = await buildPriceMap([clientId]);
  return round2(
    items.reduce(
      (s, i) => s + unitPriceFor(priceMap, clientId, i.productId, base.get(i.productId)) * (i.quantity - i.returnedQuantity),
      0,
    ),
  );
}

const createDelivery: McpTool = {
  name: 'create_delivery',
  description:
    'Regjistro një dërgesë të re për një klient, të kryer nga një shofer. Artikujt: product_id/product_name + quantity (+ returned_quantity opsionale). Statusi parazgjedhur COMPLETED (llogaritet në shitje). Pa confirm:true kthen parapamje me shumën.',
  inputSchema: {
    client_id: zNullableStr,
    client_name: zNullableStr,
    driver_id: zNullableStr,
    driver_name: zNullableStr,
    items: z.array(zItem).min(1),
    delivery_date: zNullableStr.describe('YYYY-MM-DD ose datë-orë ISO; parazgjedhje: tani'),
    notes: zNullableStr,
    status: zStatus.nullable().optional(),
    paid: z.boolean().nullable().optional().describe('true = regjistrohet si e paguar'),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const client = await resolveClient(args.client_id as string | null, args.client_name as string | null);
    const clientRow = await prisma.client.findUnique({ where: { id: client.id }, select: { isActive: true } });
    if (!clientRow?.isActive) throw new ToolError('CLIENT_INACTIVE', `Klienti '${client.name}' është joaktiv.`);
    const driver = await resolveDriver(args.driver_id as string | null, args.driver_name as string | null);
    const items = await resolveItems(args.items as ItemArg[], { requireActive: true });
    const when = parseWhen(args.delivery_date, 'delivery_date');
    const status = (args.status as z.infer<typeof zStatus> | null) ?? 'COMPLETED';
    const paid = args.paid === true;
    const amount = await itemsAmount(client.id, items);

    const summary = `Dërgesë e re: ${client.name} (shofer ${driver.name}) — ${itemsText(items)} = ${amount} ${CURRENCY}, ${status}${paid ? ', e paguar' : ''}`;

    if (!isConfirmed(args)) {
      return preview(summary, {
        client: client.name,
        driver: driver.name,
        delivery_date: when.toISOString(),
        status,
        paid,
        amount,
        currency: CURRENCY,
      });
    }

    const change = await prisma.$transaction(async (tx) => {
      const created = await tx.delivery.create({
        data: {
          clientId: client.id,
          staffId: driver.id,
          notes: (args.notes as string | null) ?? null,
          deliveryDate: when,
          status,
          isPaid: paid,
          paidAt: paid ? new Date() : null,
          items: {
            create: items.map((i) => ({
              productId: i.productId,
              quantity: i.quantity,
              returnedQuantity: i.returnedQuantity,
            })),
          },
        },
      });
      const after = await snapDelivery(tx, created.id);
      const log = await recordChange(tx, {
        toolName: 'create_delivery',
        entityType: 'delivery_record',
        entityId: created.id,
        action: 'create',
        summary,
        before: null,
        after,
      });
      return { id: created.id, log };
    });

    return { applied: true, change_id: change.log.id, delivery_id: change.id, amount, currency: CURRENCY, summary };
  },
};

const updateDelivery: McpTool = {
  name: 'update_delivery',
  description:
    'Modifiko një dërgesë ekzistuese: artikujt (zëvendësohen të gjithë), sasitë e kthyera, shënimet, statusin, datën, klientin ose shoferin. Vetëm fushat e dhëna ndryshojnë. Për pagesën përdor set_delivery_paid. Pa confirm:true kthen parapamje.',
  inputSchema: {
    delivery_id: z.string(),
    items: z.array(zItem).nullable().optional(),
    notes: zNullableStr,
    status: zStatus.nullable().optional(),
    delivery_date: zNullableStr,
    client_id: zNullableStr,
    client_name: zNullableStr,
    driver_id: zNullableStr,
    driver_name: zNullableStr,
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const deliveryId = args.delivery_id as string;
    const existing = await prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { client: { select: { name: true } }, items: { include: { product: { select: { name: true } } } } },
    });
    if (!existing) throw new ToolError('DELIVERY_NOT_FOUND', 'Dërgesa nuk u gjet.');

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
    if (typeof args.delivery_date === 'string' && args.delivery_date) {
      data.deliveryDate = parseWhen(args.delivery_date, 'delivery_date');
      changes.push(`data → ${(data.deliveryDate as Date).toISOString()}`);
    }
    if (args.client_id || args.client_name) {
      const c = await resolveClient(args.client_id as string | null, args.client_name as string | null);
      data.clientId = c.id;
      changes.push(`klienti → ${c.name}`);
    }
    if (args.driver_id || args.driver_name) {
      const u = await resolveDriver(args.driver_id as string | null, args.driver_name as string | null);
      data.staffId = u.id;
      changes.push(`shoferi → ${u.name}`);
    }
    if (changes.length === 0) throw new ToolError('NO_CHANGES', 'Nuk u dha asnjë fushë për të ndryshuar.');

    const currentItems = existing.items.map((i) => ({
      productName: i.product.name,
      quantity: i.quantity,
      returnedQuantity: i.returnedQuantity,
    }));
    const summary = `Modifiko dërgesën e ${existing.client.name} (${existing.deliveryDate.toISOString().slice(0, 10)}): ${changes.join('; ')}`;

    if (!isConfirmed(args)) {
      return preview(summary, {
        delivery_id: existing.id,
        current_items: itemsText(currentItems),
        new_amount: newItems ? await itemsAmount((data.clientId as string) ?? existing.clientId, newItems) : undefined,
        currency: CURRENCY,
      });
    }

    const change = await prisma.$transaction(async (tx) => {
      const before = await snapDelivery(tx, existing.id);
      if (newItems) {
        await tx.deliveryItem.deleteMany({ where: { deliveryId: existing.id } });
        data.items = {
          create: newItems.map((i) => ({
            productId: i.productId,
            quantity: i.quantity,
            returnedQuantity: i.returnedQuantity,
          })),
        };
      }
      await tx.delivery.update({ where: { id: existing.id }, data });
      const after = await snapDelivery(tx, existing.id);
      return recordChange(tx, {
        toolName: 'update_delivery',
        entityType: 'delivery_record',
        entityId: existing.id,
        action: 'update',
        summary,
        before,
        after,
      });
    });

    return { applied: true, change_id: change.id, delivery_id: existing.id, summary };
  },
};

const deleteDelivery: McpTool = {
  name: 'delete_delivery',
  description:
    'Fshi një dërgesë (p.sh. e regjistruar gabimisht). Ruhet kopje e plotë në historik, ndaj mund të rikthehet me revert_change. Pa confirm:true kthen parapamje.',
  inputSchema: {
    delivery_id: z.string(),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const d = await prisma.delivery.findUnique({
      where: { id: args.delivery_id as string },
      include: {
        client: { select: { id: true, name: true } },
        items: { include: { product: { select: { name: true } } } },
      },
    });
    if (!d) throw new ToolError('DELIVERY_NOT_FOUND', 'Dërgesa nuk u gjet.');

    const items = d.items.map((i) => ({ productName: i.product.name, quantity: i.quantity, returnedQuantity: i.returnedQuantity }));
    const summary = `Fshi dërgesën e ${d.client.name} (${d.deliveryDate.toISOString().slice(0, 10)}, ${d.status}${d.isPaid ? ', e paguar' : ''}): ${itemsText(items)}`;

    if (!isConfirmed(args)) {
      return preview(summary, { delivery_id: d.id });
    }

    const change = await prisma.$transaction(async (tx) => {
      const before = await snapDelivery(tx, d.id);
      await tx.delivery.delete({ where: { id: d.id } });
      return recordChange(tx, {
        toolName: 'delete_delivery',
        entityType: 'delivery_record',
        entityId: d.id,
        action: 'delete',
        summary,
        before,
        after: null,
      });
    });

    return { applied: true, change_id: change.id, summary };
  },
};

export const deliveryWriteTools: McpTool[] = [createDelivery, updateDelivery, deleteDelivery];
