import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { McpTool, ToolError, resolveClient, zNullableStr } from '../lib';
import { assertWritesEnabled, isConfirmed, preview, recordChange, resolveStaff, zConfirm } from '../writes';

const createClient: McpTool = {
  name: 'create_client',
  description:
    'Krijo një klient të ri dhe cakto stafin përgjegjës. Pa confirm:true kthen parapamje. Emri dhe stafi janë të detyrueshëm.',
  inputSchema: {
    name: z.string().min(1),
    phone: zNullableStr,
    address: zNullableStr,
    notes: zNullableStr,
    staff_id: zNullableStr,
    staff_name: zNullableStr,
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const name = (args.name as string).trim();
    if (!name) throw new ToolError('INVALID_INPUT', 'Emri i klientit është i detyrueshëm.');
    const staff = await resolveStaff(args.staff_id as string | null, args.staff_name as string | null);

    const data = {
      name,
      phone: (args.phone as string | null) ?? null,
      address: (args.address as string | null) ?? null,
      notes: (args.notes as string | null) ?? null,
      staffId: staff.id,
    };
    const summary = `Krijo klient '${name}' (staf: ${staff.name})`;

    if (!isConfirmed(args)) {
      return preview(summary, { client: data, staff: staff.name });
    }

    const change = await prisma.$transaction(async (tx) => {
      const created = await tx.client.create({ data });
      const log = await recordChange(tx, {
        toolName: 'create_client',
        entityType: 'client',
        entityId: created.id,
        action: 'create',
        summary,
        before: null,
        after: { id: created.id, name: created.name },
      });
      return { created, log };
    });

    return { applied: true, change_id: change.log.id, client_id: change.created.id, summary };
  },
};

const updateClient: McpTool = {
  name: 'update_client',
  description:
    'Modifiko një klient ekzistues (emër, telefon, adresë, shënime, staf përgjegjës, aktiv/joaktiv). Vetëm fushat e dhëna ndryshojnë. Pa confirm:true kthen parapamje.',
  inputSchema: {
    client_id: zNullableStr,
    client_name: zNullableStr,
    name: zNullableStr,
    phone: zNullableStr,
    address: zNullableStr,
    notes: zNullableStr,
    staff_id: zNullableStr,
    staff_name: zNullableStr,
    active: z.boolean().nullable().optional().describe('false = çaktivizo klientin'),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const ref = await resolveClient(args.client_id as string | null, args.client_name as string | null);
    const existing = await prisma.client.findUnique({ where: { id: ref.id } });
    if (!existing) throw new ToolError('CLIENT_NOT_FOUND', 'Klienti nuk u gjet.');

    const data: Record<string, unknown> = {};
    if (typeof args.name === 'string' && args.name.trim()) data.name = args.name.trim();
    if (args.phone !== undefined && args.phone !== null) data.phone = args.phone as string;
    if (args.address !== undefined && args.address !== null) data.address = args.address as string;
    if (args.notes !== undefined && args.notes !== null) data.notes = args.notes as string;
    if (typeof args.active === 'boolean') data.isActive = args.active;
    if (args.staff_id || args.staff_name) {
      const staff = await resolveStaff(args.staff_id as string | null, args.staff_name as string | null);
      data.staffId = staff.id;
    }

    if (Object.keys(data).length === 0) {
      throw new ToolError('NO_CHANGES', 'Nuk u dha asnjë fushë për të ndryshuar.');
    }

    const changedFields = Object.keys(data).join(', ');
    const summary = `Modifiko klientin '${existing.name}' (${changedFields})`;

    if (!isConfirmed(args)) {
      return preview(summary, { client_id: existing.id, changes: data });
    }

    const before = {
      name: existing.name,
      phone: existing.phone,
      address: existing.address,
      notes: existing.notes,
      isActive: existing.isActive,
      staffId: existing.staffId,
    };
    const change = await prisma.$transaction(async (tx) => {
      await tx.client.update({ where: { id: existing.id }, data });
      return recordChange(tx, {
        toolName: 'update_client',
        entityType: 'client',
        entityId: existing.id,
        action: 'update',
        summary,
        before,
        after: data,
      });
    });

    return { applied: true, change_id: change.id, client_id: existing.id, summary };
  },
};

export const clientWriteTools: McpTool[] = [createClient, updateClient];
