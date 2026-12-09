// Find my tickets: phone number -> SMS code -> list of orders.
(() => {
  const phoneForm = document.getElementById("find-phone");
  const codeForm = document.getElementById("find-code");
  const note = document.getElementById("find-note");
  const results = document.getElementById("find-results");
  let phone = "";

  function say(message) {
    note.textContent = message;
    note.hidden = !message;
  }

  phoneForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = phoneForm.querySelector("button");
    button.disabled = true;
    say("");
    try {
      phone = phoneForm.phone.value;
      const result = await JA.api("/api/lookup/send", { phone });
      say(result.message);
      phoneForm.hidden = true;
      codeForm.hidden = false;
      codeForm.code.focus();
    } catch (error) {
      say(error.message);
    } finally {
      button.disabled = false;
    }
  });

  codeForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = codeForm.querySelector("button[type=submit]");
    button.disabled = true;
    say("");
    try {
      const { orders } = await JA.api("/api/lookup/verify", { phone, code: codeForm.code.value });
      codeForm.hidden = true;
      results.replaceChildren();
      if (orders.length === 0) say("No tickets were found for this number.");
      for (const order of orders) {
        const link = document.createElement("a");
        link.className = "found-order";
        link.href = order.url;
        const title = document.createElement("b");
        title.textContent = order.title;
        const detail = document.createElement("span");
        detail.className = "muted small";
        detail.textContent = `${order.when} · ${order.venue} · ${order.total} · ${order.ref}` +
          (order.status === "refunded" ? " · REFUNDED" : "");
        link.append(title, detail);
        results.append(link);
      }
    } catch (error) {
      say(error.message);
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById("find-restart").addEventListener("click", () => {
    codeForm.hidden = true;
    phoneForm.hidden = false;
    codeForm.code.value = "";
    say("");
  });
})();
