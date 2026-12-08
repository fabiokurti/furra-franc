import { prisma } from '../lib/prisma';

export interface AuditEntry {
  toolName: string;
  inputParams?: unknown;
  resultStatus: 'success' | 'error';
  errorCode?: string;
  durationMs: number;
  requestId?: string;
  clientInfo?: string;
}

/** Replace any password-like field (at any depth) with a placeholder. */
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) =>
        /pass(word)?|secret|token/i.test(k) ? [k, '[REDACTED]'] : [k, redact(v)],
      ),
    );
  }
  return value;
}

/**
 * Best-effort audit logging: a failure here (e.g. the ai_audit_logs table not
 * migrated yet) must never break a tool call. Never logs secrets/tokens:
 * password-like input fields are redacted before storage.
 */
export async function recordAudit(entry: AuditEntry): Promise<void> {
  try {
    await prisma.aiAuditLog.create({
      data: {
        toolName: entry.toolName,
        inputParams: (redact(entry.inputParams) as object) ?? undefined,
        resultStatus: entry.resultStatus,
        errorCode: entry.errorCode ?? null,
        durationMs: entry.durationMs,
        requestId: entry.requestId ?? null,
        clientInfo: entry.clientInfo ?? null,
      },
    });
  } catch (err) {
    console.error('[mcp] audit log write failed:', err);
  }
}
