// Firestore rules authorize each operation. Never put family addresses in public files.
function lockLedger() {
  document.body.classList.add("locked");
  location.reload();
}

(() => {
  const auth = ledgerApp.auth();
  const login = document.getElementById("googleLogin");
  const retry = document.getElementById("retryLogin");
  const status = document.getElementById("loginStatus");
  const logout = document.getElementById("ledgerLogout");
  let activeUid;
  let generation = 0;
  function prompt(message, canRetry = false) {
    status.textContent = message;
    login.disabled = false;
    retry.hidden = !canRetry;
  }
  retry.onclick = () => location.reload();
  login.onclick = async () => {
    login.disabled = true;
    status.textContent = "Google 계정을 선택해 주세요.";
    try {
      const google = new firebase.auth.GoogleAuthProvider();
      google.setCustomParameters({ prompt: "select_account" });
      await auth.signInWithPopup(google);
    } catch (error) {
      prompt(error.code === "auth/popup-blocked" ? "브라우저에서 팝업을 허용해 주세요." :
        error.code === "auth/popup-closed-by-user" ? "로그인이 취소됐어요." :
        "로그인할 수 없어요. 네트워크와 Google 로그인 설정을 확인해 주세요.", true);
    }
  };
  logout.onclick = async () => {
    logout.disabled = true;
    try {
      // A browser push subscription can outlive a Firebase session.
      if ("serviceWorker" in navigator) {
        const reg = await navigator.serviceWorker.getRegistration("./");
        if (reg?.scope === new URL("./", location.href).href) {
          const sub = await reg.pushManager?.getSubscription();
          if (sub && !await sub.unsubscribe()) throw new Error("unsubscribe");
          const notices = await reg.getNotifications?.();
          notices?.forEach(notice => notice.close());
        }
      }
    } catch {
      alert("기기 알림 해제를 확인할 수 없어요. 브라우저 설정에서 알림을 차단해 주세요.");
    }
    localStorage.removeItem("ledger_push_code_v1");
    localStorage.removeItem("ledger_push_outbox_v1");
    await auth.signOut().catch(() => {
      logout.disabled = false;
      alert("로그아웃하지 못했어요. 다시 시도해 주세요.");
    });
  };

  // UI guard only. Firestore rules remain the security boundary.
  const memberDigests = new Set([
    "b5d1240c88fd876edf6cb1999a8fd698a888298236ed2e2e3e3a50bf95a53e49",
    "c7b83bff8cd7d9fe12cecf4232d4d8ba24da9af8072e4d7d14af84ba8ae48503",
  ]);
  async function isFamilyAccount(user) {
    if (!user.email || !user.emailVerified) return false;
    const token = await user.getIdTokenResult();
    if (token.signInProvider !== "google.com") return false;
    const data = new TextEncoder().encode("ledger-v1:" + user.email.toLowerCase());
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    return memberDigests.has(Array.from(bytes, n => n.toString(16).padStart(2, "0")).join(""));
  }

  let denied = false;
  auth.onAuthStateChanged(async user => {
    const attempt = ++generation;
    if (activeUid) return lockLedger();
    if (!user) return prompt(denied ? "접근 권한이 없어요. 등록된 가족 계정을 선택해 주세요." : "등록된 가족 계정으로 로그인해 주세요.");
    login.disabled = true;
    status.textContent = "가계부 접근 권한을 확인하고 있어요.";
    try {
      if (!await isFamilyAccount(user)) {
        throw Object.assign(new Error("Account not permitted"), { code: "permission-denied" });
      }
      if (generation !== attempt) return;
      // Get a non-financial document from the server. A missing document is OK
      // only when the server permits this read under the ledger rules.
      await db.collection(COLLECTION).doc("_access").get({ source: "server" });
    } catch (error) {
      if (generation !== attempt) return;
      if (error.code === "permission-denied") {
        denied = true;
        await auth.signOut().catch(() => prompt("다른 계정으로 로그인해 주세요.", true));
      } else {
        prompt("권한을 확인하지 못했어요. 인터넷 연결을 확인해 주세요.", true);
      }
      return;
    }
    if (generation !== attempt || auth.currentUser?.uid !== user.uid) return;
    activeUid = user.uid;
    document.getElementById("ledgerAccount").textContent = user.email;
    document.body.classList.remove("locked");
    try { initializeLedgerPush(); } catch (error) { console.warn("알림 초기화 실패", error.code); }
    startLedger();
  }, () => prompt("로그인 상태를 확인하지 못했어요.", true));
})();
