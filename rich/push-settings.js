function initializeLedgerPush() {
  "use strict";
  const config = window.LEDGER_PUSH_CONFIG || {};
  const server = (config.serverUrl || "").replace(/\/$/, "");
  const configured = server.startsWith("https://") && Boolean(config.publicKey);
  const overlay = document.getElementById("settingsOverlay");
  const status = document.getElementById("notificationStatus");
  const enable = document.getElementById("enableNotifications");
  const disable = document.getElementById("disableNotifications");
  const code = document.getElementById("notificationCode");
  const message = document.getElementById("notificationMessage");
  const connect = document.getElementById("connectNotifications");
  const deviceKey = "ledger_push_device_v1";
  const codeKey = "ledger_push_code_v1";
  const outboxKey = "ledger_push_outbox_v1";
  let deviceId = localStorage.getItem(deviceKey);
  if (!deviceId) { deviceId = crypto.randomUUID(); localStorage.setItem(deviceKey, deviceId); }
  let busy = false;
  let previousFocus;
  const supported = () => window.isSecureContext && "Notification" in window &&
    "serviceWorker" in navigator && "PushManager" in window;
  const needsHomeScreen = () => (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) &&
    !navigator.standalone && !matchMedia("(display-mode: standalone)").matches;
  const registration = () => navigator.serviceWorker.register("./push-sw.js", { scope: "./" });
  async function api(path, body, accessCode = localStorage.getItem(codeKey)) {
    const response = await fetch(server + path, {
      method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + accessCode },
      body: JSON.stringify(body), signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(response.status === 401 ? "알림 연결 코드를 확인해주세요." : "알림 서버에 연결하지 못했습니다. 잠시 후 다시 시도해주세요.");
    return response;
  }
  async function refresh() {
    connect.disabled = busy || !configured;
    enable.disabled = busy || !configured || !supported() || needsHomeScreen();
    disable.disabled = true;
    if (!configured) { status.textContent = "알림 서버 연결을 준비 중입니다. 연결이 완료되면 알림을 켤 수 있습니다."; return; }
    if (needsHomeScreen()) { status.textContent = "아이폰·아이패드에서는 Safari의 공유 → 홈 화면에 추가 후, 홈 화면에서 가계부를 열어 알림을 켜주세요."; return; }
    if (!supported()) { status.textContent = "이 브라우저는 푸시 알림을 지원하지 않습니다. 최신 Safari 또는 Chrome에서 열어주세요."; return; }
    if (Notification.permission === "denied") {
      status.textContent = "알림이 차단되어 있습니다. 기기 또는 브라우저 설정에서 이 가계부의 알림을 허용해주세요.";
      enable.disabled = true;
    } else {
      const reg = await navigator.serviceWorker.getRegistration(new URL("./", location.href).href);
      const subscribed = Boolean(await reg?.pushManager.getSubscription());
      const linked = Boolean(localStorage.getItem(codeKey));
      status.textContent = subscribed && linked && Notification.permission === "granted"
        ? "알림이 켜져 있습니다. 다른 기기에서 추가한 수입·지출·투자 내역을 알려드려요."
        : "알림을 켜면 앱을 닫아도 다른 기기에서 추가한 수입·지출·투자 내역을 받을 수 있습니다.";
      disable.disabled = busy || !subscribed;
      enable.textContent = subscribed && linked ? "알림 연결 갱신" : "알림 허용";
    }
  }
  document.getElementById("settingsBtn").addEventListener("click", () => {
    previousFocus = document.activeElement;
    code.value = localStorage.getItem(codeKey) || "";
    message.textContent = "";
    overlay.classList.add("show");
    document.getElementById("closeSettingsSheet").focus();
    refresh().catch(() => { status.textContent = "알림 상태를 확인하지 못했습니다. 다시 열어주세요."; });
  });
  connect.addEventListener("click", async () => {
    if (busy || !configured) return;
    if (!code.value.trim()) { message.textContent = "알림 연결 코드를 입력해주세요."; code.focus(); return; }
    busy = true;
    connect.disabled = true;
    try {
      await api("/connect", {}, code.value.trim());
      localStorage.setItem(codeKey, code.value.trim());
      message.textContent = "알림 서버에 연결했습니다. 이 기기에서도 알림을 받으려면 알림 허용을 눌러주세요.";
      flush();
    } catch (error) { message.textContent = error.message; }
    finally { busy = false; await refresh(); }
  });
  function close() { overlay.classList.remove("show"); previousFocus?.focus(); }
  document.getElementById("closeSettingsSheet").addEventListener("click", close);
  overlay.addEventListener("click", event => { if (event.target === overlay) close(); });
  overlay.addEventListener("keydown", event => {
    if (event.key === "Escape") close();
    if (event.key === "Tab") {
      const items = [...overlay.querySelectorAll("button:not(:disabled), input:not(:disabled)")];
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  enable.addEventListener("click", async () => {
    if (busy || !configured || !supported() || needsHomeScreen()) return;
    if (!code.value.trim()) { message.textContent = "가족에게 공유받은 알림 연결 코드를 입력해주세요."; code.focus(); return; }
    busy = true; enable.disabled = disable.disabled = true; message.textContent = "";
    try {
      // iOS는 사용자 클릭 직후 권한 요청이 필요하다.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") { message.textContent = "알림이 허용되지 않았습니다."; return; }
      const reg = await registration();
      await navigator.serviceWorker.ready;
      const bytes = Uint8Array.from(atob(config.publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      const subscription = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
      await api("/subscribe", { deviceId, subscription: subscription.toJSON() }, code.value.trim());
      localStorage.setItem(codeKey, code.value.trim());
      message.textContent = "알림을 켰습니다.";
      flush();
    } catch (error) { message.textContent = error.message || "알림을 켜지 못했습니다. 다시 시도해주세요."; }
    finally { busy = false; await refresh(); }
  });
  disable.addEventListener("click", async () => {
    if (busy) return;
    busy = true; enable.disabled = disable.disabled = true;
    try {
      const reg = await navigator.serviceWorker.getRegistration(new URL("./", location.href).href);
      const subscription = await reg?.pushManager.getSubscription();
      if (subscription && !await subscription.unsubscribe()) throw new Error("알림 해제를 완료하지 못했습니다. 다시 시도해주세요.");
      // 브라우저 구독 해제에 성공하면 서버가 일시 중단돼도 이 기기로 전달되지 않는다.
      await api("/unsubscribe", { deviceId }).catch(() => {});
      message.textContent = "이 기기의 알림을 껐습니다.";
    } catch (error) { message.textContent = error.message; }
    finally { busy = false; await refresh(); }
  });
  function readOutbox() { try { return JSON.parse(localStorage.getItem(outboxKey) || "[]"); } catch { return []; } }
  let flushing = false;
  async function flush() {
    if (flushing || !configured || !localStorage.getItem(codeKey)) return;
    flushing = true;
    try {
      for (const event of readOutbox()) {
        await api("/events", { ...event, deviceId });
        localStorage.setItem(outboxKey, JSON.stringify(readOutbox().filter(item => item.eventId !== event.eventId)));
      }
    } catch { /* 네트워크 복구 또는 다음 실행 시 재시도 */ }
    finally { flushing = false; }
  }
  window.queueLedgerNotification = (entry, ledgerId) => {
    try {
    if (!configured || !localStorage.getItem(codeKey)) return;
    const eventId = ledgerId + ":" + entry.id;
    const pending = readOutbox();
    if (!pending.some(event => event.eventId === eventId)) {
      const categories = window.categoriesForLedger?.(ledgerId)?.[entry.type] || [];
      const category = String(categories.find(item => item.id === entry.category)?.label || "기타").slice(0, 80);
      pending.push({ eventId, type: entry.type, ledgerId,
        details: { amount: entry.amount, category, memo: entry.memo || "", date: entry.date,
          payer: ledgerId === "shared" ? (entry.payer || "") : "" } });
      localStorage.setItem(outboxKey, JSON.stringify(pending));
    }
    flush();
    } catch { /* 알림 보관 실패는 이미 저장된 가계부 내역에 영향을 주지 않는다. */ }
  };
  window.addEventListener("online", flush);
  window.addEventListener("pageshow", flush);
  flush();
}
