// Event page: pick ticket quantities, pay with M-Pesa, wait for confirmation.
(() => {
  const data = JSON.parse(document.getElementById("event-data").textContent);
  const types = new Map(data.types.map((t) => [t.id, t]));
  const qty = new Map(data.types.map((t) => [t.id, 0]));
  const $ = (id) => document.getElementById(id);

  const checkout = $("checkout");
  if (!checkout) return;
  const form = $("checkout-form");
  const waiting = $("waiting");
  const failed = $("failed");
  const errorBox = $("checkout-error");
  const payButton = $("pay-button");
  const buyBar = $("buy-bar");

  let order = null; // { token, checkoutId }
  let pollTimer = null;

  /* ---------- Choosing tickets ---------- */

  function total() {
    let sum = 0;
    let count = 0;
    for (const [id, n] of qty) {
      sum += types.get(id).price * n;
      count += n;
    }
    return { sum, count };
  }

  function render() {
    const { sum, count } = total();
    for (const row of document.querySelectorAll(".ticket-row[data-type]")) {
      const id = Number(row.dataset.type);
      if (!types.has(id)) continue;
      const n = qty.get(id);
      row.querySelector("output").textContent = n;
      row.querySelector('[data-step="-1"]').disabled = n === 0;
      row.querySelector('[data-step="1"]').disabled = n >= types.get(id).max;
      row.classList.toggle("is-picked", n > 0);
    }
    $("buy-total").textContent = JA.kes(sum);
    $("buy-count").textContent = count ? `${count} ticket${count > 1 ? "s" : ""}` : "No tickets selected";
    $("continue-button").disabled = count === 0;
    payButton.textContent = `Pay ${JA.kes(sum)} with M-Pesa`;

    const summary = $("summary");
    summary.replaceChildren();
    for (const [id, n] of qty) {
      if (!n) continue;
      const t = types.get(id);
      summary.append(line(`${n} × ${t.name}`, JA.kes(t.price * n), "summary-line"));
    }
    summary.append(line("Total", JA.kes(sum), "summary-total"));
    if (count === 0) checkout.hidden = true;
  }

  function line(label, value, className) {
    const div = document.createElement("div");
    div.className = className;
    const a = document.createElement("span");
    a.textContent = label;
    const b = document.createElement("span");
    b.textContent = value;
    div.append(a, b);
    return div;
  }

  document.querySelector(".ticket-picker").addEventListener("click", (e) => {
    const button = e.target.closest(".step");
    if (!button || order) return;
    const id = Number(button.closest(".ticket-row").dataset.type);
    const next = qty.get(id) + Number(button.dataset.step);
    qty.set(id, Math.max(0, Math.min(types.get(id).max, next)));
    render();
  });

  $("continue-button").addEventListener("click", () => {
    checkout.hidden = false;
    buyBar.hidden = true;
    checkout.scrollIntoView({ behavior: "smooth", block: "start" });
    setTimeout(() => form.phone.focus({ preventScroll: true }), 400);
  });

  /* ---------- Paying ---------- */

  function show(panel) {
    form.hidden = panel !== form;
    waiting.hidden = panel !== waiting;
    failed.hidden = panel !== failed;
    checkout.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = !message;
  }

  function startWaiting(result) {
    order.checkoutId = result.checkoutId;
    $("waiting-phone").textContent = result.phone;
    $("waiting-amount").textContent = result.amount;
    $("waiting-hint").textContent = "Waiting for payment… keep this page open.";
    $("simulator").hidden = !(data.simulator && result.checkoutId);
    show(waiting);
    poll(Date.now());
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    showError("");
    if (!form.phone.value.trim()) return showError("Enter the M-Pesa phone number.");
    if (!form.agree.checked) return showError("Please accept the ticket and refund terms.");
    payButton.disabled = true;
    payButton.textContent = "Sending M-Pesa prompt…";
    try {
      const lines = [...qty].filter(([, n]) => n > 0).map(([ticketTypeId, quantity]) => ({ ticketTypeId, quantity }));
      const result = await JA.api("/api/orders", {
        eventId: data.eventId,
        lines,
        phone: form.phone.value,
        email: form.email.value,
        agree: form.agree.checked,
      });
      order = { token: result.token };
      // If the tab is reloaded while the customer is in the M-Pesa prompt, this URL
      // still shows the order (and the ticket once paid).
      history.replaceState(null, "", `/t/${result.token}`);
      startWaiting(result);
    } catch (error) {
      showError(error.message);
    } finally {
      payButton.disabled = false;
      render();
    }
  });

  // Ask every 3 s for the first minute, then slow down; give up waiting after 3 minutes.
  function poll(startedAt) {
    clearTimeout(pollTimer);
    const elapsed = Date.now() - startedAt;
    const delay = elapsed < 60_000 ? 3000 : 6000;
    pollTimer = setTimeout(async () => {
      try {
        const status = await JA.api(`/api/orders/${order.token}/status`);
        if (status.status === "paid") {
          location.href = status.ticketUrl;
          return;
        }
        if (status.status === "failed" || status.status === "expired") {
          $("failed-reason").textContent =
            (status.reason || "The payment did not go through.") + " No money was taken.";
          $("retry-button").hidden = !status.canRetry;
          show(failed);
          return;
        }
      } catch {
        // Network blip: keep waiting.
      }
      if (Date.now() - startedAt > 180_000) {
        $("waiting-hint").textContent =
          "Still waiting. If you paid, your ticket will appear here and be sent by SMS. You can also use Find my tickets.";
      }
      poll(startedAt);
    }, delay);
  }

  $("retry-button").addEventListener("click", async () => {
    const button = $("retry-button");
    button.disabled = true;
    try {
      startWaiting(await JA.api(`/api/orders/${order.token}/pay`, {}));
    } catch (error) {
      $("failed-reason").textContent = error.message;
      if (error.data && error.data.restart) button.hidden = true;
    } finally {
      button.disabled = false;
    }
  });

  $("change-button").addEventListener("click", () => {
    clearTimeout(pollTimer);
    order = null;
    show(form);
    form.phone.focus();
  });

  waiting.addEventListener("click", async (e) => {
    const button = e.target.closest("[data-simulate]");
    if (!button || !order) return;
    button.disabled = true;
    try {
      await JA.api("/api/simulate", { checkoutId: order.checkoutId, paid: button.dataset.simulate === "paid" });
      poll(Date.now() - 1);
    } finally {
      button.disabled = false;
    }
  });

  render();
})();
