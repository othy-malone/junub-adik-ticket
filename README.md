# Junub-Adik Ticket

Event tickets for Kenya, paid with M-Pesa. Customers pick tickets, approve an
M-Pesa prompt on their phone, and get QR tickets on screen and by SMS. Staff
scan the QR codes at the gate with their own phones.

## Screenshots

Taken in test mode (payment simulator, no real money or SMS).

![Home page: the next event with the artist video playing behind it](docs/screenshots/home-video.jpg)

| Event page | Pick tickets |
|---|---|
| ![Event page](docs/screenshots/event.jpg) | ![Ticket types and quantities](docs/screenshots/pick-tickets.jpg) |
| **M-Pesa prompt (test mode)** | **QR tickets after payment** |
| ![M-Pesa prompt](docs/screenshots/mpesa-prompt.jpg) | ![QR tickets](docs/screenshots/qr-tickets.jpg) |
| **Admin: event dashboard** | **Admin: orders** |
| ![Admin event dashboard](docs/screenshots/admin-event.jpg) | ![Admin orders](docs/screenshots/admin-orders.jpg) |

## Start it

Needs Node.js 24 or newer.

```
npm install            # first time only
copy .env.example .env # first time only, then edit .env
npm run staff:add      # first time only: creates the owner account
npm start              # http://localhost:4600
```

Optional: `npm run demo:event` creates the 11 December event (Early Bird KES 1,500
until 8 Dec, Regular KES 2,000, VIP KES 3,500) to edit in the admin.

| Page | Who |
|---|---|
| `/` | Customers: events and posters |
| `/tickets` | Customers: find my tickets (phone + SMS code) |
| `/admin/` | Owner and managers |
| `/scan/` | Gate staff (camera needs https on the live site) |

## Test mode vs live

`.env` starts in **test mode**: `PAYMENTS=simulator`, `SMS=console`. No money
moves. The checkout shows "Customer paid / cancelled" buttons, and SMS appear
in the admin's **SMS log**.

To go live with M-Pesa:

1. Get a Paybill or Till from Safaricom for Junub-Adik.
2. Create an app on https://developer.safaricom.co.ke (M-Pesa Express), test in
   the sandbox first (`MPESA_ENV=sandbox`), then apply to go live.
3. Fill in the `MPESA_*` lines in `.env`, set `PAYMENTS=mpesa`, a long random
   `MPESA_CALLBACK_SECRET`, and `PUBLIC_URL=https://your-domain`.
4. The server must be on the internet over https so Safaricom can reach
   `/api/mpesa/callback/<secret>`.

## Rules the code keeps

- A ticket is only created after M-Pesa confirms payment. Never on "pending".
- Each order keeps the price it was sold at. Price changes affect new orders only.
- Ticket types can stop selling at a date (e.g. Early Bird), editable in the admin.
- A QR code gets in once. Two gate phones scanning it at the same moment: one gets
  VALID, the other ALREADY USED.
- Refunds are paid back outside the system (e.g. M-Pesa reversal), then recorded
  in the admin, which cancels the tickets.
- Every price change, event change, refund and staff change is in **Activity**.

## Tests

```
npm test
```

## Backup

```
npm run backup                     # to C:\Users\<you>\Backups\Junub-Adik Ticket
npm run backup -- "E:\Other place"  # or anywhere else
```

Copies the code, `.env` and a safe snapshot of the database and posters.
