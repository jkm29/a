import webpush from "web-push";

export const TYPES = { income: "수입", expense: "지출", investment: "투자" };
export const LEDGERS = { shared: "공용", jihyeon: "지현", hyeonje: "현제" };
const ID = /^[a-zA-Z0-9:_-]{1,160}$/;
const validId = value => typeof value === "string" && ID.test(value);
export function validSubscription(subscription) {
  try {
    const url = new URL(subscription.endpoint);
    const host = url.hostname;
    const allowed = host === "fcm.googleapis.com" || host === "updates.push.services.mozilla.com" ||
      host === "web.push.apple.com" || host.endsWith(".push.apple.com") || host.endsWith(".notify.windows.com");
    const key = subscription.keys;
    return url.protocol === "https:" && !url.username && !url.password && !url.port && allowed &&
      /^[\w-]{87}=$|^[\w-]{87}$/.test(key.p256dh) && /^[\w-]{22}(==)?$/.test(key.auth);
  } catch { return false; }
}
export function formatEntryDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return "";
  const [, month, day] = value.split("-");
  return `${Number(month)}/${Number(day)} (${["일", "월", "화", "수", "목", "금", "토"][date.getUTCDay()]})`;
}
export function validEvent(body) {
  const details = body.details;
  const validDetails = details === undefined || (details && typeof details.amount === "number" &&
    Number.isFinite(details.amount) && details.amount > 0 && details.amount <= Number.MAX_SAFE_INTEGER &&
    typeof details.category === "string" && details.category.trim().length > 0 && details.category.length <= 80 && typeof details.memo === "string" && details.memo.length <= 80 &&
    (details.payer == null || details.payer === "" || Object.hasOwn(LEDGERS, details.payer)) &&
    (details.date === undefined || Boolean(formatEntryDate(details.date))));
  return Boolean(validId(body.eventId) && validId(body.deviceId) && Object.hasOwn(TYPES, body.type) && Object.hasOwn(LEDGERS, body.ledgerId) && validDetails);
}
export function notificationBody(event) {
  // 구버전 앱에서 보낸 내역은 상세정보가 없으므로 기존 안내를 유지한다.
  if (event.amount == null) return `${LEDGERS[event.ledger]} 가계부에 새로운 ${TYPES[event.type]} 내역이 추가되었습니다.`;
  const sign = { income: "+", expense: "-", investment: "₩" }[event.type];
  const amount = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 }).format(event.amount);
  const memo = String(event.memo || "").replace(/[\r\n\t\u2028\u2029]+/g, " ").trim();
  const category = String(event.category || "기타").replace(/[\r\n\t\u2028\u2029]+/g, " ").trim();
  const payer = event.ledger === "shared" ? LEDGERS[event.payer] : "";
  const label = [TYPES[event.type], payer].filter(Boolean).join(" · ");
  const date = formatEntryDate(event.entry_date);
  return `${LEDGERS[event.ledger]} 가계부 [${label}]\n${date ? date + " · " : ""}${category}${memo ? ` (${memo})` : ""}  ${sign} ${amount}원`;
}
async function authenticated(request, secret) {
  if (!secret) return false;
  const header = request.headers.get("Authorization") || "";
  const digest = async value => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(header), digest("Bearer " + secret)]);
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}
async function drain(env) {
  await env.DB.prepare("UPDATE deliveries SET sent=0 WHERE sent=2 AND claimed_at<?").bind(Date.now() - 120000).run();
  const { results } = await env.DB.prepare(`SELECT d.event_id, d.device_id, s.subscription, e.type, e.ledger, info.amount, info.category, info.memo, p.payer, ed.entry_date
    FROM deliveries d JOIN subscriptions s ON s.device_id=d.device_id JOIN events e ON e.id=d.event_id
    LEFT JOIN event_details info ON info.event_id=e.id
    LEFT JOIN event_payers p ON p.event_id=e.id
    LEFT JOIN event_dates ed ON ed.event_id=e.id
    WHERE d.sent=0 AND d.attempts<5 ORDER BY e.created_at LIMIT 10`).all();
  for (const row of results) {
    // 원자적 claim: 요청 처리와 cron이 겹쳐도 같은 알림을 동시에 전송하지 않는다.
    const claim = await env.DB.prepare("UPDATE deliveries SET sent=2, attempts=attempts+1, claimed_at=? WHERE event_id=? AND device_id=? AND sent=0")
      .bind(Date.now(), row.event_id, row.device_id).run();
    if (!claim.meta.changes) continue;
    let phase = "encrypt";
    try {
      const details = webpush.generateRequestDetails(JSON.parse(row.subscription), JSON.stringify({ body: notificationBody(row), tag: row.event_id }), {
        TTL: 3600,
        vapidDetails: { subject: env.APP_URL, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY }
      });
      // 저장된 endpoint도 전송 전에 허용 목록을 검증한다.
      if (!validSubscription(JSON.parse(row.subscription))) throw new Error("invalid subscription");
      phase = "send";
      const response = await fetch(details.endpoint, { method: "POST", headers: details.headers, body: details.body, redirect: "manual", signal: AbortSignal.timeout(10000) });
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare("DELETE FROM subscriptions WHERE device_id=?").bind(row.device_id).run();
      } else if (!response.ok) {
        console.warn("push_provider_rejected", response.status);
        throw new Error("push rejected");
      }
      await env.DB.prepare("UPDATE deliveries SET sent=1 WHERE event_id=? AND device_id=?").bind(row.event_id, row.device_id).run();
    } catch (error) {
      // 구독 URL, 키, 연결 코드는 로그에 남기지 않는다.
      console.warn("push_delivery_failed", phase, error?.name || "Error");
      await env.DB.prepare("UPDATE deliveries SET sent=0 WHERE event_id=? AND device_id=?").bind(row.event_id, row.device_id).run();
    }
  }
}
export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");
    const headers = { "Access-Control-Allow-Origin": env.APP_ORIGIN, "Vary": "Origin", "Cache-Control": "no-store" };
    const reply = (body, status = 200) => Response.json(body, { status, headers });
    if (origin !== env.APP_ORIGIN) return reply({ error: "origin" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type" } });
    if (request.method !== "POST") return reply({ error: "method" }, 405);
    if (!await authenticated(request, env.ACCESS_CODE)) return reply({ error: "unauthorized" }, 401);
    try {
      const raw = await request.text();
      if (raw.length > 8192) return reply({ error: "too large" }, 413);
      const body = JSON.parse(raw);
      if (!body || typeof body !== "object") return reply({ error: "invalid" }, 400);
      const path = new URL(request.url).pathname;
      if (path === "/connect") return reply({ ok: true });
      if (path === "/subscribe") {
        if (!validId(body.deviceId) || !validSubscription(body.subscription)) return reply({ error: "invalid" }, 400);
        const count = await env.DB.prepare("SELECT count(*) AS n FROM subscriptions").first();
        const existing = await env.DB.prepare("SELECT device_id FROM subscriptions WHERE device_id=?").bind(body.deviceId).first();
        if (count.n >= 20 && !existing) return reply({ error: "device limit" }, 429);
        await env.DB.prepare("INSERT INTO subscriptions VALUES (?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET subscription=excluded.subscription, updated_at=excluded.updated_at")
          .bind(body.deviceId, JSON.stringify(body.subscription), Date.now()).run();
        return reply({ ok: true });
      }
      if (path === "/unsubscribe") {
        if (!validId(body.deviceId)) return reply({ error: "invalid" }, 400);
        await env.DB.batch([
          env.DB.prepare("DELETE FROM subscriptions WHERE device_id=?").bind(body.deviceId),
          env.DB.prepare("DELETE FROM deliveries WHERE device_id=?").bind(body.deviceId)
        ]);
        return reply({ ok: true });
      }
      if (path === "/events") {
        if (!validEvent(body)) return reply({ error: "invalid" }, 400);
        const existing = await env.DB.prepare("SELECT id FROM events WHERE id=?").bind(body.eventId).first();
        if (!existing) {
          const recent = await env.DB.prepare("SELECT count(*) AS n FROM events WHERE created_at>?").bind(Date.now() - 3600000).first();
          if (recent.n >= 120) return reply({ error: "rate limit" }, 429);
          const statements = [
            env.DB.prepare("INSERT OR IGNORE INTO events VALUES (?, ?, ?, ?, ?)").bind(body.eventId, body.deviceId, body.type, body.ledgerId, Date.now()),
          ];
          if (body.details) statements.push(env.DB.prepare("INSERT OR IGNORE INTO event_details VALUES (?, ?, ?, ?)")
            .bind(body.eventId, body.details.amount, body.details.category, body.details.memo));
          if (body.details?.payer && body.ledgerId === "shared") statements.push(env.DB.prepare("INSERT OR IGNORE INTO event_payers VALUES (?, ?)")
            .bind(body.eventId, body.details.payer));
          if (body.details?.date) statements.push(env.DB.prepare("INSERT OR IGNORE INTO event_dates VALUES (?, ?)")
            .bind(body.eventId, body.details.date));
          statements.push(
            env.DB.prepare("INSERT OR IGNORE INTO deliveries (event_id, device_id) SELECT ?, device_id FROM subscriptions WHERE device_id<>?").bind(body.eventId, body.deviceId)
          );
          await env.DB.batch(statements);
        }
        ctx.waitUntil(drain(env));
        return reply({ ok: true });
      }
      return reply({ error: "not found" }, 404);
    } catch { return reply({ error: "server error" }, 500); }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      await drain(env);
      // 중복 방지 기록은 30일 보관, 푸시 재시도는 최대 5회.
      const cutoff = Date.now() - 30 * 86400000;
      await env.DB.batch([
        env.DB.prepare("DELETE FROM event_dates WHERE event_id IN (SELECT id FROM events WHERE created_at<?)").bind(cutoff),
        env.DB.prepare("DELETE FROM event_payers WHERE event_id IN (SELECT id FROM events WHERE created_at<?)").bind(cutoff),
        env.DB.prepare("DELETE FROM event_details WHERE event_id IN (SELECT id FROM events WHERE created_at<?)").bind(cutoff),
        env.DB.prepare("DELETE FROM deliveries WHERE event_id IN (SELECT id FROM events WHERE created_at<?)").bind(cutoff),
        env.DB.prepare("DELETE FROM events WHERE created_at<?").bind(cutoff)
      ]);
    })());
  }
};
