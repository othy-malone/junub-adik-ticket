// Admin panel: events & posters, ticket prices and sale dates, sales, orders,
// refunds, staff accounts. A small hash-routed page with no framework.
(() => {
  const app = document.getElementById("app");
  let me = null;
  let settings = null;

  /* ---------- Tiny DOM helpers (text is always set as text, never as HTML) ---------- */

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
      else if (key === "class") el.className = value;
      else if (value === true) el.setAttribute(key, "");
      else el.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  const kes = (n) => JA.kes(n || 0);
  const when = (iso) =>
    iso
      ? new Date(iso).toLocaleString("en-KE", { timeZone: "Africa/Nairobi", dateStyle: "medium", timeStyle: "short" })
      : "-";
  const badge = (status) => h("span", { class: `badge badge-${status}` }, String(status).replace("_", " "));
  const phone = (p) => (p ? "0" + p.slice(3) : "");

  function toast(message) {
    const el = h("div", { class: "toast", role: "status" }, message);
    document.body.append(el);
    setTimeout(() => el.remove(), 2600);
  }

  function field(label, input, hint) {
    return h("label", { class: "field" }, h("span", {}, label), input, hint ? h("small", {}, hint) : null);
  }

  function formData(form) {
    const data = {};
    for (const el of form.elements) {
      if (!el.name) continue;
      data[el.name] = el.type === "checkbox" ? el.checked : el.value;
    }
    return data;
  }

  function errorBox() {
    const el = h("p", { class: "error", hidden: true, role: "alert" });
    el.show = (msg) => {
      el.textContent = msg;
      el.hidden = !msg;
    };
    return el;
  }

  function openDialog(...content) {
    const dialog = h("dialog", {}, h("div", { class: "dialog-body" }, ...content));
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  /* ---------- Shell & routing ---------- */

  const NAV = [
    ["#/", "Events"],
    ["#/orders", "Orders"],
    ["#/staff", "Staff"],
    ["#/messages", "SMS log"],
    ["#/activity", "Activity"],
  ];

  function shell(content) {
    const route = location.hash || "#/";
    const active = (href) =>
      href === "#/" ? route === "#/" || route.startsWith("#/events") : route.startsWith(href);
    app.replaceChildren(
      h(
        "div",
        { class: "admin-shell" },
        h(
          "aside",
          { class: "sidebar" },
          h("a", { class: "brand", href: "#/" }, h("img", { src: "/img/icon.svg", alt: "" }), "Junub-Adik"),
          h("nav", {}, NAV.map(([href, label]) => h("a", { href, class: active(href) ? "active" : "" }, label))),
          h(
            "div",
            { class: "sidebar-foot" },
            h("span", {}, `${me.name} · ${me.role}`),
            h("a", { class: "btn btn-ghost btn-sm", href: "/scan/" }, "Gate scanner"),
            h("button", { class: "btn btn-ghost btn-sm", onclick: logout }, "Sign out"),
          ),
        ),
        h(
          "main",
          { class: "content" },
          settings && settings.testMode
            ? h(
                "div",
                { class: "test-banner" },
                h("b", {}, "Test mode: "),
                "payments are simulated and SMS are not sent. No real money moves.",
              )
            : null,
          content,
        ),
      ),
    );
  }

  async function route() {
    const hash = location.hash || "#/";
    const parts = hash.slice(2).split("/");
    try {
      if (parts[0] === "events" && parts[1] === "new") return await eventForm(null);
      if (parts[0] === "events" && parts[1]) return await eventDetail(Number(parts[1]));
      if (parts[0] === "orders") return await ordersPage(new URLSearchParams(hash.split("?")[1] || ""));
      if (parts[0] === "staff") return await staffPage();
      if (parts[0] === "messages") return await smsPage();
      if (parts[0] === "activity") return await activityPage();
      return await eventsPage();
    } catch (error) {
      if (error.status === 401) return loginPage();
      shell(h("p", { class: "error" }, error.message));
    }
  }

  async function boot() {
    try {
      ({ staff: me } = await JA.api("/api/staff/me"));
      if (me.role === "scanner") {
        location.href = "/scan/";
        return;
      }
      settings = await JA.api("/api/admin/settings");
      route();
    } catch {
      loginPage();
    }
  }

  window.addEventListener("hashchange", () => me && route());

  function loginPage() {
    const err = errorBox();
    const form = h(
      "form",
      {
        class: "box",
        onsubmit: async (e) => {
          e.preventDefault();
          err.show("");
          try {
            ({ staff: me } = await JA.api("/api/staff/login", formData(form)));
            boot();
          } catch (error) {
            err.show(error.message);
          }
        },
      },
      h("img", { src: "/img/icon.svg", alt: "", width: 48, height: 48 }),
      h("h1", {}, "Staff sign in"),
      field("Username", h("input", { name: "username", autocomplete: "username", autocapitalize: "none", required: true })),
      field("Password", h("input", { name: "password", type: "password", autocomplete: "current-password", required: true })),
      err,
      h("button", { class: "btn btn-gold btn-block", type: "submit" }, "Sign in"),
    );
    app.replaceChildren(h("div", { class: "login-wrap" }, form));
  }

  async function logout() {
    await JA.api("/api/staff/logout", {}).catch(() => {});
    me = null;
    loginPage();
  }

  /* ---------- Events list ---------- */

  async function eventsPage() {
    const { events } = await JA.api("/api/admin/events");
    shell([
      h(
        "div",
        { class: "page-head" },
        h("h1", {}, "Events"),
        h("a", { class: "btn btn-gold", href: "#/events/new" }, "+ New event"),
      ),
      h(
        "div",
        { class: "box" },
        events.length === 0 ? h("p", { class: "muted" }, "No events yet. Create your first one.") : null,
        events.map((e) =>
          h(
            "a",
            { class: "event-list-item", href: `#/events/${e.id}` },
            h("img", { src: e.poster ? `/posters/${e.poster}` : "/img/poster-placeholder.svg", alt: "" }),
            h("div", {}, h("b", {}, e.title), h("div", { class: "muted small" }, `${when(e.starts_at)} · ${e.venue}`)),
            h(
              "div",
              { class: "num" },
              badge(e.status),
              h("div", { class: "small" }, `${e.sold} tickets · ${kes(e.revenue)}`),
            ),
          ),
        ),
      ),
    ]);
  }

  /* ---------- Event create / edit ---------- */

  const CATEGORIES = ["Concert", "Nightlife", "Festival", "Church", "Conference", "Sports", "Comedy", "Other"];

  function eventFields(e) {
    e = e || {};
    const select = (name, options, value) =>
      h("select", { name }, options.map(([v, label]) => h("option", { value: v, selected: v === value }, label)));
    return [
      field("Event title", h("input", { name: "title", value: e.title || "", required: true, maxlength: 120 })),
      field(
        "Tagline",
        h("input", { name: "tagline", value: e.tagline || "", maxlength: 160 }),
        "One short line shown under the title.",
      ),
      field(
        "YouTube video (optional)",
        h("input", {
          name: "video",
          value: e.video ? `https://youtu.be/${e.video}` : "",
          placeholder: "https://www.youtube.com/watch?v=...",
        }),
        "The artist's video. It plays silently at the top of the home page while this is the next event.",
      ),
      h(
        "div",
        { class: "grid-2" },
        field("Category", select("category", CATEGORIES.map((c) => [c, c]), e.category || "Concert")),
        field(
          "Status",
          select(
            "status",
            [
              ["draft", "Draft (hidden)"],
              ["published", "Published (on sale)"],
              ["postponed", "Postponed"],
              ["cancelled", "Cancelled"],
            ],
            e.status || "draft",
          ),
        ),
        field("Venue", h("input", { name: "venue", value: e.venue || "", required: true })),
        field("City", h("input", { name: "city", value: e.city || "Nairobi" })),
        field("Starts (Nairobi time)", h("input", { name: "startsAt", type: "datetime-local", value: e.startsAtLocal || "", required: true })),
        field("Gates open (optional)", h("input", { name: "gatesOpenAt", type: "datetime-local", value: e.gatesOpenAtLocal || "" })),
        field(
          "Capacity (optional)",
          h("input", { name: "capacity", type: "number", min: 1, value: e.capacity ?? "" }),
          "Total tickets for the whole event. Leave empty for no limit.",
        ),
        field(
          "Postponed / cancelled note",
          h("input", { name: "statusNote", value: e.status_note || "" }),
          "Shown to customers, e.g. 'New date: 18 Dec. Your ticket stays valid.'",
        ),
      ),
      field("Description", h("textarea", { name: "description" }, e.description || ""), "Leave an empty line between paragraphs."),
      field("Refund policy for this event", h("textarea", { name: "refundPolicy" }, e.refund_policy || "")),
    ];
  }

  async function eventForm() {
    const err = errorBox();
    const form = h(
      "form",
      {
        class: "box",
        onsubmit: async (ev) => {
          ev.preventDefault();
          err.show("");
          try {
            const { id } = await JA.api("/api/admin/events", formData(form));
            toast("Event created. Now add the poster and ticket types.");
            location.hash = `#/events/${id}`;
          } catch (error) {
            err.show(error.message);
          }
        },
      },
      eventFields(null),
      err,
      h("button", { class: "btn btn-gold", type: "submit" }, "Create event"),
    );
    shell([h("div", { class: "page-head" }, h("h1", {}, "New event")), form]);
  }

  async function eventDetail(id) {
    const { event, types, totals, gate } = await JA.api(`/api/admin/events/${id}`);
    const err = errorBox();

    const details = h(
      "form",
      {
        class: "box",
        onsubmit: async (ev) => {
          ev.preventDefault();
          err.show("");
          const data = formData(details);
          if (data.status === "cancelled" && event.status !== "cancelled") {
            if (!confirm("Cancel this event? Customers will see it as cancelled and sales stop.")) return;
          }
          try {
            await JA.api(`/api/admin/events/${id}`, data, "PUT");
            toast("Saved");
            route();
          } catch (error) {
            err.show(error.message);
          }
        },
      },
      h("h2", {}, "Event details"),
      eventFields(event),
      err,
      h("button", { class: "btn btn-gold", type: "submit" }, "Save details"),
    );

    const posterInput = h("input", { type: "file", accept: "image/jpeg,image/png,image/webp" });
    const posterErr = errorBox();
    const poster = h(
      "div",
      { class: "box" },
      h("h2", {}, "Poster"),
      h(
        "div",
        { class: "poster-edit" },
        h("img", { src: event.poster ? `/posters/${event.poster}` : "/img/poster-placeholder.svg", alt: "Poster" }),
        h(
          "div",
          {},
          h("p", { class: "muted small" }, "JPG, PNG or WebP, up to 6 MB. Portrait (4:5) looks best, e.g. 1080 × 1350."),
          posterInput,
          h(
            "div",
            { style: "margin-top:10px" },
            h(
              "button",
              {
                class: "btn btn-gold btn-sm",
                type: "button",
                onclick: async () => {
                  posterErr.show("");
                  const file = posterInput.files[0];
                  if (!file) return posterErr.show("Choose an image first.");
                  const body = new FormData();
                  body.append("poster", file);
                  const res = await fetch(`/api/admin/events/${id}/poster`, { method: "POST", body });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) return posterErr.show(data.error || "Upload failed.");
                  toast("Poster uploaded");
                  route();
                },
              },
              "Upload poster",
            ),
          ),
          posterErr,
        ),
      ),
    );

    const typeRows = types.map((t) =>
      h(
        "tr",
        { class: "clickable", onclick: () => typeDialog(id, t) },
        h("td", {}, h("b", {}, t.name), t.description ? h("div", { class: "muted small" }, t.description) : null),
        h("td", { class: "num" }, kes(t.price)),
        h("td", {}, t.sales_end ? when(t.sales_end) : "Until the event"),
        h("td", { class: "num" }, t.quantity === null ? `${t.sold} / no limit` : `${t.sold} / ${t.quantity}`),
        h("td", { class: "num" }, kes(t.revenue)),
        h("td", {}, t.active ? badge(t.availability.state) : badge("off")),
      ),
    );

    shell([
      h(
        "div",
        { class: "page-head" },
        h("div", {}, h("a", { href: "#/", class: "muted small" }, "‹ All events"), h("h1", {}, event.title)),
        h(
          "div",
          { class: "toolbar" },
          badge(event.status),
          h("a", { class: "btn btn-ghost btn-sm", href: event.url, target: "_blank", rel: "noopener" }, "View page"),
          h("a", { class: "btn btn-ghost btn-sm", href: `#/orders?event=${id}` }, "Orders"),
          h("a", { class: "btn btn-ghost btn-sm", href: `/api/admin/events/${id}/sales.csv` }, "Download sales (CSV)"),
        ),
      ),
      h(
        "div",
        { class: "stats" },
        h("div", { class: "stat" }, h("span", {}, "Money in"), h("b", {}, kes(totals.revenue))),
        h("div", { class: "stat" }, h("span", {}, "Tickets sold"), h("b", {}, gate.issued.toLocaleString())),
        h("div", { class: "stat" }, h("span", {}, "Checked in"), h("b", {}, gate.inside.toLocaleString())),
        h("div", { class: "stat" }, h("span", {}, "Paid orders"), h("b", {}, totals.paid_orders)),
        h("div", { class: "stat" }, h("span", {}, "Refunded"), h("b", {}, totals.refunded_orders)),
      ),
      event.status === "draft"
        ? h("p", { class: "notice" }, "This event is a draft: customers can't see it. Set Status to Published when ready.")
        : null,
      h(
        "div",
        { class: "box" },
        h("h2", {}, "Share link"),
        h(
          "div",
          { class: "copy-row" },
          h("input", { value: event.url, readonly: true }),
          h(
            "button",
            {
              class: "btn btn-ghost btn-sm",
              type: "button",
              onclick: () => navigator.clipboard.writeText(event.url).then(() => toast("Link copied")),
            },
            "Copy",
          ),
        ),
      ),
      h(
        "div",
        { class: "box" },
        h(
          "div",
          { class: "page-head" },
          h("h2", { style: "margin:0" }, "Ticket types & prices"),
          h("button", { class: "btn btn-gold btn-sm", type: "button", onclick: () => typeDialog(id, null) }, "+ Add ticket type"),
        ),
        h("p", { class: "muted small" }, "Click a row to change its price, sale end date or limit. Changes apply to new orders only."),
        types.length
          ? h(
              "div",
              { class: "table-wrap" },
              h(
                "table",
                { class: "data" },
                h(
                  "thead",
                  {},
                  h(
                    "tr",
                    {},
                    ["Ticket", "Price", "Sales end", "Sold", "Money in", "Status"].map((x) =>
                      h("th", { class: ["Price", "Sold", "Money in"].includes(x) ? "num" : "" }, x),
                    ),
                  ),
                ),
                h("tbody", {}, typeRows),
              ),
            )
          : h("p", { class: "muted" }, "No ticket types yet."),
      ),
      poster,
      details,
    ]);
  }

  function typeDialog(eventId, t) {
    t = t || null;
    const err = errorBox();
    const form = h(
      "form",
      {
        onsubmit: async (ev) => {
          ev.preventDefault();
          err.show("");
          const data = formData(form);
          data.price = Number(data.price);
          data.maxPerOrder = Number(data.maxPerOrder);
          try {
            if (t) await JA.api(`/api/admin/types/${t.id}`, data, "PUT");
            else await JA.api(`/api/admin/events/${eventId}/types`, data);
            dialog.close();
            toast("Saved");
            route();
          } catch (error) {
            err.show(error.message);
          }
        },
      },
      h("h2", {}, t ? `Edit ${t.name}` : "New ticket type"),
      h(
        "div",
        { class: "grid-2" },
        field("Name", h("input", { name: "name", value: t ? t.name : "", required: true, placeholder: "VIP" })),
        field("Price (KES)", h("input", { name: "price", type: "number", min: 1, step: 1, value: t ? t.price : "", required: true })),
        field(
          "Sales start (optional)",
          h("input", { name: "salesStart", type: "datetime-local", value: t ? t.salesStartLocal : "" }),
        ),
        field(
          "Sales end (optional)",
          h("input", { name: "salesEnd", type: "datetime-local", value: t ? t.salesEndLocal : "" }),
          "e.g. Early Bird ends 8 Dec 23:59. Empty = until the event.",
        ),
        field(
          "How many (optional)",
          h("input", { name: "quantity", type: "number", min: 0, value: t && t.quantity !== null ? t.quantity : "" }),
          "Empty = no limit.",
        ),
        field("Max per order", h("input", { name: "maxPerOrder", type: "number", min: 1, max: 50, value: t ? t.max_per_order : 10 })),
        field("Order on page", h("input", { name: "sortOrder", type: "number", value: t ? t.sort_order : 0 })),
      ),
      field("Description", h("input", { name: "description", value: t ? t.description : "", maxlength: 200 })),
      h(
        "label",
        { class: "field" },
        h("input", { type: "checkbox", name: "active", checked: t ? Boolean(t.active) : true }),
        " On sale (untick to hide this ticket type)",
      ),
      err,
      h(
        "div",
        { class: "dialog-actions" },
        t && !t.hasOrders
          ? h(
              "button",
              {
                class: "btn btn-danger",
                type: "button",
                onclick: async () => {
                  if (!confirm(`Delete ${t.name}?`)) return;
                  try {
                    await JA.api(`/api/admin/types/${t.id}`, undefined, "DELETE");
                    dialog.close();
                    route();
                  } catch (error) {
                    err.show(error.message);
                  }
                },
              },
              "Delete",
            )
          : null,
        h("button", { class: "btn btn-ghost", type: "button", onclick: () => dialog.close() }, "Close"),
        h("button", { class: "btn btn-gold", type: "submit" }, "Save"),
      ),
    );
    const dialog = openDialog(form);
  }

  /* ---------- Orders ---------- */

  async function ordersPage(params) {
    const query = new URLSearchParams();
    for (const key of ["event", "status", "q"]) if (params.get(key)) query.set(key, params.get(key));
    const [{ orders }, { events }] = await Promise.all([
      JA.api(`/api/admin/orders?${query}`),
      JA.api("/api/admin/events"),
    ]);

    const search = h("input", { name: "q", placeholder: "Order ref, phone or M-Pesa receipt", value: params.get("q") || "" });
    const eventSel = h(
      "select",
      { name: "event" },
      h("option", { value: "" }, "All events"),
      events.map((e) => h("option", { value: e.id, selected: String(e.id) === params.get("event") }, e.title)),
    );
    const statusSel = h(
      "select",
      { name: "status" },
      ["", "paid", "pending", "failed", "expired", "refunded"].map((s) =>
        h("option", { value: s, selected: s === (params.get("status") || "") }, s || "All statuses"),
      ),
    );
    const filters = h(
      "form",
      {
        class: "toolbar",
        onsubmit: (e) => {
          e.preventDefault();
          const next = new URLSearchParams();
          if (search.value) next.set("q", search.value);
          if (eventSel.value) next.set("event", eventSel.value);
          if (statusSel.value) next.set("status", statusSel.value);
          location.hash = `#/orders?${next}`;
        },
      },
      search,
      eventSel,
      statusSel,
      h("button", { class: "btn btn-gold", type: "submit" }, "Search"),
    );

    shell([
      h("div", { class: "page-head" }, h("h1", {}, "Orders")),
      filters,
      h(
        "div",
        { class: "box table-wrap" },
        orders.length === 0
          ? h("p", { class: "muted" }, "No orders found.")
          : h(
              "table",
              { class: "data" },
              h(
                "thead",
                {},
                h(
                  "tr",
                  {},
                  ["Order", "When", "Phone", "Tickets", "Total", "M-Pesa", "Status"].map((x) =>
                    h("th", { class: x === "Total" ? "num" : "" }, x),
                  ),
                ),
              ),
              h(
                "tbody",
                {},
                orders.map((o) =>
                  h(
                    "tr",
                    { class: "clickable", onclick: () => orderDialog(o.id) },
                    h("td", {}, h("b", {}, o.ref), h("div", { class: "muted small" }, o.event)),
                    h("td", {}, when(o.paid_at || o.created_at)),
                    h("td", {}, phone(o.phone)),
                    h("td", {}, o.items),
                    h("td", { class: "num" }, kes(o.total)),
                    h("td", {}, o.receipt || ""),
                    h("td", {}, badge(o.status), o.failure_reason ? h("div", { class: "muted small" }, o.failure_reason) : null),
                  ),
                ),
              ),
            ),
      ),
    ]);
  }

  async function orderDialog(id) {
    const { order, lines, tickets, payments, refund } = await JA.api(`/api/admin/orders/${id}`);
    const err = errorBox();
    let refundForm = null;
    if (order.status === "paid") {
      refundForm = h(
        "form",
        {
          class: "box",
          onsubmit: async (e) => {
            e.preventDefault();
            err.show("");
            const data = formData(refundForm);
            data.amount = Number(data.amount);
            if (!confirm(`Record a refund of ${kes(data.amount)} for ${order.ref}? Its tickets will stop working.`)) return;
            try {
              await JA.api(`/api/admin/orders/${id}/refund`, data);
              dialog.close();
              toast("Refund recorded");
              route();
            } catch (error) {
              err.show(error.message);
            }
          },
        },
        h("h3", {}, "Record a refund"),
        h(
          "p",
          { class: "muted small" },
          "Send the money back first (e.g. M-Pesa reversal or send-money), then record it here. The tickets are cancelled straight away.",
        ),
        h(
          "div",
          { class: "grid-2" },
          field("Amount (KES)", h("input", { name: "amount", type: "number", min: 1, max: order.total, value: order.total })),
          field(
            "How it was paid back",
            h(
              "select",
              { name: "method" },
              ["M-Pesa reversal", "M-Pesa send money", "Cash", "Bank transfer"].map((m) => h("option", { value: m }, m)),
            ),
          ),
        ),
        field("Reference (e.g. M-Pesa code)", h("input", { name: "reference" })),
        field("Reason", h("input", { name: "reason", required: true, placeholder: "Event cancelled / customer request…" })),
        err,
        h("button", { class: "btn btn-danger", type: "submit" }, "Record refund"),
      );
    }

    const dialog = openDialog(
      h("h2", {}, `Order ${order.ref} `, badge(order.status)),
      h(
        "dl",
        { class: "kv" },
        h("dt", {}, "Event"),
        h("dd", {}, order.event),
        h("dt", {}, "Phone"),
        h("dd", {}, phone(order.phone)),
        order.email ? [h("dt", {}, "Email"), h("dd", {}, order.email)] : null,
        h("dt", {}, "Tickets"),
        h("dd", {}, lines.map((l) => `${l.quantity} × ${l.name} @ ${kes(l.unit_price)}`).join(", ")),
        h("dt", {}, "Total"),
        h("dd", {}, kes(order.total)),
        h("dt", {}, "Created"),
        h("dd", {}, when(order.created_at)),
        h("dt", {}, "Paid"),
        h("dd", {}, when(order.paid_at)),
        order.failure_reason ? [h("dt", {}, "Note"), h("dd", {}, order.failure_reason)] : null,
      ),
      order.status === "paid"
        ? h(
            "div",
            { class: "toolbar" },
            h(
              "button",
              {
                class: "btn btn-ghost btn-sm",
                type: "button",
                onclick: () => navigator.clipboard.writeText(order.ticketUrl).then(() => toast("Ticket link copied")),
              },
              "Copy ticket link",
            ),
            h(
              "button",
              {
                class: "btn btn-ghost btn-sm",
                type: "button",
                onclick: async () => {
                  await JA.api(`/api/admin/orders/${id}/resend`, {});
                  toast("SMS sent again");
                },
              },
              "Resend SMS",
            ),
          )
        : null,
      tickets.length
        ? [
            h("h3", {}, "Tickets"),
            h(
              "table",
              { class: "data" },
              h(
                "tbody",
                {},
                tickets.map((t) =>
                  h(
                    "tr",
                    {},
                    h("td", {}, t.label),
                    h("td", {}, badge(t.status)),
                    h("td", { class: "small muted" }, t.used_at ? `${when(t.used_at)} by ${t.used_by || "?"}` : ""),
                  ),
                ),
              ),
            ),
          ]
        : null,
      h("h3", { style: "margin-top:16px" }, "Payment attempts"),
      payments.length
        ? h(
            "table",
            { class: "data" },
            h(
              "tbody",
              {},
              payments.map((p) =>
                h(
                  "tr",
                  {},
                  h("td", {}, when(p.created_at)),
                  h("td", {}, phone(p.phone)),
                  h("td", {}, badge(p.status)),
                  h("td", {}, p.receipt || ""),
                  h("td", { class: "small muted" }, p.result_desc || ""),
                ),
              ),
            ),
          )
        : h("p", { class: "muted" }, "None"),
      refund
        ? h(
            "div",
            { class: "notice", style: "margin-top:14px" },
            `Refunded ${kes(refund.amount)} via ${refund.method}${refund.reference ? " (" + refund.reference + ")" : ""} on ${when(refund.created_at)} by ${refund.staff_name}. Reason: ${refund.reason}`,
          )
        : null,
      refundForm,
      h("div", { class: "dialog-actions" }, h("button", { class: "btn btn-ghost", type: "button", onclick: () => dialog.close() }, "Close")),
    );
  }

  /* ---------- Staff ---------- */

  async function staffPage() {
    const { staff } = await JA.api("/api/admin/staff");
    const err = errorBox();
    const roles = me.role === "owner" ? ["scanner", "manager", "owner"] : ["scanner"];
    const form = h(
      "form",
      {
        class: "box",
        onsubmit: async (e) => {
          e.preventDefault();
          err.show("");
          try {
            await JA.api("/api/admin/staff", formData(form));
            toast("Staff member added");
            route();
          } catch (error) {
            err.show(error.message);
          }
        },
      },
      h("h2", {}, "Add staff"),
      h("p", { class: "muted small" }, "Gate staff get the Scanner role: they can only scan tickets, nothing else."),
      h(
        "div",
        { class: "grid-2" },
        field("Name", h("input", { name: "name", required: true })),
        field("Username", h("input", { name: "username", required: true, autocapitalize: "none" })),
        field("Password", h("input", { name: "password", type: "text", required: true, minlength: 8 }), "At least 8 characters. Give it to them privately."),
        field("Role", h("select", { name: "role" }, roles.map((r) => h("option", { value: r }, r)))),
      ),
      err,
      h("button", { class: "btn btn-gold", type: "submit" }, "Add"),
    );

    const canEdit = (s) => me.role === "owner" || s.role === "scanner";
    shell([
      h("div", { class: "page-head" }, h("h1", {}, "Staff")),
      h(
        "div",
        { class: "box table-wrap" },
        h(
          "table",
          { class: "data" },
          h("thead", {}, h("tr", {}, ["Name", "Username", "Role", "Status", ""].map((x) => h("th", {}, x)))),
          h(
            "tbody",
            {},
            staff.map((s) =>
              h(
                "tr",
                {},
                h("td", {}, s.name),
                h("td", {}, s.username),
                h("td", {}, s.role),
                h("td", {}, s.active ? badge("valid") : badge("void")),
                h(
                  "td",
                  { class: "num" },
                  canEdit(s)
                    ? [
                        h(
                          "button",
                          {
                            class: "btn btn-ghost btn-sm",
                            type: "button",
                            onclick: async () => {
                              const password = prompt(`New password for ${s.name} (at least 8 characters):`);
                              if (!password) return;
                              try {
                                await JA.api(`/api/admin/staff/${s.id}`, { password }, "PUT");
                                toast("Password changed");
                              } catch (error) {
                                alert(error.message);
                              }
                            },
                          },
                          "New password",
                        ),
                        " ",
                        h(
                          "button",
                          {
                            class: "btn btn-ghost btn-sm",
                            type: "button",
                            onclick: async () => {
                              try {
                                await JA.api(`/api/admin/staff/${s.id}`, { active: !s.active }, "PUT");
                                route();
                              } catch (error) {
                                alert(error.message);
                              }
                            },
                          },
                          s.active ? "Switch off" : "Switch on",
                        ),
                      ]
                    : null,
                ),
              ),
            ),
          ),
        ),
      ),
      form,
    ]);
  }

  /* ---------- SMS log & activity ---------- */

  async function smsPage() {
    const { messages } = await JA.api("/api/admin/sms");
    shell([
      h("div", { class: "page-head" }, h("h1", {}, "SMS log")),
      h("p", { class: "muted" }, "The last 100 text messages. In test mode they are listed here instead of being sent."),
      h(
        "div",
        { class: "box table-wrap" },
        h(
          "table",
          { class: "data" },
          h("thead", {}, h("tr", {}, ["When", "To", "Message", "Status"].map((x) => h("th", {}, x)))),
          h(
            "tbody",
            {},
            messages.map((m) =>
              h("tr", {}, h("td", {}, when(m.created_at)), h("td", {}, phone(m.phone)), h("td", {}, m.message), h("td", {}, m.status)),
            ),
          ),
        ),
      ),
    ]);
  }

  async function activityPage() {
    const { entries } = await JA.api("/api/admin/activity");
    shell([
      h("div", { class: "page-head" }, h("h1", {}, "Activity")),
      h("p", { class: "muted" }, "Who changed what: prices, events, refunds, staff and sign-ins."),
      h(
        "div",
        { class: "box table-wrap" },
        h(
          "table",
          { class: "data" },
          h("thead", {}, h("tr", {}, ["When", "Who", "What", "Details"].map((x) => h("th", {}, x)))),
          h(
            "tbody",
            {},
            entries.map((a) =>
              h("tr", {}, h("td", {}, when(a.created_at)), h("td", {}, a.staff || "System"), h("td", {}, a.action), h("td", {}, a.detail)),
            ),
          ),
        ),
      ),
    ]);
  }

  boot();
})();
