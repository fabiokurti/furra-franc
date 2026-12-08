import { McpTool } from '../lib';
import { writesEnabled } from '../writes';
import { salesTools } from './sales';
import { productTools } from './products';
import { deliveryTools } from './deliveries';
import { clientTools } from './clients';
import { paymentTools } from './payments';
import { stockTools } from './stock';
import { returnTools } from './returns';
import { summaryTools } from './summary';
import { paymentWriteTools } from './paymentsWrite';
import { clientWriteTools } from './clientsWrite';
import { productWriteTools } from './productsWrite';
import { changeTools } from './changes';

/** Read-only MCP tools (Phase 1). */
const readTools: McpTool[] = [
  ...productTools,
  ...salesTools,
  ...deliveryTools,
  ...clientTools,
  ...paymentTools,
  ...stockTools,
  ...returnTools,
  ...summaryTools,
];

/**
 * Write/modify tools (Phase 2). Each one previews unless called with
 * confirm:true, and every applied change is snapshotted in ChangeLog so it can
 * be reverted. Disabled entirely when MCP_ENABLE_WRITES=false.
 */
const writeTools: McpTool[] = [
  ...paymentWriteTools,
  ...clientWriteTools,
  ...productWriteTools,
  ...changeTools,
];

/** Every tool exposed to ChatGPT, gated by the write kill-switch. */
export const allTools: McpTool[] = writesEnabled() ? [...readTools, ...writeTools] : readTools;
