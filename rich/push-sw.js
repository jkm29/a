// 앱 캐시는 사용하지 않는다. 운영 가계부는 항상 최신 파일을 받는다.
self.addEventListener("push", event => {
  let data = {};
  try { data = event.data?.json() || {}; } catch { /* 잘못된 payload는 기본 안내 */ }
  event.waitUntil(self.registration.showNotification("지현제네 가계부", {
    body: data.body || "새 내역이 추가되었습니다.",
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    tag: data.tag || undefined,
    data: { url: self.registration.scope }
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = self.registration.scope;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(url) && "focus" in client) return client.focus();
    }
    return self.clients.openWindow(url);
  })());
});
