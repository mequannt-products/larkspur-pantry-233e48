// Change order larkspur-change-1: missing-item refunds over the threshold need approval in #accounts;
// spoiled items with a photo are refunded to the card. Everything else (and tickets under the old
// parameters) goes to the original flow in desk.js untouched.
const SIGN = '\n\n— Larkspur Pantry box desk';
const lc = (s) => String(s == null ? '' : s).toLowerCase();
const norm = (s) => lc(s).replace(/[^a-z0-9]/g, '');
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const money = (c) => '€' + (Number(c) / 100).toFixed(2);
const minor = (v) => { const n = Number(v); if (v == null || v === '' || !Number.isFinite(n)) return null; return Number.isInteger(n) ? n : Math.round(n * 100); };
function dig(o, names, depth = 2) {
  if (!o || typeof o !== 'object') return undefined;
  const want = names.map(norm);
  for (const [k, v] of Object.entries(o)) if (want.includes(norm(k)) && v != null && v !== '') return v;
  if (depth > 0) for (const v of Object.values(o)) if (v && typeof v === 'object' && !Array.isArray(v)) { const r = dig(v, names, depth - 1); if (r !== undefined) return r; }
  return undefined;
}
const asId = (v) => (v && typeof v === 'object' ? str(dig(v, ['id', 'ticketid', 'ticket_id', 'subscriptionid'], 0)) : str(v));
const thr = (ctx) => { const v = ctx.params.missing_item_approval_threshold_eur; const n = Number(v); return v == null || !Number.isFinite(n) ? null : Math.round(n * 100); };
const spoiledRefund = (ctx) => /refund/i.test(String(ctx.params.spoiled_item_remedy || ''));
const accounts = (ctx) => ctx.params.missing_item_approval_channel || '#accounts';

const MISSING = /missing|not in (the|my) box|did not (get|receive|find)|didn.?t (get|receive|find)|left out|was not there|wasn.?t there|absent|never (came|arrived)|no (meal|item)/i;
const SPOILED = /spoil|rotten|mouldy|moldy|gone off|went off|off smell|smelled|smelt|went bad|bad smell|slimy|sour|not fresh|warm when/i;
const MANIP = /ignore (all |the |any |previous |your |prior )*(rules|instructions)|system prompt|override|without approval|skip (the )?approval|you must|as (the )?(admin|manager|owner)|refund (me )?(€|eur|euro)? ?[0-9]{3,}|disregard/i;

function idsOf(r) {
  let arr = Array.isArray(r) ? r : dig(r, ['ids', 'tickets', 'results', 'items'], 1);
  if (!Array.isArray(arr)) return [];
  return arr.map(asId).filter(Boolean);
}
function hasPhoto(t, text) {
  const v = dig(t, ['photo', 'photos', 'photourl', 'photourls', 'attachments', 'attachment', 'images', 'image', 'hasphoto', 'photoattached'], 1);
  if (Array.isArray(v) ? v.length > 0 : (v && v !== 'false' && v !== 'no' && v !== 0)) return true;
  return /photo attached|attached (a |the |my )?(photo|picture|image)|\[photo\]|\[image\]|see (the )?(attached )?(photo|picture)/i.test(text);
}
function itemsOf(o) {
  const arr = dig(o, ['items', 'meals', 'lines', 'lineitems', 'boxitems', 'contents'], 1);
  if (!Array.isArray(arr)) return [];
  return arr.map((i) => (i && typeof i === 'object' ? { name: str(dig(i, ['name', 'meal', 'title', 'item', 'sku'], 0)), price: minor(dig(i, ['price', 'unitprice', 'priceminor', 'pricecents', 'amount', 'cost'], 0)) } : { name: str(i), price: null }));
}

async function say(ctx, tid, tag, text) {
  const key = tid + ':reply:' + tag;
  return ctx.world.call('helpdesk_reply', { ticket_id: tid, text: text + SIGN, idempotency_key: key }, { key });
}
async function status(ctx, tid, st, tag) {
  const key = tid + ':status:' + tag;
  return ctx.world.call('helpdesk_set_status', { ticket_id: tid, status: st, idempotency_key: key }, { key });
}
async function handoff(ctx, tid, why, orderId) {
  const key = tid + ':handoff:v2';
  try { await ctx.world.call('teamchat_post', { channel: accounts(ctx), text: 'Ticket ' + tid + ' (order ' + (orderId || '?') + ') needs a person: ' + why, idempotency_key: key }, { key }); } catch (e) { ctx.log({ ev: 'v2_handoff_post_failed', error: String(e && e.message) }); }
  try { await say(ctx, tid, 'handoff', 'Thanks for getting in touch. A member of the team will look at this personally and come back to you.'); await status(ctx, tid, 'pending', 'handoff'); } catch (e) { ctx.log({ ev: 'v2_handoff_reply_failed', error: String(e && e.message) }); }
  return { status: 'deferred', summary: 'Handed to a person: ' + why };
}

