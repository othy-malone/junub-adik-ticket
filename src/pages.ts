// Customer-facing pages, rendered on the server so posters and prices show at
// once on slow phones and link previews (WhatsApp, Facebook) get the right poster.
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { FoundOrder } from "./lookup.ts";
import type { Availability, EventRow, OrderRow, TicketRow, TicketTypeRow } from "./tickets.ts";
import { formatDate, formatDateTime, formatTime, kes, maskPhone } from "./util.ts";

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

interface PageMeta {
  title: string;
  description?: string;
  image?: string | null;
  url?: string;
  bodyClass?: string;
  /** The page shows the slogan band itself (under the home video), so the footer leaves it out. */
  sloganShown?: boolean;
}

/** JSON for a <script type="application/json"> block, safe against "</script>" in text. */
export const jsonForScript = (value: unknown) => raw(JSON.stringify(value).replace(/</g, "\\u003c"));

const posterUrl = (event: EventRow) => (event.poster ? `/posters/${event.poster}` : "/img/poster-placeholder.svg");

function logo(): Html {
  return html`<a class="brand" href="/" aria-label="Junub-Adik Ticket home">
    <svg class="brand-mark" viewBox="0 0 40 40" aria-hidden="true">
      <path d="M6 10a4 4 0 0 1 4-4h20a4 4 0 0 1 4 4v5a5 5 0 0 0 0 10v5a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4v-5a5 5 0 0 0 0-10z" />
      <path class="brand-mark-star" d="M20 12.5l2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5-3.6-3.5 5-.7z" />
    </svg>
    <span class="brand-text">Junub-Adik<small>Ticket</small></span>
  </a>`;
}

/** The rolling "Our culture * Our music * ..." band; written twice so the loop is seamless. */
function sloganBand(): Html {
  return html`<div class="footer-banner" aria-hidden="true">
    <div class="footer-banner-track">
      ${[1, 2].map(() => html`<span>Our culture</span><span>Our music</span><span>Our night</span><span>Junub-Adik</span>`)}
    </div>
  </div>`;
}

