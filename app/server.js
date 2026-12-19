import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../lib/app-kit.js';
import { safeKey } from '../lib/store.js';
import { handleTicket, handleApproval, handleRefundSettled, handlePacking } from './desk.js';
import { handleTicketV2, handleApprovalV2 } from './desk2.js';
const mold = JSON.parse(fs.readFileSync(new URL('./mold.json', import.meta.url)));

function prep(ctx) {
  ctx.params = ctx.params || {};
  const st = ctx.store;
  if (st && typeof st.list !== 'function' && st.dir) {
    st.list = async (ns) => {
      const d = path.join(st.dir, safeKey(ns));
      let names = [];
      try { names = await fs.promises.readdir(d); } catch { return []; }
      const out = [];
      for (const n of names) {
        if (!n.endsWith('.json')) continue;
        try { out.push(JSON.parse(await fs.promises.readFile(path.join(d, n), 'utf8'))); } catch { /* skip */ }
      }
      return out;
    };
  }
  return ctx;
}

const wrap = (fn) => async (ctx) => {
  prep(ctx);
  try { return await fn(ctx); }
  catch (e) {
    if (e && e.transient) throw e;
    ctx.log({ ev: 'handler_error', error: String(e && e.message).slice(0, 300), stack: String(e && e.stack).slice(0, 400) });
    return { status: 'deferred', summary: `Could not finish automatically (${String(e && e.message).slice(0, 120)}); handed to a person.` };
  }
};

await createApp({ mold, handlers: {
  'ticket.created': wrap((ctx) => handleTicketV2(ctx, handleTicket)),
  'approval.decided': wrap((ctx) => handleApprovalV2(ctx, handleApproval)),
  'refund.settled': wrap(handleRefundSettled),
  'schedule.packing_report': wrap(handlePacking),
  'schedule.*': async (ctx) => ({ status: 'deferred', summary: 'Scheduled job recorded for a person.' }),
  '*': async (ctx) => ({ status: 'deferred', summary: 'Recorded for a person.' }),
} });
