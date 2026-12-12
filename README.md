# Bk_Luxury Worldwide store

The shop, **Top Members** (by invite or paid) and a full **admin portal**, in one small app.

- **Shop:** `/`, with the 3D ring, models that turn front to back, Shop the Look, search, saved items, bag, checkout and the invoice receipt.
- **Admin:** `/admin/`, with the dashboard, orders, products and pictures, members and invite codes, and settings.
- **Server:** `server/server.js`, Node.js 22.13 or newer. It needs **no npm packages** and keeps its data in one SQLite file.

Opened without the server (for example, as a static preview), the shop still works. It reads `catalog.json`, and orders end with "Copy order details" or WhatsApp. Members and admin need the server.

## Run it on your computer

```bash
node server/server.js create-admin you@example.com "a-strong-password"
```

```bash
npm start
```

Open http://localhost:8080 for the shop and http://localhost:8080/admin/ for the admin.
On the first start, the 26 products are copied from `catalog.json` into the database (`data/bk.db`). From then on, edit products in the admin, not in `catalog.json`.

## Settings (environment variables)

| Variable | What it does |
|---|---|
| `PORT` | Port to listen on (default `8080`) |
| `DATA_DIR` | Where the database and uploaded pictures live (default `./data`). **Put this on a persistent disk.** |
| `BASE_URL` | Your public address, e.g. `https://bkluxury.com` (used for payment returns and secure cookies) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Creates the first admin on the first start, if there is none yet |
| `PAYSTACK_SECRET_KEY` | Optional. Lets paid membership take cards; orders always go through WhatsApp |

## Payments (WhatsApp)

Customers pay on WhatsApp. At checkout the button reads **Pay on WhatsApp**:
1. The order is saved, with the server's prices, the member discount and delivery.
2. WhatsApp opens a chat with your number holding the order number, the pieces, the total and the customer's address.
3. You reply with your account details. Once the money is in, open the order in the admin and set **Payment → Paid**.

Set your number in **Admin → Settings → WhatsApp number**, with the country code and no `+` (e.g. `2348012345678`). Until it is set, the button reads "Place order" and you contact customers yourself.

Paid membership works the same way: set a **Membership price** above 0, and the shop shows "Join for ₦X". That opens WhatsApp with the shopper's name and email. When they have paid, make them an invite code in **Top Members** and send it back.

The shop also works with no server at all, as static files (see "Static hosting" below). There, the WhatsApp number, delivery fees and membership price come from the `store` and `members` blocks at the top of `catalog.json`.

The Paystack code is still in the server for later, but checkout always goes through WhatsApp. If you set `PAYSTACK_SECRET_KEY` (plus `BASE_URL` and the webhook `https://YOUR-DOMAIN/api/paystack/webhook`), only paid membership switches to card.

## Put it online

It needs a host that runs Node.js and has a **persistent disk** for `DATA_DIR`. Netlify and other static hosts can't run it.

- **Render:** a Web Service from this folder.
  - Start command: `node server/server.js`.
  - Add a Disk mounted at `/data` and set `DATA_DIR=/data`.
- **Railway** or **Fly.io:** use the included `Dockerfile` and attach a volume at `/data`.
- **Any VPS** with Node 22: run `npm start` behind Nginx or Caddy for HTTPS.

Then set `BASE_URL`, create your admin (the `create-admin` command above, or the `ADMIN_EMAIL` and `ADMIN_PASSWORD` variables), and point your domain at it.

**Back up `DATA_DIR`.** It holds every order, member and uploaded picture.

### Base44

Base44 builds apps on its own backend: its database and its serverless functions. It can import a GitHub repo, but I couldn't confirm that it runs a custom Node server like `server/server.js`, which needs a disk for its SQLite file. So there are two ways to use it:
- **Shop only (simplest):** host the static files: `index.html`, `catalog.json` and `p/`. Checkout and WhatsApp payment work. The admin portal, accounts and Top Members sign-in need the server, so they won't. Edit products and settings in `catalog.json`.
- **Full store:** run the server on Render or Railway (above), and point your domain, or a Base44 link, at it.

### Static hosting

Any static host (GitHub Pages, Netlify, Base44's front end) can serve `index.html`, `catalog.json` and `p/`. The shop sees that `api/store` is missing and runs from `catalog.json`. Before uploading, put your WhatsApp number in `catalog.json` → `store.whatsapp`.

## How Top Members works

- **Invite:** in the admin, go to **Top Members → + Invite code**. Choose how many times it can be used and when it expires, then send it on WhatsApp or by email from the same screen.
- **Request an invite:** shoppers fill in a short form in the shop. In the admin, open **Requests → Approve** to make a single-use code, valid for 30 days, ready to send.
- **Paid:** shoppers tap "Join for ₦X", which opens WhatsApp. When they have paid, send them an invite code. With Paystack switched on, they pay by card instead and the membership renews by itself.
- **Benefits:**
  - the member discount (default 10%, set in Settings) is applied by the server at checkout;
  - **members-only** pieces;
  - **early access** pieces, which open to everyone after a date you pick on the product;
  - a member card and order history.
- Revoke, extend or make a membership lifetime from the members table.

## Check it works

```bash
npm test
```

This starts the store on a throwaway database with a fake Paystack, then runs 22 checks, among them:
- orders, server-side prices and stock;
- invites, requests and paid membership;
- forged webhooks;
- cross-site requests and the login rate limit.

## Files

```
index.html        the shop
admin/index.html  the admin portal
catalog.json      starting catalogue (products, looks, ring order)
p/                product and model pictures
server/server.js  API, database, payments, static files
server/test.js    end-to-end checks
model-kit/        prompts and reference sheets for making more model photos
```