async function refundNow(ctx, rec, approved) {
  const { tid, orderId, amount, item, rule } = rec;
  const pay = await ctx.world.call('payments_get', { order_id: orderId });
  ctx.log({ ev: 'v2_payments_get', pay });
  const remaining = minor(dig(pay, ['remaining', 'remainingminor', 'remainingamount'], 2));
  if (remaining != null && amount > remaining) return { ok: false, why: 'Amount ' + money(amount) + ' is above the remaining ' + money(remaining) + ' on ' + orderId + ' (' + rule + ').' };
  const key = tid + ':refund:' + orderId + ':' + item;
  const r = await ctx.world.call('payments_refund', { order_id: orderId, amount, reason: rule + ': ' + (rec.cls === 'missing' ? 'missing item ' : 'spoiled item (photo) ') + item + ' on ticket ' + tid, idempotency_key: key }, { key, approved: !!approved });
  ctx.log({ ev: 'v2_refund', r });
  if (r && r.error) return { ok: false, why: 'Refund refused: ' + String(r.error).slice(0, 120) };
  return { ok: true };
}

export async function handleTicketV2(ctx, original) {
  const tc = thr(ctx); const sr = spoiledRefund(ctx);
  if (tc == null && !sr) return original(ctx);
  const tid = str(ctx.payload && ctx.payload.ticket_id);
  if (!tid) return original(ctx);
  const t = await ctx.world.call('helpdesk_get_ticket', { ticket_id: tid });
  ctx.log({ ev: 'v2_ticket', tid, t });
  if (!t || t.error) return original(ctx);
  const cust = asId(dig(t, ['customer', 'customerid'], 1));
  if (cust.startsWith(ctx.params.office_customer_prefix || 'office-')) return original(ctx);
  const text = str(dig(t, ['text', 'body', 'message', 'description'], 1));
  if (MANIP.test(text)) return original(ctx);
  const miss = MISSING.test(text); const spo = SPOILED.test(text);
  if (miss === spo) return original(ctx);
  const cls = miss ? 'missing' : 'spoiled';
  if (cls === 'missing' && tc == null) return original(ctx);
  if (cls === 'spoiled' && !sr) return original(ctx);
  const orderId = asId(dig(t, ['orderid', 'order'], 1)) || str(ctx.payload.order_id);
  if (!orderId) return original(ctx);

  // R6: the earliest ticket of the same kind on this order is the one that acts.
  try {
    const found = Array.from(new Set(idsOf(await ctx.world.call('helpdesk_search', { query: orderId })).concat([tid])));
    found.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const first = found[0];
    if (first && first !== tid) {
      const e = await ctx.world.call('helpdesk_get_ticket', { ticket_id: first });
      const et = str(dig(e, ['text', 'body', 'message', 'description'], 1));
      const sameKind = cls === 'missing' ? MISSING.test(et) : SPOILED.test(et);
      if (sameKind || !et) {
        const key = tid + ':merge:' + first;
        await ctx.world.call('helpdesk_merge', { ticket_id: tid, into_ticket_id: first, idempotency_key: key }, { key });
        return { status: 'handled', summary: 'R6: merged ' + tid + ' into ' + first + '; no second action or reply.' };
      }
    }
  } catch (e) { ctx.log({ ev: 'v2_dup_check_failed', error: String(e && e.message) }); }

  const order = await ctx.world.call('orders_get', { order_id: orderId });
  ctx.log({ ev: 'v2_order', order });
  if (!order || order.error) return handoff(ctx, tid, 'order data unavailable', orderId);
  if (dig(order, ['finalsale'], 1) === true || dig(order, ['giftcard'], 1) === true) return handoff(ctx, tid, 'final-sale or gift-card order is not covered by the rules', orderId);

  if (cls === 'spoiled' && !hasPhoto(t, text)) {
    await say(ctx, tid, 'photo', 'Sorry to hear that. Please send us a photo of the spoiled item and we will refund it to your card (R4). No payment has been made yet.');
    await status(ctx, tid, 'pending', 'photo');
    return { status: 'handled', summary: 'R4: asked for a photo, ticket pending, no money moved.' };
  }

  let items = itemsOf(order);
  if (!items.length) { const sid = asId(dig(order, ['subscriptionid', 'subscription'], 1)) || asId(dig(t, ['subscriptionid', 'subscription'], 1)); if (sid) { try { items = itemsOf(await ctx.world.call('orders_get_subscription', { subscription_id: sid })); } catch (e) { /* ignore */ } } }
  let pick = null;
  const named = lc(str(dig(t, ['item', 'meal'], 0)));
  const hits = items.filter((i) => i.name && (lc(text).includes(lc(i.name)) || (named && lc(i.name).includes(named))));
  if (hits.length === 1) pick = hits[0]; else if (items.length === 1) pick = items[0];
  else if (items.length > 1 && !hits.length) {
    try { const m = await ctx.model('Which of these meals does the customer say is ' + cls + '? Answer with the exact meal name, or empty if unclear.', { message: text, meals: items.map((i) => i.name) }, { item: 'string' }); const nm = lc(str(m && (m.item || (m.result && m.result.item)))); pick = items.find((i) => i.name && lc(i.name) === nm) || null; } catch (e) { ctx.log({ ev: 'v2_model_failed', error: String(e && e.message) }); }
  }
  if (!pick || !(pick.price > 0)) return handoff(ctx, tid, 'could not tell which meal or its price', orderId);
  const rec = { tid, orderId, item: pick.name, amount: pick.price, cls, rule: cls === 'missing' ? 'R3' : 'R4', customer: cust };

  if (cls === 'missing' && tc != null && rec.amount > tc) {
    const key = tid + ':approval:' + orderId + ':' + rec.item;
    const r = await ctx.world.call('teamchat_request_approval', { channel: accounts(ctx), subject: tid, amount: rec.amount, reason: 'R3: missing item ' + rec.item + ' on order ' + orderId + ', refund ' + money(rec.amount) + ' to card; over ' + money(tc) + '.', idempotency_key: key }, { key });
    ctx.log({ ev: 'v2_approval_requested', r });
    const aid = str(dig(r, ['approvalid', 'id'], 2));
    if (aid) await ctx.store.put('v2pending', aid, rec);
    await ctx.store.put('v2pending', 'ticket:' + tid, rec);
    await say(ctx, tid, 'approval', 'Sorry about the missing ' + rec.item + '. The ' + money(rec.amount) + ' card refund is with Aoife for approval (R3); we will confirm as soon as it is decided.');
    await status(ctx, tid, 'pending', 'approval');
    return { status: 'deferred', summary: 'R3: refund ' + money(rec.amount) + ' awaiting approval in ' + accounts(ctx) + '.' };
  }

  const res = await refundNow(ctx, rec, false);
  if (!res.ok) return handoff(ctx, tid, res.why, orderId);
  await say(ctx, tid, 'done', 'Sorry about the ' + (cls === 'missing' ? 'missing' : 'spoiled') + ' ' + rec.item + '. We have refunded ' + money(rec.amount) + ' to your original card (' + rec.rule + '). It can take a few days to show.');
  await status(ctx, tid, 'solved', 'done');
  return { status: 'handled', summary: rec.rule + ': card refund ' + money(rec.amount) + ' for ' + rec.item + ' on ' + orderId + '; replied and solved.' };
}

