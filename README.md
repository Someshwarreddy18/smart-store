# Smart Store — Unified App

This is the single Smart Store codebase to keep using as the project grows.

## What works now

- Phone camera barcode scanning (when published over HTTPS)
- USB barcode scanner input on a computer
- Manual barcode entry
- Saved store price lookup with a large price display
- Search by name, brand, category or barcode
- Free Open Food Facts lookup for unknown packaged-food barcodes
- Manual fallback for products not found in Open Food Facts
- Product name, brand, size, category, selling price and optional cost price
- Product image URL or phone photo
- Inventory quantity and low-stock threshold
- Stock receiving, damage, manual adjustments and exact stock counts
- Inventory audit/history
- Full JSON backup/restore
- Installable PWA / Add to Home Screen
- Local-first operation: saved products and prices remain available without a backend server

## Why this is not throwaway work

The local database already reserves these stores:

- `products`
- `movements`
- `sales`
- `settings`

The future computer POS will use the same product IDs, barcodes, prices and inventory. Billing/receipt/daily-close features can be added to this same app. When a central Java/Spring Boot + PostgreSQL store server is introduced, the existing JSON backup becomes the migration/import source so products do not need to be re-entered.

## Use on a phone now

For camera access, publish the files to an HTTPS site such as GitHub Pages. Once published:

1. Open the HTTPS site in Safari/Chrome.
2. Allow camera access.
3. Tap **Scan barcode**.
4. If a product is already saved, the store price appears immediately.
5. If it is new, the app tries Open Food Facts and then asks you to enter the store selling price once.
6. Use **Add to Home Screen** to make it behave like an app.

## Publish with GitHub Pages

1. Create a public GitHub repository named `smart-store`.
2. Upload all files/folders from this package to the repository root.
3. Open **Settings → Pages**.
4. Choose **Deploy from a branch**.
5. Select `main` and `/ (root)`.
6. Save and wait for the GitHub Pages HTTPS URL.
7. Open that URL on the phone.

## Important data rule

Until a shared store server is added, data is stored on the device/browser. Use **More → Download full backup** regularly. That backup is also the migration path to the later centralized POS system.

## Future modules in this same app

- Shopping cart and checkout
- Tax configuration
- Cash/card payment recording
- Receipt printing
- Sales-driven automatic stock deduction
- Returns/refunds
- End-of-day close
- Daily/weekly/monthly reports
- Central Spring Boot API + PostgreSQL
- Multi-device synchronization
- Optional Redis/Kafka modules when useful

No product/barcode/price re-entry is required when these modules are added; the current data model is the foundation.
