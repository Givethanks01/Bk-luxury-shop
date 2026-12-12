# Bk_Luxury Worldwide — shop

The live shop as plain files: open `index.html` and it runs. No build step.

- `index.html`: the whole shop: models, products, bag, checkout.
- `catalog.json`: products, prices, looks, and store settings: WhatsApp number (`store.whatsapp`), delivery fees, exchange rates, Top Members.
- `p/`: pictures.

Checkout opens WhatsApp with the customer's order, so payment is arranged in the chat.

To change a price or a product, edit `catalog.json` and commit. The site updates on the next deploy.

The full store (admin portal, Top Members accounts, saved orders) needs the Node server from the main project.
