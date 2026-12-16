import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import webpush from "web-push";
import { createECDH, randomBytes } from "node:crypto";
import vm from "node:vm";
import worker, { validSubscription, validEvent, notificationBody, formatEntryDate } from "./worker.js";

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("migrations/0001_push.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("migrations/0002_notification_details.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("migrations/0003_notification_payers.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("migrations/0004_notification_dates.sql", import.meta.url), "utf8"));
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
test("내역 날짜는 월/일 (요일)로 표시하고 유효하지 않은 날짜를 거부", () => {
  assert.equal(formatEntryDate("2030-01-02"), "1/2 (수)");
  assert.equal(formatEntryDate("2024-02-29"), "2/29 (목)");
  assert.equal(formatEntryDate("2026-03-08"), "3/8 (일)");
  for (const date of ["2025-02-29", "2026-02-30", "2026-13-01", "2030-1-2", "", null]) assert.equal(formatEntryDate(date), "");
  assert.equal(notificationBody({ ledger: "shared", type: "income", amount: 50000, category: "급여", memo: "월급", payer: "jihyeon", entry_date: "2030-01-02" }), "공용 가계부 [수입 · 지현]\n1/2 (수) · 급여 (월급)  + 50,000원");
  assert.equal(notificationBody({ ledger: "shared", type: "investment", amount: 2000000, category: "ISA", memo: "", entry_date: "2024-02-29" }), "공용 가계부 [투자]\n2/29 (목) · ISA  ₩ 2,000,000원");
});
test("공용 결제자·결제자 없음·개인 가계부 및 메모 유무별 새 알림 형식", () => {
  assert.equal(notificationBody({ ledger: "shared", type: "income", amount: 50000, category: "급여", memo: "월급", payer: "jihyeon" }), "공용 가계부 [수입 · 지현]\n급여 (월급)  + 50,000원");
  assert.equal(notificationBody({ ledger: "hyeonje", type: "expense", amount: 12000, category: "식비", memo: "점심\n식사" }), "현제 가계부 [지출]\n식비 (점심 식사)  - 12,000원");
  assert.equal(notificationBody({ ledger: "shared", type: "investment", amount: 100000, category: "주식", memo: "" }), "공용 가계부 [투자]\n주식  ₩ 100,000원");
  assert.equal(notificationBody({ ledger: "shared", type: "expense" }), "공용 가계부에 새로운 지출 내역이 추가되었습니다.");
  assert.equal(notificationBody({ ledger: "shared", type: "expense", amount: 32960, category: "식료품", memo: "", payer: "hyeonje" }), "공용 가계부 [지출 · 현제]\n식료품  - 32,960원");
  assert.equal(notificationBody({ ledger: "shared", type: "income", amount: 50000, category: "급여", memo: "월급" }), "공용 가계부 [수입]\n급여 (월급)  + 50,000원");
});
test("입력 기기는 실제 공용 결제자와 카테고리 이름을 알림 큐에 전달", () => {
  const source = readFileSync(new URL("../rich/push-settings.js", import.meta.url), "utf8");
  const queueSource = source.slice(source.indexOf("  window.queueLedgerNotification ="), source.indexOf('  window.addEventListener("online"'));
  let pending = [];
  const context = vm.createContext({
    configured: true, codeKey: "code", outboxKey: "outbox", readOutbox: () => pending, flush: () => {},
    localStorage: { getItem: () => "family-code", setItem: (key, value) => { pending = JSON.parse(value); } },
    window: { categoriesForLedger: () => ({ income: [{ id: "salary", label: "급여" }] }) }
  });
  vm.runInContext(queueSource, context);
  context.window.queueLedgerNotification({ id: "new", type: "income", category: "salary", amount: 50000, memo: "월급", payer: "hyeonje", date: "2030-01-02" }, "shared");
  assert.equal(pending[0].details.date, "2030-01-02");
  assert.equal(pending[0].details.payer, "hyeonje");
  assert.equal(pending[0].details.category, "급여");
  context.window.queueLedgerNotification({ id: "personal", type: "income", category: "salary", amount: 50000, payer: "hyeonje" }, "hyeonje");
  assert.equal(pending[1].details.payer, "");
});
test("새 상세정보 저장·중복 방지 및 구버전 호환", async () => {
  const { request, pending, db } = setup();
  const event = { deviceId: "sender", eventId: "shared:details", type: "income", ledgerId: "shared", details: { amount: 50000, category: "급여", memo: "월급", payer: "jihyeon", date: "2030-01-02" } };
  assert.equal((await request("/events", event)).status, 200);
  await Promise.all(pending.splice(0));
  const detail = db.prepare("SELECT * FROM event_details WHERE event_id=?").get(event.eventId);
  assert.equal(db.prepare("SELECT payer FROM event_payers WHERE event_id=?").get(event.eventId).payer, "jihyeon");
  assert.equal(db.prepare("SELECT entry_date FROM event_dates WHERE event_id=?").get(event.eventId).entry_date, "2030-01-02");
  assert.equal(detail.amount, 50000); assert.equal(detail.category, "급여"); assert.equal(detail.memo, "월급");
  assert.equal((await request("/events", { ...event, details: { ...event.details, amount: 999 } })).status, 200);
  await Promise.all(pending.splice(0));
  assert.equal(db.prepare("SELECT amount FROM event_details WHERE event_id=?").get(event.eventId).amount, 50000);
  for (const details of [{ ...event.details, date: "2025-02-29" }, { ...event.details, payer: "invalid" }, { ...event.details, amount: -1 }, { ...event.details, amount: "50000" }, { ...event.details, category: "" }, { ...event.details, memo: "x".repeat(81) }]) {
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
