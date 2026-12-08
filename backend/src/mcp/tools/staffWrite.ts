import { z } from 'zod';
import bcrypt from 'bcrypt';
import { prisma } from '../../lib/prisma';
import { McpTool, ToolError, zNullableStr } from '../lib';
import { assertWritesEnabled, isConfirmed, preview, recordChange, resolveStaff, zConfirm } from '../writes';
import { snapStaff } from '../snapshots';

/**
 * Staff (shpërndarës) management. Mirrors auth.controller register/updateStaff.
 * Passwords are hashed with bcrypt and never echoed back, logged, or
 * snapshotted — so a password change cannot be reverted (set a new one instead).
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const listStaff: McpTool = {
  name: 'list_staff',
  description: 'Kthen listën e stafit (shpërndarësve/shoferëve) me id, emër dhe email.',
  inputSchema: {},
  async handler() {
    const users = await prisma.user.findMany({
      where: { role: 'STAFF' },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });
    return { staff: users };
  },
};

const createStaff: McpTool = {
  name: 'create_staff',
  description:
    'Krijo një anëtar të ri stafi (shpërndarës) me emër, email dhe fjalëkalim fillestar (min. 6 karaktere). Pa confirm:true kthen parapamje (fjalëkalimi nuk shfaqet).',
  inputSchema: {
    name: z.string().min(2),
    email: z.string(),
    password: z.string().min(6),
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const name = (args.name as string).trim();
    const email = (args.email as string).trim().toLowerCase();
    const password = args.password as string;
    if (name.length < 2) throw new ToolError('INVALID_INPUT', 'Emri duhet të ketë të paktën 2 karaktere.');
    if (!EMAIL_RE.test(email)) throw new ToolError('INVALID_INPUT', 'Email-i është i pavlefshëm.');
    if (password.trim().length < 6) throw new ToolError('INVALID_INPUT', 'Fjalëkalimi duhet të ketë të paktën 6 karaktere.');
    if (await prisma.user.findUnique({ where: { email } })) {
      throw new ToolError('EMAIL_IN_USE', `Email-i '${email}' përdoret tashmë.`);
    }

    const summary = `Krijo staf '${name}' <${email}>`;
    if (!isConfirmed(args)) return preview(summary, { name, email });

    const passwordHash = await bcrypt.hash(password.trim(), 10);
    const change = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { name, email, passwordHash, role: 'STAFF' } });
      const after = await snapStaff(tx, user.id);
      const log = await recordChange(tx, {
        toolName: 'create_staff',
        entityType: 'staff',
        entityId: user.id,
        action: 'create',
        summary,
        before: null,
        after,
      });
      return { id: user.id, log };
    });

    return { applied: true, change_id: change.log.id, staff_id: change.id, summary };
  },
};

const updateStaff: McpTool = {
  name: 'update_staff',
  description:
    'Modifiko të dhënat e një anëtari stafi: emrin, email-in, ose cakto fjalëkalim të ri. Vetëm fushat e dhëna ndryshojnë. Pa confirm:true kthen parapamje.',
  inputSchema: {
    staff_id: zNullableStr,
    staff_name: zNullableStr,
    new_name: zNullableStr,
    new_email: zNullableStr,
    new_password: zNullableStr,
    confirm: zConfirm,
  },
  async handler(args) {
    assertWritesEnabled();
    const ref = await resolveStaff(args.staff_id as string | null, args.staff_name as string | null);
    const staff = await prisma.user.findUniqueOrThrow({ where: { id: ref.id }, select: { id: true, name: true, email: true } });

    const data: { name?: string; email?: string; passwordHash?: string } = {};
    const changes: string[] = [];
    const newName = (args.new_name as string | null)?.trim();
    const newEmail = (args.new_email as string | null)?.trim().toLowerCase();
    const newPassword = (args.new_password as string | null)?.trim();

    if (newName) {
      if (newName.length < 2) throw new ToolError('INVALID_INPUT', 'Emri duhet të ketë të paktën 2 karaktere.');
      data.name = newName;
      changes.push(`emri → ${newName}`);
    }
    if (newEmail && newEmail !== staff.email) {
      if (!EMAIL_RE.test(newEmail)) throw new ToolError('INVALID_INPUT', 'Email-i është i pavlefshëm.');
      if (await prisma.user.findUnique({ where: { email: newEmail } })) {
        throw new ToolError('EMAIL_IN_USE', `Email-i '${newEmail}' përdoret tashmë.`);
      }
      data.email = newEmail;
      changes.push(`email → ${newEmail}`);
    }
    if (newPassword) {
      if (newPassword.length < 6) throw new ToolError('INVALID_INPUT', 'Fjalëkalimi duhet të ketë të paktën 6 karaktere.');
      changes.push('fjalëkalim i ri (nuk mund të kthehet mbrapsht)');
    }
    if (changes.length === 0) throw new ToolError('NO_CHANGES', 'Nuk u dha asnjë fushë për të ndryshuar.');

    const summary = `Modifiko stafin '${staff.name}': ${changes.join('; ')}`;
    if (!isConfirmed(args)) return preview(summary, { staff_id: staff.id });

    if (newPassword) data.passwordHash = await bcrypt.hash(newPassword, 10);
    const change = await prisma.$transaction(async (tx) => {
      const before = await snapStaff(tx, staff.id);
      await tx.user.update({ where: { id: staff.id }, data });
      const after = await snapStaff(tx, staff.id);
      return recordChange(tx, {
        toolName: 'update_staff',
        entityType: 'staff',
        entityId: staff.id,
        action: 'update',
        summary,
        before,
        after,
      });
    });

    return { applied: true, change_id: change.id, staff_id: staff.id, summary };
  },
};

export const staffWriteTools: McpTool[] = [createStaff, updateStaff];
export const staffReadTools: McpTool[] = [listStaff];
