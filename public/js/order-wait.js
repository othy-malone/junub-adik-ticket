// Ticket page while payment is still pending: reload once the order settles.
(() => {
  const { token } = JSON.parse(document.getElementById("order-data").textContent);
  const startedAt = Date.now();

  async function check() {
    try {
      const status = await JA.api(`/api/orders/${token}/status`);
      if (status.status !== "pending") {
        location.reload();
        return;
      }
    } catch {
      // keep waiting
    }
    // Every 4 s for 3 minutes, then every 15 s.
    setTimeout(check, Date.now() - startedAt < 180_000 ? 4000 : 15000);
  }
  setTimeout(check, 3000);
})();
