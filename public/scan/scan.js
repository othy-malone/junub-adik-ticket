// Gate scanner: staff phone camera -> QR -> server check -> big coloured answer.
// The server decides; a ticket can only ever be accepted once, whichever phone scans it.
(() => {
  const $ = (id) => document.getElementById(id);
  const screens = ["screen-login", "screen-events", "screen-scan"].map($);
  const video = $("video");
  const canvas = $("frame");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  let staff = null;
  let event = null;
  let stream = null;
  let busy = false; // true while a scan is being checked or a result is on screen
  let lastCode = "";
  let lastCodeAt = 0;
  let resultTimer = null;

  function show(screen) {
    for (const s of screens) s.hidden = s !== screen;
  }

  /* ---------- Sign in & event choice ---------- */

  async function boot() {
    try {
      ({ staff } = await JA.api("/api/staff/me"));
      await chooseEvent();
    } catch {
      show($("screen-login"));
    }
  }

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const error = $("login-error");
    error.hidden = true;
    try {
      ({ staff } = await JA.api("/api/staff/login", {
        username: form.username.value,
        password: form.password.value,
      }));
      form.password.value = "";
      await chooseEvent();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  });

  for (const button of document.querySelectorAll("[data-logout]")) {
    button.addEventListener("click", async () => {
      await JA.api("/api/staff/logout", {}).catch(() => {});
      staff = null;
      show($("screen-login"));
    });
  }

  async function chooseEvent() {
    $("staff-name").textContent = staff.name;
    const { events } = await JA.api("/api/scan/events");
    const list = $("event-list");
    list.replaceChildren();
    if (events.length === 0) list.textContent = "No upcoming events.";
    for (const ev of events) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "event-pick-item";
      const title = document.createElement("b");
      title.textContent = ev.title;
      const when = document.createElement("span");
      when.textContent = `${new Date(ev.startsAt).toLocaleString("en-KE", {
        timeZone: "Africa/Nairobi",
        dateStyle: "medium",
        timeStyle: "short",
      })} · ${ev.venue}`;
      button.append(title, when);
      button.addEventListener("click", () => startScanning(ev));
      list.append(button);
    }
    // One event (the usual case on the night): go straight to the camera.
    if (events.length === 1 && !event) return startScanning(events[0]);
    stopCamera();
    show($("screen-events"));
  }

  $("back-to-events").addEventListener("click", () => {
    event = null;
    chooseEvent();
  });

  /* ---------- Camera ---------- */

  async function startScanning(ev) {
    event = ev;
    $("scan-event").textContent = ev.title;
    show($("screen-scan"));
    refreshCounts();
    const msg = $("camera-msg");
    msg.hidden = false;
    msg.textContent = "Starting camera…";
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      video.srcObject = stream;
      await video.play();
      msg.hidden = true;
      requestAnimationFrame(tick);
    } catch {
      msg.textContent =
        "Camera not available. Allow camera access for this site (the page must be opened over https), or type codes with the ⌨ button.";
      $("manual-form").hidden = false;
    }
  }

  function stopCamera() {
    if (stream) for (const track of stream.getTracks()) track.stop();
    stream = null;
  }

  let lastFrame = 0;
  function tick(time) {
    if (!stream) return;
    requestAnimationFrame(tick);
    // About 7 checks a second is plenty and saves battery on a long night.
    if (busy || time - lastFrame < 140 || video.readyState < 2) return;
    lastFrame = time;
    const scale = Math.min(1, 640 / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const qr = window.jsQR(image.data, image.width, image.height, { inversionAttempts: "dontInvert" });
    if (qr && qr.data) check(qr.data);
  }

  $("toggle-manual").addEventListener("click", () => {
    const form = $("manual-form");
    form.hidden = !form.hidden;
    if (!form.hidden) form.code.focus();
  });

  $("manual-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = e.target.code.value.trim();
    if (code) check(code, true);
    e.target.code.value = "";
  });

  /* ---------- Checking a ticket ---------- */

  async function check(code, manual) {
    // The same QR stays in front of the camera after a scan; don't count it again.
    if (!manual && code === lastCode && Date.now() - lastCodeAt < 4000) return;
    lastCode = code;
    lastCodeAt = Date.now();
    busy = true;
    try {
      const result = await JA.api("/api/scan", { eventId: event.id, code });
      updateCounts(result);
      showResult(result);
    } catch (error) {
      if (error.status === 401) {
        stopCamera();
        busy = false;
        show($("screen-login"));
        return;
      }
      showResult({ result: "error", message: error.message });
    }
  }

  const RESULTS = {
    valid: { cls: "ok", icon: "✓", title: "VALID - LET IN" },
    used: { cls: "warn", icon: "!", title: "ALREADY USED" },
    invalid: { cls: "bad", icon: "✕", title: "NOT VALID" },
    void: { cls: "bad", icon: "✕", title: "REFUNDED TICKET" },
    wrong_event: { cls: "bad", icon: "✕", title: "WRONG EVENT" },
    error: { cls: "bad", icon: "?", title: "NOT CHECKED" },
  };

  function showResult(r) {
    const look = RESULTS[r.result] || RESULTS.error;
    const box = $("result");
    box.className = `result result-${look.cls}`;
    $("result-icon").textContent = look.icon;
    $("result-title").textContent = look.title;
    $("result-type").textContent = r.label || "";
    let detail = "";
    if (r.result === "used") {
      const when = r.usedAt
        ? new Date(r.usedAt).toLocaleTimeString("en-KE", { timeZone: "Africa/Nairobi", timeStyle: "short" })
        : "";
      detail = `Scanned at ${when}${r.usedBy ? " by " + r.usedBy : ""}. Do not let in again.`;
    } else if (r.result === "invalid") detail = "This is not a Junub-Adik ticket for any event.";
    else if (r.result === "void") detail = "This ticket was refunded and cancelled.";
    else if (r.result === "wrong_event") detail = "This ticket is for a different event.";
    else if (r.result === "error") detail = `${r.message} Scan again.`;
    else if (r.ref) detail = `Order ${r.ref}`;
    $("result-detail").textContent = detail;
    box.hidden = false;
    feedback(look.cls);
    clearTimeout(resultTimer);
    // Valid tickets clear themselves to keep the line moving; problems wait for a tap.
    if (r.result === "valid") resultTimer = setTimeout(hideResult, 1800);
  }

  function hideResult() {
    clearTimeout(resultTimer);
    $("result").hidden = true;
    busy = false;
  }

  $("result-next").addEventListener("click", hideResult);
  $("result").addEventListener("click", (e) => {
    if (e.target === $("result")) hideResult();
  });

  let audio;
  function feedback(kind) {
    try {
      if (navigator.vibrate) navigator.vibrate(kind === "ok" ? 80 : [200, 80, 200]);
      audio = audio || new AudioContext();
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = kind === "ok" ? 880 : 220;
      gain.gain.value = 0.15;
      osc.connect(gain).connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + (kind === "ok" ? 0.12 : 0.35));
    } catch {
      // sound is a bonus
    }
  }

  /* ---------- Counter ---------- */

  function updateCounts(c) {
    if (typeof c.inside === "number") $("count-inside").textContent = c.inside.toLocaleString();
    if (typeof c.issued === "number") $("count-issued").textContent = c.issued.toLocaleString();
  }

  async function refreshCounts() {
    if (!event) return;
    try {
      updateCounts(await JA.api(`/api/scan/counts/${event.id}`));
    } catch {}
  }
  // Other gate phones are scanning too; keep this phone's counter roughly current.
  setInterval(() => {
    if (!busy && !document.hidden) refreshCounts();
  }, 30_000);

  boot();
})();