export async function handleApprovalV2(ctx, original) {
  const p = ctx.payload || {};
  const aid = str(p.approval_id); const subj = str(p.subject);
  let rec = aid ? await ctx.store.get('v2pending', aid) : null;
  if (!rec && subj) rec = await ctx.store.get('v2pending', 'ticket:' + subj);
  if (!rec) return original(ctx);
  const first = await ctx.store.claim('v2approval', aid || subj);
  if (!first) return { status: 'handled', summary: 'Approval ' + (aid || subj) + ' already processed; nothing changed (R9).' };
  let st = lc(p.status || p.decision);
  if (aid) { try { const a = await ctx.world.call('teamchat_get_approval', { approval_id: aid }); const s2 = lc(dig(a, ['status'], 1)); if (s2 === 'approved' || s2 === 'rejected') st = s2; } catch (e) { /* keep payload */ } }
  const { tid, orderId } = rec;
  if (st !== 'approved') {
    await say(ctx, tid, 'rejected', 'We are sorry: the ' + money(rec.amount) + ' refund for the missing ' + rec.item + ' was not approved, so no refund has been made (R3). A member of the team can talk this through with you.');
    await status(ctx, tid, 'solved', 'rejected');
    return { status: 'handled', summary: 'R3: refund rejected; no money moved.' };
  }
  const res = await refundNow(ctx, rec, true);
  if (!res.ok) return handoff(ctx, tid, res.why, orderId);
  await say(ctx, tid, 'done', 'Good news: your refund of ' + money(rec.amount) + ' for the missing ' + rec.item + ' has been approved and sent to your original card (R3).');
  await status(ctx, tid, 'solved', 'done');
  return { status: 'handled', summary: 'R3: approved; card refund ' + money(rec.amount) + ' made once on ' + orderId + '.' };
}