export function layout(meta: PageMeta, body: Html, scripts: string[] = []): Html {
  const description = meta.description ?? "Tickets for concerts, festivals, church events, conferences and sports in Kenya. Pay with M-Pesa, get your QR ticket instantly.";
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>${meta.title}</title>
        <meta name="description" content="${description}" />
        <meta name="theme-color" content="#120d1c" />
        <meta property="og:site_name" content="Junub-Adik Ticket" />
        <meta property="og:title" content="${meta.title}" />
        <meta property="og:description" content="${description}" />
        ${meta.image ? html`<meta property="og:image" content="${meta.image}" />` : ""}
        ${meta.url ? html`<meta property="og:url" content="${meta.url}" />` : ""}
        <meta name="twitter:card" content="summary_large_image" />
        <link rel="icon" href="/img/icon.svg" type="image/svg+xml" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Anton&family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,800&family=Inter:wght@400;500;600;700&display=swap"
        />
        <link rel="stylesheet" href="/css/site.css?v=8" />
        <link rel="stylesheet" href="/css/theme-junub.css?v=7" />
      </head>
      <body class="${meta.bodyClass ?? ""}">
        <header class="site-header">
          <div class="wrap header-row">
            ${logo()}
            <nav class="header-nav">
              <a href="/#events">Events</a>
              <a href="/tickets" class="pill-link">My tickets</a>
            </nav>
          </div>
        </header>
        <main>${body}</main>
        <footer class="site-footer">
          ${meta.sloganShown ? "" : sloganBand()}
          <div class="wrap footer-grid">
            <div>
              ${logo()}
              <p class="muted">Tickets for Nairobi's best nights, gatherings and games.</p>
            </div>
            <div class="footer-links">
              <a href="/tickets">Find my tickets</a>
              <a href="/#how">How it works</a>
              <a href="/terms">Ticket terms &amp; refunds</a>
            </div>
            <div class="footer-pay">
              <span class="mpesa-badge">M-PESA</span>
              <p class="muted small">Secure payment through Safaricom M-Pesa.</p>
            </div>
          </div>
          <div class="wrap footer-bottom">
            <span>© ${new Date().getFullYear()} Junub-Adik</span>
            <a href="/admin/" class="staff-link">Staff</a>
          </div>
        </footer>
        ${(scripts.length ? ["/js/common.js", ...scripts] : []).map((src) => html`<script src="${src}" defer></script>`)}
      </body>
    </html>`;
}

/* ---------------- Home ---------------- */

export interface EventCard {
  event: EventRow;
  fromPrice: number | null;
  onSale: boolean;
}

function statusRibbon(event: EventRow): Html | string {
  if (event.status === "cancelled") return html`<span class="ribbon ribbon-bad">Cancelled</span>`;
  if (event.status === "postponed") return html`<span class="ribbon ribbon-warn">Postponed</span>`;
  return "";
}

function dateChip(iso: string): Html {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-KE", { timeZone: "Africa/Nairobi", day: "numeric" }).format(d);
  const month = new Intl.DateTimeFormat("en-KE", { timeZone: "Africa/Nairobi", month: "short" }).format(d);
  return html`<span class="date-chip"><b>${day}</b>${month}</span>`;
}

/** Full-width banner: the next event's YouTube video plays silently, looping, behind its name. */
function videoBanner({ event, onSale }: EventCard): Html {
  const id = event.video;
  const src =
    `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&loop=1&playlist=${id}` +
    "&controls=0&playsinline=1&rel=0&modestbranding=1&disablekb=1&iv_load_policy=3&enablejsapi=1";
  return html`<section class="video-banner">
    <div class="video-banner-media" style="background-image:url('https://i.ytimg.com/vi/${id}/maxresdefault.jpg'), url('https://i.ytimg.com/vi/${id}/mqdefault.jpg')">
      <iframe src="${src}" title="${event.title} video" allow="autoplay; encrypted-media; picture-in-picture" referrerpolicy="strict-origin-when-cross-origin" tabindex="-1" aria-hidden="true"></iframe>
    </div>
    <div class="wrap video-banner-copy">
      <span class="eyebrow">${event.category} · Next up</span>
      <p class="video-banner-title">${event.title}</p>
      <p class="video-banner-when">${formatDate(event.starts_at)} | ${event.venue} | ${event.city}</p>
      <div class="video-banner-actions">
        <a class="btn btn-primary btn-lg" href="/e/${event.slug}">${onSale ? "Get tickets" : "View event"}</a>
        <a class="btn btn-ghost btn-lg" href="https://www.youtube.com/watch?v=${id}" target="_blank" rel="noopener">
          <svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
          Watch full video
        </a>
        <button type="button" class="sound-toggle" id="sound-toggle" aria-pressed="false">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9z" /><path class="sound-waves" d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" /></svg>
          <span class="sound-label">Sound on</span>
        </button>
      </div>
    </div>
  </section>`;
}

export function homePage(cards: EventCard[], publicUrl: string): Html {
  const [featured, ...rest] = cards;
  const hero = featured
    ? html`<section class="hero">
        <div class="hero-bg" style="background-image:url('${posterUrl(featured.event)}')"></div>
        <div class="wrap hero-grid">
          <div class="poster-motion">
            <a class="hero-poster" href="/e/${featured.event.slug}">
              <img src="${posterUrl(featured.event)}" alt="${featured.event.title} poster" />
              ${statusRibbon(featured.event)}
            </a>
          </div>
          <div class="hero-copy">
            <span class="eyebrow">${featured.event.category} · Next up</span>
            <h1>${featured.event.title}</h1>
            ${featured.event.tagline ? html`<p class="lead">${featured.event.tagline}</p>` : ""}
            <ul class="facts">
              <li><span class="fact-label">When</span>${formatDateTime(featured.event.starts_at)}</li>
              <li><span class="fact-label">Where</span>${featured.event.venue}, ${featured.event.city}</li>
              ${featured.fromPrice !== null
                ? html`<li><span class="fact-label">Tickets</span>From ${kes(featured.fromPrice)}</li>`
                : ""}
            </ul>
            <a class="btn btn-primary btn-lg" href="/e/${featured.event.slug}">
              ${featured.onSale ? "Get tickets" : "View event"}
            </a>
          </div>
        </div>
      </section>`
    : html`<section class="hero hero-empty">
        <div class="wrap">
          <span class="eyebrow">Junub-Adik Ticket</span>
          <h1>Big nights are coming.</h1>
          <p class="lead">New events will be announced here soon. Check back shortly.</p>
        </div>
      </section>`;

  return layout(
    {
      title: "Junub-Adik Ticket | Event tickets with M-Pesa",
      url: publicUrl,
      image: featured ? publicUrl + posterUrl(featured.event) : null,
      sloganShown: Boolean(featured?.event.video),
    },
    html`${featured?.event.video ? html`${videoBanner(featured)}<div class="slogan-band">${sloganBand()}</div>` : ""}${hero}
      <section class="wrap section" id="events">
        <div class="section-head">
          <h2>${rest.length ? "More events" : "Upcoming events"}</h2>
        </div>
        ${cards.length === 0
          ? html`<p class="muted">No events on sale right now.</p>`
          : html`<div class="event-grid">
              ${(rest.length ? rest : cards).map(
                ({ event, fromPrice, onSale }) => html`<a class="event-card" href="/e/${event.slug}">
                  <div class="event-card-poster">
                    <img src="${posterUrl(event)}" alt="${event.title} poster" loading="lazy" />
                    ${dateChip(event.starts_at)} ${statusRibbon(event)}
                  </div>
                  <div class="event-card-body">
                    <span class="eyebrow">${event.category}</span>
                    <h3>${event.title}</h3>
                    <p class="muted">${event.venue}, ${event.city} · ${formatTime(event.starts_at)}</p>
                    <div class="event-card-foot">
                      ${fromPrice !== null ? html`<span class="price">From ${kes(fromPrice)}</span>` : html`<span></span>`}
                      <span class="link-arrow">${onSale ? "Get tickets" : "Details"} →</span>
                    </div>
                  </div>
                </a>`,
              )}
            </div>`}
      </section>
      <section class="wrap section how" id="how">
        <h2>How it works</h2>
        <ol class="steps">
          <li><b>1</b><h3>Pick your tickets</h3><p>Choose Early Bird, Regular or VIP and how many.</p></li>
          <li><b>2</b><h3>Pay with M-Pesa</h3><p>A prompt pops up on your phone. Enter your PIN, that's it.</p></li>
          <li><b>3</b><h3>Get your QR ticket</h3><p>It shows instantly and we SMS you a link. Show it at the gate.</p></li>
        </ol>
      </section>`,
    [...(featured ? ["/js/poster-motion.js"] : []), ...(featured?.event.video ? ["/js/video-banner.js"] : [])],
  );
}

/* ---------------- Event ---------------- */

export interface TypeView {
  type: TicketTypeRow;
  availability: Availability;
}

const SALE_LABEL: Record<string, string> = {
  not_started: "Not on sale yet",
  ended: "Sales ended",
  sold_out: "Sold out",
  off: "Not available",
};

export function eventPage(event: EventRow, types: TypeView[], publicUrl: string, simulator: boolean): Html {
  const purchasable = types.filter((t) => t.availability.state === "on_sale");
  const data = {
    eventId: event.id,
    simulator,
    types: purchasable.map(({ type, availability }) => ({
      id: type.id,
      name: type.name,
      price: type.price,
      max: Math.min(type.max_per_order, availability.remaining ?? type.max_per_order),
    })),
  };
  const statusBanner =
    event.status === "cancelled"
      ? html`<div class="banner banner-bad"><b>This event has been cancelled.</b> ${event.status_note}</div>`
      : event.status === "postponed"
        ? html`<div class="banner banner-warn"><b>This event has been postponed.</b> ${event.status_note}</div>`
        : "";

  return layout(
    {
      title: `${event.title} | ${formatDate(event.starts_at)} | Junub-Adik Ticket`,
      description: `${event.title} at ${event.venue}, ${event.city} on ${formatDateTime(event.starts_at)}. Buy tickets with M-Pesa.`,
      image: publicUrl + posterUrl(event),
      url: `${publicUrl}/e/${event.slug}`,
      bodyClass: "has-buy-bar",
    },
    html`<div class="event-backdrop" style="background-image:url('${posterUrl(event)}')"></div>
      <div class="wrap event-layout">
        <aside class="event-poster-col">
          <div class="poster-motion">
            <img class="event-poster" src="${posterUrl(event)}" alt="${event.title} poster" />
          </div>
        </aside>
        <article class="event-main">
          ${statusBanner}
          <span class="eyebrow">${event.category}</span>
          <h1>${event.title}</h1>
          ${event.tagline ? html`<p class="lead">${event.tagline}</p>` : ""}
          <ul class="facts facts-cards">
            <li><span class="fact-label">Date</span>${formatDate(event.starts_at)}</li>
            <li>
              <span class="fact-label">Time</span>${formatTime(event.starts_at)}
              ${event.gates_open_at ? html`<small>Gates open ${formatTime(event.gates_open_at)}</small>` : ""}
            </li>
            <li><span class="fact-label">Venue</span>${event.venue}<small>${event.city}</small></li>
          </ul>

          <section class="ticket-picker" id="tickets" aria-labelledby="tickets-heading">
            <h2 id="tickets-heading">Tickets</h2>
            ${types.length === 0 ? html`<p class="muted">Tickets will be announced soon.</p>` : ""}
            ${types.map(
              ({ type, availability }) => html`<div class="ticket-row ${availability.state === "on_sale" ? "" : "is-off"}" data-type="${type.id}">
                <div class="ticket-info">
                  <h3>${type.name}</h3>
                  ${type.description ? html`<p class="muted small">${type.description}</p>` : ""}
                  ${availability.state === "on_sale" && type.sales_end
                    ? html`<p class="small deadline">Until ${formatDateTime(type.sales_end)}</p>`
                    : ""}
                  ${availability.state === "on_sale" && availability.remaining !== null && availability.remaining <= 50
                    ? html`<p class="small deadline">Only ${availability.remaining} left</p>`
                    : ""}
                </div>
                <div class="ticket-price">${kes(type.price)}</div>
                <div class="ticket-qty">
                  ${availability.state === "on_sale"
                    ? html`<div class="stepper">
                        <button type="button" class="step" data-step="-1" aria-label="One fewer ${type.name}">−</button>
                        <output aria-live="polite">0</output>
                        <button type="button" class="step" data-step="1" aria-label="One more ${type.name}">+</button>
                      </div>`
                    : html`<span class="tag">${SALE_LABEL[availability.state]}</span>`}
                </div>
              </div>`,
            )}
          </section>

          ${purchasable.length
            ? html`<section class="checkout card" id="checkout" hidden>
                <form id="checkout-form" novalidate>
                  <h2>Pay with M-Pesa</h2>
                  <div class="summary" id="summary"></div>
                  <label class="field">
                    <span>M-Pesa phone number</span>
                    <input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="0712 345 678" required />
                    <small class="muted">The payment prompt goes to this phone. Your ticket link is sent here too.</small>
                  </label>
                  <label class="field">
                    <span>Email <em class="muted">(optional)</em></span>
                    <input name="email" type="email" autocomplete="email" placeholder="you@example.com" />
                  </label>
                  <label class="check">
                    <input name="agree" type="checkbox" required />
                    <span>I agree to the <a href="#policy">ticket and refund terms</a>.</span>
                  </label>
                  <p class="form-error" id="checkout-error" role="alert" hidden></p>
                  <button class="btn btn-mpesa btn-lg btn-block" type="submit" id="pay-button">Pay with M-Pesa</button>
                </form>
                <div class="waiting" id="waiting" hidden>
                  <div class="phone-pulse" aria-hidden="true"></div>
                  <h2>Check your phone</h2>
                  <p>We sent an M-Pesa prompt to <b id="waiting-phone"></b>.<br />Enter your M-Pesa PIN to pay <b id="waiting-amount"></b>.</p>
                  <p class="muted small" id="waiting-hint">Waiting for payment… keep this page open.</p>
                  <div class="simulator" id="simulator" hidden>
                    <p class="small"><b>Test mode</b> - no real money. Pretend to be the customer:</p>
                    <button type="button" class="btn btn-mpesa" data-simulate="paid">Customer paid</button>
                    <button type="button" class="btn btn-ghost" data-simulate="cancelled">Customer cancelled</button>
                  </div>
                </div>
                <div class="failed" id="failed" hidden>
                  <h2>Payment not completed</h2>
                  <p id="failed-reason"></p>
                  <button type="button" class="btn btn-mpesa btn-block" id="retry-button">Try again</button>
                  <button type="button" class="btn btn-ghost btn-block" id="change-button">Change phone number</button>
                </div>
              </section>`
            : ""}

          ${event.description
            ? html`<section class="about"><h2>About</h2>${event.description.split(/\n{2,}/).map((p) => html`<p>${p}</p>`)}</section>`
            : ""}
          <section class="about" id="policy">
            <h2>Ticket &amp; refund terms</h2>
            <p>${event.refund_policy || "Tickets are valid for one entry. If the event is cancelled you will be refunded. If it is postponed your ticket stays valid for the new date. Other refunds follow our ticket terms."}</p>
            <p class="small"><a href="/terms">Read the full ticket terms</a></p>
          </section>
        </article>
      </div>
      ${purchasable.length
        ? html`<div class="buy-bar" id="buy-bar">
            <div class="wrap buy-bar-wrap">
              <div class="buy-bar-row">
                <div class="buy-sum">
                  <span class="buy-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2.5a2.5 2.5 0 0 0 0 5V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2.5a2.5 2.5 0 0 0 0-5z" /><path d="M14 5v14" stroke-dasharray="2 2.2" /></svg>
                  </span>
                  <div class="buy-text"><span class="muted small" id="buy-count">No tickets selected</span><b id="buy-total">KES 0</b></div>
                </div>
                <div class="buy-action">
                  <span class="buy-secure muted small">Pay with <span class="mpesa-word">M-PESA</span></span>
                  <button type="button" class="btn btn-primary" id="continue-button" disabled>Continue <span aria-hidden="true">→</span></button>
                </div>
              </div>
            </div>
          </div>`
        : ""}
      <script type="application/json" id="event-data">${jsonForScript(data)}</script>`,
    ["/js/poster-motion.js", "/js/event.js"],
  );
}

/* ---------------- Ticket ---------------- */

export interface TicketView {
  ticket: TicketRow;
  qrSvg: string;
}

export function ticketPage(
  event: EventRow,
  order: OrderRow,
  tickets: TicketView[],
  lines: { name: string; unit_price: number; quantity: number }[],
): Html {
  const meta = { title: `Your tickets | ${event.title}`, bodyClass: "ticket-body" };

  if (order.status === "pending" || order.status === "failed" || order.status === "expired") {
    const waiting = order.status === "pending";
    return layout(
      meta,
      html`<section class="wrap narrow section">
          <div class="card center">
            ${waiting
              ? html`<div class="phone-pulse" aria-hidden="true"></div>
                  <h1>Waiting for your payment</h1>
                  <p>Approve the M-Pesa prompt on ${maskPhone(order.phone)}. This page updates by itself.</p>`
              : html`<h1>No payment received</h1>
                  <p>${order.status === "expired" ? "This order timed out before payment." : order.failure_reason || "The payment did not go through."}
                    No money was taken for these tickets.</p>
                  <a class="btn btn-primary" href="/e/${event.slug}">Buy tickets again</a>`}
            <p class="muted small">Order ${order.ref}</p>
          </div>
        </section>
        ${waiting ? html`<script type="application/json" id="order-data">${jsonForScript({ token: order.access_token })}</script>` : ""}`,
      waiting ? ["/js/order-wait.js"] : [],
    );
  }

  const refunded = order.status === "refunded";
  return layout(
    meta,
    html`<section class="wrap narrow section">
      <div class="ticket-hero ${refunded ? "is-refunded" : ""}">
        ${refunded
          ? html`<h1>These tickets were refunded</h1><p>They can no longer be used for entry.</p>`
          : html`<span class="eyebrow">Payment received</span>
              <h1>You're going to ${event.title}!</h1>
              <p>Show ${tickets.length > 1 ? "each QR code" : "this QR code"} at the gate. Screenshot it or keep the SMS link in case the network is slow.</p>`}
      </div>
      <div class="ticket-list">
        ${tickets.map(
          ({ ticket, qrSvg }) => html`<article class="ticket ticket-${ticket.status}">
            <div class="ticket-top">
              <div>
                <span class="eyebrow">${event.category}</span>
                <h2>${event.title}</h2>
                <p class="muted small">${formatDateTime(event.starts_at)}<br />${event.venue}, ${event.city}</p>
              </div>
              <span class="ticket-type">${ticket.label}</span>
            </div>
            <div class="ticket-tear" aria-hidden="true"></div>
            <div class="ticket-qr">
              ${raw(qrSvg)}
              ${ticket.status === "used" ? html`<span class="stamp">Used</span>` : ""}
              ${ticket.status === "void" ? html`<span class="stamp stamp-bad">Void</span>` : ""}
            </div>
            <p class="ticket-ref">Order ${order.ref}</p>
          </article>`,
        )}
      </div>
      <div class="card receipt">
        <h2>Receipt</h2>
        <table>
          ${lines.map((l) => html`<tr><td>${l.quantity} × ${l.name}</td><td>${kes(l.unit_price * l.quantity)}</td></tr>`)}
          <tr class="total"><td>Total paid</td><td>${kes(order.total)}</td></tr>
        </table>
        <p class="muted small">Paid ${order.paid_at ? formatDateTime(order.paid_at) : ""} from ${maskPhone(order.phone)} · Order ${order.ref}</p>
        <button type="button" class="btn btn-ghost" data-print>Print / save as PDF</button>
      </div>
    </section>`,
    ["/js/ticket.js"],
  );
}

/* ---------------- Find my tickets ---------------- */

export function findPage(): Html {
  return layout(
    { title: "Find my tickets | Junub-Adik Ticket" },
    html`<section class="wrap narrow section">
      <div class="card">
        <h1>Find my tickets</h1>
        <p class="muted">Enter the phone number you paid with. We'll SMS you a 6-digit code.</p>
        <form id="find-phone" novalidate>
          <label class="field">
            <span>Phone number</span>
            <input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="0712 345 678" required />
          </label>
          <button class="btn btn-primary btn-block" type="submit">Send code</button>
        </form>
        <form id="find-code" hidden novalidate>
          <label class="field">
            <span>6-digit code</span>
            <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" required />
          </label>
          <button class="btn btn-primary btn-block" type="submit">Show my tickets</button>
          <button class="btn btn-ghost btn-block" type="button" id="find-restart">Use another number</button>
        </form>
        <p class="form-note" id="find-note" role="status" hidden></p>
        <div id="find-results"></div>
      </div>
    </section>`,
    ["/js/find.js"],
  );
}

export function foundOrdersJson(orders: FoundOrder[]) {
  return orders.map((o) => ({
    ref: o.ref,
    url: `/t/${o.access_token}`,
    status: o.status,
    total: kes(o.total),
    title: o.title,
    when: formatDateTime(o.starts_at),
    venue: o.venue,
  }));
}

/* ---------------- Terms & errors ---------------- */

export function termsPage(): Html {
  return layout(
    { title: "Ticket terms & refunds | Junub-Adik Ticket" },
    html`<section class="wrap narrow section prose">
      <h1>Ticket terms &amp; refunds</h1>
      <h2>Your ticket</h2>
      <p>Each QR code lets one person in, once. The first scan at the gate uses it, so don't share screenshots of your QR code. Copies of a used ticket will be refused.</p>
      <h2>Payment</h2>
      <p>Tickets are paid with M-Pesa. Your ticket is only issued after Safaricom confirms the payment. If money left your M-Pesa but you got no ticket, use <a href="/tickets">Find my tickets</a> or contact us with your M-Pesa message.</p>
      <h2>Cancelled events</h2>
      <p>If an event is cancelled you will be refunded the ticket price to the M-Pesa number you paid with. We will contact you by SMS.</p>
      <h2>Postponed events</h2>
      <p>If an event moves to a new date we will tell you by SMS. Your ticket stays valid for the new date. Refund options for postponed events are announced with the new date, in line with Kenyan consumer law.</p>
      <h2>Other refunds</h2>
      <p>Refund requests for other reasons follow the policy shown on each event's page. Contact us with your order number (it starts with JA-).</p>
    </section>`,
  );
}

export function notFoundPage(): Html {
  return layout(
    { title: "Not found | Junub-Adik Ticket" },
    html`<section class="wrap narrow section center">
      <h1>We couldn't find that page</h1>
      <p class="muted">The link may be old or mistyped.</p>
      <a class="btn btn-primary" href="/">See all events</a>
    </section>`,
  );
}
