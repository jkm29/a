import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import webpush from "web-push";
import { createECDH, randomBytes } from "node:crypto";
import vm from "node:vm";
import worker, { validSubscription, validEvent, notificationBody } from "./worker.js";

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("migrations/0001_push.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("migrations/0002_notification_details.sql", import.meta.url), "utf8"));
  const prepare = sql => {
    let args = [];
    const statement = db.prepare(sql);
    const wrapper = {
      bind(...values) { args = values; return wrapper; },
      async first() { return statement.get(...args); },
      async all() { return { results: statement.all(...args) }; },
      async run() { return { meta: statement.run(...args) }; }
    };
    return wrapper;
  };
  const keys = webpush.generateVAPIDKeys();
  const env = { DB: { prepare, batch: calls => Promise.all(calls.map(call => call.run())) }, ACCESS_CODE: "test-family-code", APP_ORIGIN: "https://jkm29.github.io", APP_URL: "https://jkm29.github.io/a/rich/", VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey };
  const pending = [];
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  const request = (path, body, extra = {}) => worker.fetch(new Request("https://push.example" + path, {
    method: "POST", headers: { Origin: env.APP_ORIGIN, Authorization: "Bearer " + env.ACCESS_CODE, ...extra }, body: JSON.stringify(body)
  }), env, ctx);
  return { db, env, ctx, pending, request };
}
function subscription() {
  const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
  return { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}
test("알림은 가계부·유형·부호·금액과 결제자·메모 두 줄로 표시", () => {
  assert.equal(notificationBody({ ledger: "shared", type: "income", amount: 50000, payer: "jihyeon", memo: "월급" }), "공용 · 수입 · + 50,000원\n지현 · 월급");
  assert.equal(notificationBody({ ledger: "hyeonje", type: "expense", amount: 12000, payer: "hyeonje", memo: "점심\n식사" }), "현제 · 지출 · - 12,000원\n현제 · 점심 식사");
  assert.equal(notificationBody({ ledger: "shared", type: "investment", amount: 100000, payer: "shared", memo: "" }), "공용 · 투자 · - 100,000원\n공용");
  assert.equal(notificationBody({ ledger: "shared", type: "expense" }), "공용 가계부에 새로운 지출 내역이 추가되었습니다.");
});
test("새 상세정보 저장·중복 방지 및 구버전 호환", async () => {
  const { request, pending, db } = setup();
  const event = { deviceId: "sender", eventId: "shared:details", type: "income", ledgerId: "shared", details: { amount: 50000, payer: "jihyeon", memo: "월급" } };
  assert.equal((await request("/events", event)).status, 200);
  await Promise.all(pending.splice(0));
  const detail = db.prepare("SELECT * FROM event_details WHERE event_id=?").get(event.eventId);
  assert.equal(detail.amount, 50000); assert.equal(detail.payer, "jihyeon"); assert.equal(detail.memo, "월급");
  assert.equal((await request("/events", { ...event, details: { ...event.details, amount: 999 } })).status, 200);
  await Promise.all(pending.splice(0));
  assert.equal(db.prepare("SELECT amount FROM event_details WHERE event_id=?").get(event.eventId).amount, 50000);
  for (const details of [{ ...event.details, amount: -1 }, { ...event.details, amount: "50000" }, { ...event.details, payer: "stranger" }, { ...event.details, memo: "x".repeat(81) }]) {
    assert.equal((await request("/events", { ...event, details })).status, 400);
  }
  const { details, ...oldEvent } = event;
  assert.equal((await request("/events", { ...oldEvent, eventId: "shared:old-client" })).status, 200);
  await Promise.all(pending.splice(0));
});
test("구독은 알려진 HTTPS 푸시 공급자만 허용", () => {
  const value = subscription();
  assert.equal(validSubscription(value), true);
  for (const endpoint of ["http://fcm.googleapis.com/test", "https://127.0.0.1/test", "https://fcm.googleapis.com.evil.test/test", "https://user:pass@fcm.googleapis.com/test"]) {
    assert.equal(validSubscription({ ...value, endpoint }), false);
  }
  assert.equal(validSubscription({ ...value, keys: { auth: "bad", p256dh: "bad" } }), false);
  assert.equal(validEvent({ eventId: "event", type: "expense", ledgerId: "shared" }), false);
});
test("권한, 출처와 입력값 검증", async () => {
  const { request } = setup();
  assert.equal((await request("/connect", {}, { Authorization: "wrong" })).status, 401);
  assert.equal((await request("/connect", {}, { Origin: "https://evil.test" })).status, 403);
  assert.equal((await request("/events", { deviceId: "device", eventId: "event", type: "delete", ledgerId: "shared" })).status, 400);
  assert.equal((await request("/connect", {})).status, 200);
});
test("자기 기기 제외, 중복 차단, 암호화 전송, 만료 구독 정리", async () => {
  const { request, pending, db } = setup();
  for (const deviceId of ["sender", "receiver", "expired"]) assert.equal((await request("/subscribe", { deviceId, subscription: subscription() })).status, 200);
  const originalFetch = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = async (url, options) => {
    sends++;
    assert.match(url, /^https:\/\/fcm.googleapis.com\//);
    assert.equal(options.headers["Content-Encoding"], "aes128gcm");
    assert.ok(options.body.byteLength > 0);
    return new Response(null, { status: sends === 2 ? 410 : 201 });
  };
  try {
    const event = { deviceId: "sender", eventId: "shared:new-entry", type: "expense", ledgerId: "shared" };
    assert.equal((await request("/events", event)).status, 200);
    await Promise.all(pending.splice(0));
    assert.equal((await request("/events", event)).status, 200);
    await Promise.all(pending.splice(0));
    assert.equal(sends, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM subscriptions").get().n, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM deliveries WHERE device_id='sender'").get().n, 0);
  } finally { globalThis.fetch = originalFetch; }
});
test("고정 내역은 트랜잭션 성공 후 새 항목만 한 번 알림", async () => {
  const html = readFileSync(new URL("../rich/index.html", import.meta.url), "utf8");
  const source = html.slice(html.indexOf("async function addRecurringEntries("), html.indexOf("const recurringDueSeen"));
  const notified = [];
  const existing = { id: "old", recurringId: "already-added" };
  let writes = [];
  const tx = { get: async () => ({ data: () => ({ entries: [existing] }) }), set: (ref, data) => writes.push(data) };
  const context = vm.createContext({
    crypto, Date, Math, Number, String, Set,
    COLLECTION: "ledger_v1", monthDocId: (ledger, month) => ledger + "_" + month,
    window: { queueLedgerNotification: (entry, ledger) => notified.push({ entry, ledger }) },
    db: { collection: () => ({ doc: () => ({}) }), runTransaction: async callback => {
      await callback(tx); // Firestore가 콜백을 재시도한 상황
      assert.equal(notified.length, 0);
      return callback(tx);
    } }
  });
  vm.runInContext(source, context);
  const count = await context.addRecurringEntries("shared", "2026-02", [
    { id: "already-added", day: 1 }, { id: "new", day: 31, amount: 123, type: "income" }
  ]);
  assert.equal(count, 1);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].entry.date, "2026-02-28");
  assert.equal(writes.at(-1).entries.length, 2);
  context.db.runTransaction = async () => { throw new Error("save failed"); };
  await assert.rejects(context.addRecurringEntries("shared", "2026-02", []));
  assert.equal(notified.length, 1);
});
