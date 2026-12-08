import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { CURRENCY, McpTool, ToolError, resolveClient, round2, zNullableStr } from '../lib';
import {
  assertWritesEnabled,
  isConfirmed,
  preview,
  recordChange,
  resolveProduct,
  zConfirm,
} from '../writes';

const updateProduct: McpTool = {
  name: 'update_product',
  description:
    'Korrigjo një produkt: çmimin bazë, sasinë në magazinë (stock), emrin, kategorinë, aktiv/joaktiv ose shfaqjen në dërgesa. Vetëm fushat e dhëna ndryshojnë. Pa confirm:true kthen parapamje.',
  inputSchema: {
    product_id: zNullableStr,
    product_name: zNullableStr,
    price: z.number().positive().nullable().optional().describe('Çmimi bazë (> 0)'),
    stock: z.number().int().min(0).nullable().optional().describe('Sasia në magazinë (>= 0)'),
    name: zNullableStr,
    category: zNullableStr,
    active: z.boolean().nullable().optional(),
    show_in_delivery: z.boolean().nullable().optional(),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const product = await resolveProduct(args.product_id as string | null, args.product_name as string | null);

    const data: Record<string, unknown> = {};
    if (typeof args.price === 'number') data.price = args.price;
    if (typeof args.stock === 'number') data.stock = Math.floor(args.stock);
    if (typeof args.name === 'string' && args.name.trim()) data.name = args.name.trim();
    if (typeof args.category === 'string' && args.category.trim()) data.category = args.category.trim();
    if (typeof args.active === 'boolean') data.isActive = args.active;
    if (typeof args.show_in_delivery === 'boolean') data.showInDelivery = args.show_in_delivery;

    if (Object.keys(data).length === 0) {
      throw new ToolError('NO_CHANGES', 'Nuk u dha asnjë fushë për të ndryshuar.');
    }

    const changedFields = Object.keys(data).join(', ');
    const summary = `Korrigjo produktin '${product.name}' (${changedFields})`;

    if (!isConfirmed(args)) {
      return preview(summary, {
        product_id: product.id,
        current: { price: Number(product.price), stock: product.stock },
        changes: data,
        currency: CURRENCY,
      });
    }

    const before = {
      name: product.name,
      price: Number(product.price),
      stock: product.stock,
      category: product.category,
      isActive: product.isActive,
      showInDelivery: product.showInDelivery,
    };
    const change = await prisma.$transaction(async (tx) => {
      await tx.product.update({ where: { id: product.id }, data });
      return recordChange(tx, {
        toolName: 'update_product',
        entityType: 'product',
        entityId: product.id,
        action: 'update',
        summary,
        before,
        after: data,
      });
    });

    return { applied: true, change_id: change.id, product_id: product.id, summary };
  },
};

const setClientPrice: McpTool = {
  name: 'set_client_price',
  description:
    'Cakto ose korrigjo çmimin specifik të një produkti për një klient të caktuar (mbivendos çmimin bazë). Pa confirm:true kthen parapamje.',
  inputSchema: {
    client_id: zNullableStr,
    client_name: zNullableStr,
    product_id: zNullableStr,
    product_name: zNullableStr,
    price: z.number().min(0).describe('Çmimi për këtë klient (>= 0)'),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const client = await resolveClient(args.client_id as string | null, args.client_name as string | null);
    const product = await resolveProduct(args.product_id as string | null, args.product_name as string | null);
    const price = round2(args.price as number);

    const existing = await prisma.clientProductPrice.findUnique({
      where: { clientId_productId: { clientId: client.id, productId: product.id } },
    });
    const basePrice = Number(product.price);
    const summary = `Çmimi i '${product.name}' për klientin '${client.name}' → ${price} ${CURRENCY} (bazë: ${basePrice})`;

    if (!isConfirmed(args)) {
      return preview(summary, {
        client: client.name,
        product: product.name,
        from: existing ? Number(existing.price) : basePrice,
        to: price,
        currency: CURRENCY,
      });
    }

    const before = existing
      ? { existed: true, clientId: client.id, productId: product.id, price: Number(existing.price) }
      : { existed: false, clientId: client.id, productId: product.id };

    const change = await prisma.$transaction(async (tx) => {
      await tx.clientProductPrice.upsert({
        where: { clientId_productId: { clientId: client.id, productId: product.id } },
        create: { clientId: client.id, productId: product.id, price },
        update: { price },
      });
      return recordChange(tx, {
        toolName: 'set_client_price',
        entityType: 'clientPrice',
        entityId: `${client.id}:${product.id}`,
        action: existing ? 'update' : 'create',
        summary,
        before,
        after: { price },
      });
    });

    return { applied: true, change_id: change.id, summary };
  },
};

export const productWriteTools: McpTool[] = [updateProduct, setClientPrice];
