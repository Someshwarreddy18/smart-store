(() => {
  'use strict';

  const DB_NAME = 'smart-store-db';
  const DB_VERSION = 1;
  const APP_SCHEMA = 1;
  const OFF_FIELDS = 'product_name,product_name_en,brands,quantity,categories,image_front_small_url,image_front_url';

  let db;
  let scanner = null;
  let currentStockProductId = null;
  let deferredInstallPrompt = null;
  let usbBuffer = '';
  let usbLastKeyAt = 0;

  const $ = id => document.getElementById(id);
  const safe = value => String(value ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
  const normalizeBarcode = value => String(value || '').trim().replace(/\s+/g, '');
  const uid = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const now = () => new Date().toISOString();
  const toCents = value => Math.round((Number(value) || 0) * 100);
  const fromCents = cents => ((Number(cents) || 0) / 100).toFixed(2);
  const money = cents => new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'}).format((Number(cents) || 0) / 100);
  const formatDate = iso => { try { return new Date(iso).toLocaleString(); } catch { return iso || ''; } };

  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = event => {
        const database = event.target.result;
        if (!database.objectStoreNames.contains('products')) {
          const store = database.createObjectStore('products', {keyPath:'id'});
          store.createIndex('barcode', 'barcode', {unique:true});
          store.createIndex('name', 'name', {unique:false});
        }
        if (!database.objectStoreNames.contains('movements')) {
          const store = database.createObjectStore('movements', {keyPath:'id'});
          store.createIndex('productId', 'productId', {unique:false});
          store.createIndex('createdAt', 'createdAt', {unique:false});
        }
        if (!database.objectStoreNames.contains('sales')) {
          const store = database.createObjectStore('sales', {keyPath:'id'});
          store.createIndex('createdAt', 'createdAt', {unique:false});
        }
        if (!database.objectStoreNames.contains('settings')) {
          database.createObjectStore('settings', {keyPath:'key'});
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function tx(storeName, mode='readonly') { return db.transaction(storeName, mode).objectStore(storeName); }
  function requestPromise(req) { return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); }); }
  function getAll(store) { return requestPromise(tx(store).getAll()); }
  function getOne(store, key) { return requestPromise(tx(store).get(key)); }
  function putOne(store, value) { return requestPromise(tx(store, 'readwrite').put(value)); }
  function deleteOne(store, key) { return requestPromise(tx(store, 'readwrite').delete(key)); }
  function clearStore(store) { return requestPromise(tx(store, 'readwrite').clear()); }
  function getByIndex(store, indexName, key) { return requestPromise(tx(store).index(indexName).get(key)); }

  async function setting(key, fallback='') {
    const row = await getOne('settings', key);
    return row?.value ?? fallback;
  }
  async function setSetting(key, value) { await putOne('settings', {key, value}); }

  function productImage(product, className='product-img') {
    if (product.image) return `<img class="${className}" src="${safe(product.image)}" alt="" onerror="this.style.display='none'">`;
    return `<div class="${className}" style="display:grid;place-items:center;font-size:28px">▦</div>`;
  }

  async function productByBarcode(barcode) {
    const code = normalizeBarcode(barcode);
    return code ? getByIndex('products', 'barcode', code) : null;
  }

  async function switchPage(id) {
    document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === id));
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.target === id));
    if (id === 'productsPage') await renderProducts();
    if (id === 'stockPage') await renderInventory();
    if (id === 'morePage') await renderSettings();
  }

  async function showResult(product) {
    $('result').innerHTML = `
      <div class="result-card">
        ${productImage(product)}
        <h2>${safe(product.name)}</h2>
        <div class="result-price">${money(product.priceCents)}</div>
        <div class="result-meta">
          ${safe([product.brand, product.size].filter(Boolean).join(' • '))}
          ${product.brand || product.size ? '<br>' : ''}
          Barcode: ${safe(product.barcode)} • Stock: ${safe(product.stock ?? 0)}
        </div>
        <div class="actions">
          <button class="secondary" data-edit-product="${safe(product.id)}">Edit</button>
          <button class="secondary" data-stock-product="${safe(product.id)}">Stock</button>
          <button class="primary" id="scanAnotherBtn">Scan another</button>
        </div>
      </div>`;
    $('barcodeInput').value = product.barcode;
    $('scanAnotherBtn').onclick = startScan;
    bindDynamicButtons($('result'));
  }

  async function lookupBarcode(raw) {
    const code = normalizeBarcode(raw);
    if (!code) return toast('Enter or scan a barcode');
    const local = await productByBarcode(code);
    if (local) {
      await showResult(local);
      return;
    }
    await prepareUnknownProduct(code);
  }

  async function prepareUnknownProduct(code) {
    openProductForm({barcode: code, stock: 0, lowStockThreshold: 5});
    $('lookupStatus').textContent = 'Not saved yet. Checking the free Open Food Facts database…';
    try {
      const url = `https://world.openfoodfacts.org/api/v3.6/product/${encodeURIComponent(code)}.json?fields=${OFF_FIELDS}`;
      const response = await fetch(url, {headers:{'Accept':'application/json'}});
      if (!response.ok) throw new Error('lookup failed');
      const data = await response.json();
      const p = data.product || {};
      const name = p.product_name_en || p.product_name || '';
      if (name) {
        $('formName').value = name;
        $('formBrand').value = p.brands || '';
        $('formSize').value = p.quantity || '';
        $('formCategory').value = (p.categories || '').split(',')[0] || '';
        $('formImage').value = p.image_front_url || p.image_front_small_url || '';
        updateImagePreview();
        $('lookupStatus').textContent = 'Product details found. Enter your store selling price, confirm the details, then save.';
      } else {
        $('lookupStatus').textContent = 'Not found in the free database. Enter the product name and store price once; future scans will use your saved record.';
      }
    } catch (error) {
      $('lookupStatus').textContent = 'Online lookup is unavailable right now. Enter the product name and store price once; the saved product works offline afterward.';
    }
  }

  async function renderSearchResults(query) {
    const box = $('searchResults');
    const q = String(query || '').trim().toLowerCase();
    if (!q) { box.innerHTML = ''; return; }
    const products = await getAll('products');
    const hits = products.filter(p => [p.name,p.brand,p.barcode,p.category,p.size].join(' ').toLowerCase().includes(q)).slice(0, 10);
    box.innerHTML = hits.length ? hits.map(p => `
      <div class="product-row clickable" data-show-product="${safe(p.id)}">
        ${productImage(p)}
        <div class="meta"><h3>${safe(p.name)}</h3><p>${safe(p.barcode)}${p.brand ? ` • ${safe(p.brand)}` : ''}</p></div>
        <div class="price">${money(p.priceCents)}</div>
      </div>`).join('') : '<div class="empty">No saved product found.</div>';
    box.querySelectorAll('[data-show-product]').forEach(el => el.onclick = async () => {
      const product = await getOne('products', el.dataset.showProduct);
      if (product) { await switchPage('checkPage'); await showResult(product); }
    });
  }

  async function renderProducts() {
    const products = await getAll('products');
    const q = $('productSearch').value.trim().toLowerCase();
    const list = products.filter(p => !q || [p.name,p.brand,p.barcode,p.category,p.size].join(' ').toLowerCase().includes(q)).sort((a,b) => a.name.localeCompare(b.name));
    $('productCount').textContent = `${products.length} product${products.length === 1 ? '' : 's'}`;
    $('productList').innerHTML = list.length ? list.map(p => `
      <div class="product-row">
        ${productImage(p)}
        <div class="meta">
          <h3>${safe(p.name)}</h3>
          <p>${safe(p.barcode)}${p.brand ? ` • ${safe(p.brand)}` : ''}<br>Stock ${safe(p.stock ?? 0)}</p>
        </div>
        <div>
          <div class="price">${money(p.priceCents)}</div>
          <div class="stock-actions">
            <button class="ghost" data-stock-product="${safe(p.id)}">Stock</button>
            <button class="ghost" data-edit-product="${safe(p.id)}">Edit</button>
          </div>
        </div>
      </div>`).join('') : '<div class="empty">No products yet. Scan a barcode or add the first product.</div>';
    bindDynamicButtons($('productList'));
  }

  async function renderInventory() {
    const products = await getAll('products');
    const movements = (await getAll('movements')).sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const totalUnits = products.reduce((sum,p) => sum + Number(p.stock || 0), 0);
    const lowProducts = products.filter(p => Number(p.stock || 0) <= Number(p.lowStockThreshold ?? 5));
    const inventoryValueCents = products.reduce((sum,p) => sum + Number(p.costCents || 0) * Number(p.stock || 0), 0);

    $('inventorySummary').innerHTML = `
      <div class="stat"><strong>${products.length}</strong><span>Products</span></div>
      <div class="stat"><strong>${totalUnits}</strong><span>Total units</span></div>
      <div class="stat"><strong>${money(inventoryValueCents)}</strong><span>Cost value</span></div>`;

    $('lowStockList').innerHTML = lowProducts.length ? lowProducts.sort((a,b) => Number(a.stock)-Number(b.stock)).map(p => `
      <div class="product-row">
        <div class="meta"><h3>${safe(p.name)}</h3><p>${safe(p.barcode)}</p></div>
        <div class="low">${safe(p.stock ?? 0)} left</div>
        <button class="secondary small" data-stock-product="${safe(p.id)}">Update</button>
      </div>`).join('') : '<div class="empty">Nothing is below its low-stock threshold.</div>';

    $('inventoryList').innerHTML = products.length ? products.slice().sort((a,b) => a.name.localeCompare(b.name)).map(p => `
      <div class="product-row">
        <div class="meta"><h3>${safe(p.name)}</h3><p>${money(p.priceCents)} • threshold ${safe(p.lowStockThreshold ?? 5)}</p></div>
        <div class="price ${Number(p.stock || 0) <= Number(p.lowStockThreshold ?? 5) ? 'low' : ''}">${safe(p.stock ?? 0)}</div>
        <button class="secondary small" data-stock-product="${safe(p.id)}">Update</button>
      </div>`).join('') : '<div class="empty">No inventory yet.</div>';

    $('movementList').innerHTML = movements.length ? movements.slice(0, 30).map(m => `
      <div class="movement">
        <div class="delta ${m.delta < 0 ? 'low' : ''}">${m.delta > 0 ? '+' : ''}${safe(m.delta)}</div>
        <div>
          <strong>${safe(m.productName || m.barcode || 'Product')}</strong>
          <div class="meta">${safe(m.type)} • ${safe(m.beforeStock)} → ${safe(m.afterStock)} • ${safe(formatDate(m.createdAt))}${m.note ? ` • ${safe(m.note)}` : ''}</div>
        </div>
      </div>`).join('') : '<div class="empty">No stock activity yet.</div>';
    bindDynamicButtons($('stockPage'));
  }

  async function renderSettings() {
    const storeName = await setting('storeName', 'Smart Store');
    $('storeNameInput').value = storeName === 'Smart Store' ? '' : storeName;
  }

  function resetProductForm() {
    $('productForm').reset();
    $('productId').value = '';
    $('formStock').value = 0;
    $('formThreshold').value = 5;
    $('lookupStatus').textContent = '';
    $('deleteProductBtn').classList.add('hidden');
    $('imagePreview').classList.add('hidden');
    $('imagePreview').src = '';
  }

  function openProductForm(product = {}) {
    resetProductForm();
    const editing = Boolean(product.id);
    $('modalTitle').textContent = editing ? 'Edit product' : 'Add product';
    $('productId').value = product.id || '';
    $('formBarcode').value = product.barcode || '';
    $('formName').value = product.name || '';
    $('formBrand').value = product.brand || '';
    $('formSize').value = product.size || '';
    $('formCategory').value = product.category || '';
    $('formPrice').value = product.priceCents != null ? fromCents(product.priceCents) : '';
    $('formCost').value = product.costCents != null && product.costCents !== 0 ? fromCents(product.costCents) : '';
    $('formStock').value = product.stock ?? 0;
    $('formThreshold').value = product.lowStockThreshold ?? 5;
    $('formImage').value = product.image || '';
    if (editing) $('deleteProductBtn').classList.remove('hidden');
    updateImagePreview();
    $('productModal').classList.remove('hidden');
    $('productModal').setAttribute('aria-hidden', 'false');
  }

  function closeProductForm() {
    $('productModal').classList.add('hidden');
    $('productModal').setAttribute('aria-hidden', 'true');
  }

  async function editProduct(id) {
    const product = await getOne('products', id);
    if (product) openProductForm(product);
  }

  function updateImagePreview() {
    const src = $('formImage').value.trim();
    if (src) {
      $('imagePreview').src = src;
      $('imagePreview').classList.remove('hidden');
    } else {
      $('imagePreview').classList.add('hidden');
      $('imagePreview').src = '';
    }
  }

  async function compressImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => {
        const image = new Image();
        image.onerror = () => reject(new Error('Invalid image'));
        image.onload = () => {
          const max = 800;
          const scale = Math.min(1, max / Math.max(image.width, image.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(image.width * scale));
          canvas.height = Math.max(1, Math.round(image.height * scale));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.76));
        };
        image.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function saveProductFromForm(event) {
    event.preventDefault();
    const id = $('productId').value || uid();
    const existing = $('productId').value ? await getOne('products', $('productId').value) : null;
    const barcode = normalizeBarcode($('formBarcode').value);
    const name = $('formName').value.trim();
    const price = Number($('formPrice').value);
    if (!barcode || !name || !Number.isFinite(price) || price < 0) return toast('Barcode, product name and valid selling price are required');

    const barcodeOwner = await productByBarcode(barcode);
    if (barcodeOwner && barcodeOwner.id !== id) return toast('That barcode is already saved to another product');

    const newStock = Math.max(0, Math.trunc(Number($('formStock').value) || 0));
    const product = {
      id,
      barcode,
      name,
      brand: $('formBrand').value.trim(),
      size: $('formSize').value.trim(),
      category: $('formCategory').value.trim(),
      priceCents: toCents(price),
      costCents: toCents($('formCost').value),
      stock: newStock,
      lowStockThreshold: Math.max(0, Math.trunc(Number($('formThreshold').value) || 0)),
      image: $('formImage').value.trim(),
      active: true,
      createdAt: existing?.createdAt || now(),
      updatedAt: now()
    };

    await putOne('products', product);

    if (!existing && newStock !== 0) {
      await recordMovement(product, 'OPENING', newStock, 0, newStock, 'Initial stock when product was created');
    } else if (existing && Number(existing.stock || 0) !== newStock) {
      await recordMovement(product, 'ADJUST', newStock - Number(existing.stock || 0), Number(existing.stock || 0), newStock, 'Stock changed while editing product');
    }

    closeProductForm();
    await showResult(product);
    await switchPage('checkPage');
    await renderSearchResults($('quickSearch').value);
    toast('Product saved');
  }

  async function recordMovement(product, type, delta, beforeStock, afterStock, note='') {
    await putOne('movements', {
      id: uid(),
      productId: product.id,
      barcode: product.barcode,
      productName: product.name,
      type,
      delta,
      beforeStock,
      afterStock,
      note,
      createdAt: now()
    });
  }

  async function deleteCurrentProduct() {
    const id = $('productId').value;
    if (!id) return;
    const product = await getOne('products', id);
    if (!product) return;
    if (!confirm(`Delete ${product.name}? Existing stock history will remain in backups/history.`)) return;
    await deleteOne('products', id);
    closeProductForm();
    $('result').innerHTML = '';
    await renderProducts();
    await renderInventory();
    toast('Product deleted');
  }

  async function openStockModal(id) {
    const product = await getOne('products', id);
    if (!product) return;
    currentStockProductId = id;
    $('stockProductInfo').innerHTML = `<strong>${safe(product.name)}</strong><div class="muted">Current stock: ${safe(product.stock ?? 0)} • ${money(product.priceCents)}</div>`;
    $('stockType').value = 'RECEIVE';
    $('stockQty').value = 1;
    $('stockNote').value = '';
    $('stockModal').classList.remove('hidden');
    $('stockModal').setAttribute('aria-hidden', 'false');
  }

  function closeStockModal() {
    currentStockProductId = null;
    $('stockModal').classList.add('hidden');
    $('stockModal').setAttribute('aria-hidden', 'true');
  }

  async function applyStockUpdate() {
    const product = await getOne('products', currentStockProductId);
    if (!product) return closeStockModal();
    const type = $('stockType').value;
    const qty = Math.max(0, Math.trunc(Number($('stockQty').value) || 0));
    const before = Number(product.stock || 0);
    let after = before;
    let delta = 0;

    if (type === 'RECEIVE') { delta = qty; after = before + qty; }
    else if (type === 'DAMAGE') { delta = -Math.min(qty, before); after = before + delta; }
    else if (type === 'ADJUST_UP') { delta = qty; after = before + qty; }
    else if (type === 'ADJUST_DOWN') { delta = -Math.min(qty, before); after = before + delta; }
    else if (type === 'SET_COUNT') { after = qty; delta = after - before; }

    if (delta === 0 && type !== 'SET_COUNT') return toast('Enter a quantity greater than zero');
    product.stock = after;
    product.updatedAt = now();
    await putOne('products', product);
    await recordMovement(product, type, delta, before, after, $('stockNote').value.trim());
    closeStockModal();
    await renderInventory();
    await renderProducts();
    const shownBarcode = $('barcodeInput').value;
    if (normalizeBarcode(shownBarcode) === product.barcode && $('result').children.length) await showResult(product);
    toast(`${product.name}: stock ${after}`);
  }

  function bindDynamicButtons(root) {
    root.querySelectorAll('[data-edit-product]').forEach(el => el.onclick = () => editProduct(el.dataset.editProduct));
    root.querySelectorAll('[data-stock-product]').forEach(el => el.onclick = () => openStockModal(el.dataset.stockProduct));
  }

  async function startScan() {
    if (typeof Html5Qrcode === 'undefined') {
      toast('Scanner library could not load. Check internet once and reopen the app.');
      return;
    }
    $('scannerCard').classList.remove('hidden');
    $('scannerCard').scrollIntoView({behavior:'smooth', block:'start'});
    try {
      if (scanner) { try { await scanner.stop(); } catch {} try { scanner.clear(); } catch {} }
      scanner = new Html5Qrcode('reader');
      const formats = globalThis.Html5QrcodeSupportedFormats ? [
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.UPC_E,
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.CODE_128
      ] : undefined;
      const config = {fps:10, qrbox:{width:280,height:150}, aspectRatio:1.6};
      if (formats) config.formatsToSupport = formats;
      await scanner.start({facingMode:'environment'}, config, async decodedText => {
        const code = normalizeBarcode(decodedText);
        await closeScanner();
        $('barcodeInput').value = code;
        await lookupBarcode(code);
      }, () => {});
    } catch (error) {
      toast('Camera could not start. Allow camera permission and open the published HTTPS app.');
    }
  }

  async function closeScanner() {
    if (scanner) {
      try { await scanner.stop(); } catch {}
      try { scanner.clear(); } catch {}
      scanner = null;
    }
    $('scannerCard').classList.add('hidden');
  }

  async function exportBackup() {
    const payload = {
      app: 'Smart Store',
      schemaVersion: APP_SCHEMA,
      exportedAt: now(),
      products: await getAll('products'),
      movements: await getAll('movements'),
      sales: await getAll('sales'),
      settings: await getAll('settings')
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smart-store-backup-${new Date().toISOString().slice(0,10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Full backup downloaded');
  }

  async function importBackup(file) {
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== 'Smart Store' || !Array.isArray(data.products)) throw new Error('Invalid backup');
      if (!confirm(`Restore ${data.products.length} products? This will replace Smart Store data on this device.`)) return;
      for (const store of ['products','movements','sales','settings']) await clearStore(store);
      for (const row of data.products || []) await putOne('products', row);
      for (const row of data.movements || []) await putOne('movements', row);
      for (const row of data.sales || []) await putOne('sales', row);
      for (const row of data.settings || []) await putOne('settings', row);
      await refreshAll();
      toast('Backup restored');
    } catch (error) {
      toast('That is not a valid Smart Store backup');
    }
  }

  async function resetAllData() {
    if (!confirm('Delete ALL Smart Store data from this device? Export a backup first if you need it.')) return;
    for (const store of ['products','movements','sales','settings']) await clearStore(store);
    await setSetting('storeName', 'Smart Store');
    $('result').innerHTML = '';
    await refreshAll();
    toast('Local Smart Store data deleted');
  }

  async function saveSettings() {
    const name = $('storeNameInput').value.trim() || 'Smart Store';
    await setSetting('storeName', name);
    $('storeTitle').textContent = name;
    toast('Store settings saved');
  }

  async function refreshAll() {
    const name = await setting('storeName', 'Smart Store');
    $('storeTitle').textContent = name;
    await renderProducts();
    await renderInventory();
    await renderSettings();
    await renderSearchResults($('quickSearch').value);
  }

  function updateOnlineBadge() {
    const online = navigator.onLine;
    $('onlineBadge').textContent = online ? 'Online' : 'Offline';
    $('onlineBadge').classList.toggle('offline', !online);
  }

  function setupUsbScannerCapture() {
    document.addEventListener('keydown', async event => {
      const target = event.target;
      const tag = target?.tagName?.toLowerCase();
      if (['input','textarea','select'].includes(tag) || target?.isContentEditable) return;
      const nowMs = Date.now();
      if (nowMs - usbLastKeyAt > 180) usbBuffer = '';
      usbLastKeyAt = nowMs;
      if (event.key === 'Enter') {
        if (usbBuffer.length >= 6) {
          const code = usbBuffer;
          usbBuffer = '';
          await switchPage('checkPage');
          $('barcodeInput').value = code;
          await lookupBarcode(code);
        }
        return;
      }
      if (/^[0-9A-Za-z]$/.test(event.key)) usbBuffer += event.key;
    });
  }

  function setupStockTypeOptions() {
    $('stockType').innerHTML = `
      <option value="RECEIVE">Received delivery (+)</option>
      <option value="DAMAGE">Damaged / expired (-)</option>
      <option value="ADJUST_UP">Manual increase (+)</option>
      <option value="ADJUST_DOWN">Manual decrease (-)</option>
      <option value="SET_COUNT">Set exact counted stock</option>`;
  }

  async function init() {
    try {
      db = await openDatabase();
    } catch (error) {
      alert('Smart Store could not open its local database in this browser. Try Safari/Chrome without Private Browsing.');
      return;
    }

    setupStockTypeOptions();
    updateOnlineBadge();
    window.addEventListener('online', updateOnlineBadge);
    window.addEventListener('offline', updateOnlineBadge);

    document.querySelectorAll('.nav-btn').forEach(button => button.onclick = () => switchPage(button.dataset.target));
    $('scanBtn').onclick = startScan;
    $('closeScannerBtn').onclick = closeScanner;
    $('lookupBtn').onclick = () => lookupBarcode($('barcodeInput').value);
    $('barcodeInput').addEventListener('keydown', event => { if (event.key === 'Enter') lookupBarcode(event.target.value); });
    $('quickSearch').addEventListener('input', event => renderSearchResults(event.target.value));
    $('productSearch').addEventListener('input', renderProducts);
    $('addProductBtn').onclick = () => openProductForm();
    $('modalClose').onclick = closeProductForm;
    $('cancelProductBtn').onclick = closeProductForm;
    $('productModal').addEventListener('click', event => { if (event.target === $('productModal')) closeProductForm(); });
    $('productForm').addEventListener('submit', saveProductFromForm);
    $('deleteProductBtn').onclick = deleteCurrentProduct;
    $('formImage').addEventListener('input', updateImagePreview);
    $('photoFile').addEventListener('change', async event => {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        $('lookupStatus').textContent = 'Preparing photo…';
        $('formImage').value = await compressImage(file);
        updateImagePreview();
        $('lookupStatus').textContent = 'Photo stored with this product on the device.';
      } catch { toast('Could not read that photo'); }
      event.target.value = '';
    });

    $('stockModalClose').onclick = closeStockModal;
    $('cancelStockBtn').onclick = closeStockModal;
    $('applyStockBtn').onclick = applyStockUpdate;
    $('stockModal').addEventListener('click', event => { if (event.target === $('stockModal')) closeStockModal(); });
    $('clearHistoryBtn').onclick = async () => {
      if (confirm('Clear stock activity history? Current product stock will not change.')) { await clearStore('movements'); await renderInventory(); toast('Stock history cleared'); }
    };

    $('saveSettingsBtn').onclick = saveSettings;
    $('exportBtn').onclick = exportBackup;
    $('importFile').addEventListener('change', async event => {
      const file = event.target.files?.[0];
      if (file) await importBackup(file);
      event.target.value = '';
    });
    $('resetBtn').onclick = resetAllData;

    window.addEventListener('beforeinstallprompt', event => {
      event.preventDefault();
      deferredInstallPrompt = event;
      $('installBtn').classList.remove('hidden');
    });
    $('installBtn').onclick = async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $('installBtn').classList.add('hidden');
    };

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      try { await navigator.serviceWorker.register('./service-worker.js'); } catch (error) { console.warn('Service worker registration failed', error); }
    }

    setupUsbScannerCapture();
    await refreshAll();
  }

  init();
})();
