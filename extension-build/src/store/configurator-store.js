/**
 * Configurator store — WCF (@easterngraphics/wcf) tabanlı.
 *
 * Mimari kararlar:
 *   - WCF Application/Session/ArticleManager/propMap module-level değişkenlerde
 *     tutulur: Zustand state'ine koymak bu objeler değiştikçe gereksiz
 *     re-render tetikler.
 *   - Zustand store sadece UI state (properties, price, loading, cart) tutar.
 *   - ConfiguratorScene.jsx WCF lifecycle'ı yönetir (mount/unmount/cleanup)
 *     ve hazır olduğunda `setWcfReady` / `setWcfError` ile store'u günceller.
 *   - `updateProperty` store action'ı WCF setValue → getProperties zincirini
 *     çalıştırır; Three.js, GLB indirme, backend round-trip yoktur.
 *   - Cart akışı değişmez: backend `/api/pcon/cart-payload` hala pCon OBX/
 *     attachment URL'leri üretir. itemId artık null (backend yeni session açar).
 */

import { create } from "zustand";
// fetchCartPayload: backend round-trip yolu — WCF direkt akışında kullanılmıyor
// import { fetchCartPayload } from "../utils/api.js";
import { readUrlProperties, writeUrlProperties } from "../utils/url-sync.js";
import { postCartAdd, dispatchCartUpdateEvents } from "../utils/cart.js";
import {
  BUNDLE_ID_KEY,
  BUNDLE_ROLE_KEY,
  buildStoolProperties,
  createBundleId,
  LEGACY_PROPERTY_KEYS,
  resolveStoolLine,
} from "../utils/stool-bundle.js";
import {
  getPreorderIntent,
  clearPreorderIntent,
  getCustomerId,
  postPreorderAddLine,
} from "../utils/preorder-intent.js";
import {
  getQuoteEditIntent,
  clearQuoteEditIntent,
  getQuoteEditLine,
  replaceQuoteEditLine,
  fetchStoredObx,
  captureObxUrl,
  quoteEditReturnUrl,
} from "../utils/quote-edit-intent.js";

// ─── Module-level WCF state (Zustand dışında — re-render tetiklemez) ─────────

/** @type {import("@easterngraphics/wcf/modules/cf").ArticleElement | null} */
let _wcfArticle = null;

/** @type {import("@easterngraphics/wcf/modules/cf").ArticleManager | null} */
let _wcfArticleManager = null;

/**
 * propId → raw WCF property ref.
 * `setValue` çağrısı için saklanır; her getProperties() sonrası güncellenir.
 * @type {Map<string, object>}
 */
let _wcfPropMap = new Map();

/**
 * Mevcut konfigürasyon için üretilmiş OBX URL'i (bkz. exportCurrentObxUrl).
 * Konfigürasyon her değiştiğinde "" yapılır — stale bir OBX'in sepete
 * yazılması, yanlış konfigürasyonun üretime gitmesi anlamına gelir.
 * @type {string}
 */
let _obxUrlCache = "";

// ─── Cart property category helpers ───────────────────────────────────────

/**
 * WCF property id'sindeki anahtar kelimelerden mantıksal kategori çıkarır.
 * Kategori adları Shopify cart properties'teki "divider" başlıkları olarak kullanılır.
 *
 * Ürün-bağımsız genel kelimeler (DUVAR=wall, MASA=table, HALI=carpet/floor)
 * yanında ek pattern'ler de gerekirse buraya eklenebilir.
 */
function getPropertyCategory(propId) {
  const u = (propId || "").toUpperCase();
  if (u.includes("DUVAR"))    return "WALL";
  if (u.includes("MASA"))     return "TABLE";
  if (u.includes("HALI"))     return "FLOOR";
  if (u.includes("TAVAN") || u.includes("SPRINKLER")) return "CEILING";
  if (u.includes("MONITOR") || u.includes("EKRAN") || u.includes("SCREEN"))
    return "SCREEN MOUNT";
  return "GENERAL";
}

/** Kategorilerin istenen görünüm sırası */
const CATEGORY_ORDER = [
  "GENERAL",
  "WALL",
  "TABLE",
  "SCREEN MOUNT",
  "CEILING",
  "FLOOR",
];

/**
 * PropertySelector'da gösterilecek property'lerin sabit sıralaması.
 * Bu listede yer alan ID'ler her zaman en başta, buradaki sırayla gösterilir.
 * Listede yer almayan property'ler pCon'dan gelen orijinal sıralarıyla
 * bu property'lerin ardından eklenir.
 */
const PROPERTY_ORDER = [
  "[Character]NRUS_DOSEME_SERI_DUVAR",
  "[Character]NRUS_DOSEME_RENK_DUVAR",
  "[Character]NRUS_YUZEY_RENK_DUVAR",
  "[Character]NRUS_KECE_RENK_DUVAR",
  "[Character]NRUS_YUZEY_RENK_MASA",
  "[Character]NRUS_HALI_RENK",
  "[Character]NRUS_KOLTUK",
  "[Character]NRUS_PRIZ_TIPI",
  "[Character]NRUS_MEDIAWALL",
];

/**
 * PropertySelector'da GÖSTERİLMEYECEK property ID'leri.
 * Bu ID'ler mapWcfProperties aşamasında filtrelenir; UI'da görünmez.
 */
const HIDDEN_FROM_UI = new Set([
  "[Character]NRUS_Meta_Dimension",
  "[Character]NRUS_GGRACHAIR",
]);

/**
 * UI'dan gizlenen ama sepet payload'ına ZORLA eklenmesi gereken property'ler.
 * Her entry: { id, propLabel, value, displayLabel }
 *   - propLabel   : cart'ta görünecek property adı (human-readable)
 *   - value       : WCF'e / pCon'a gönderilecek ham değer
 *   - displayLabel: cart'ta görünecek seçim etiketi
 */
const HIDDEN_CART_FORCED = [
  {
    id: "[Character]NRUS_GGRACHAIR",
    propLabel: "STOOL OPTION",
    value: "chair_no",
    displayLabel: "NO",
  },
];

// ─── Property mapping helpers ──────────────────────────────────────────────

/**
 * WCF raw property listesini choices ile birlikte yükler ve
 * PropertySelector'ın beklediği formata dönüştürür.
 *
 * @param {object[]} rawProps - article.getProperties() çıktısı
 * @returns {Promise<object[]>} - { id, label, type, editable, currentValue, options }
 */
async function mapWcfProperties(rawProps) {
  if (!Array.isArray(rawProps)) return [];

  const editableChoiceProps = rawProps.filter(
    (r) =>
      r.visible !== false &&
      r.editable !== false &&
      r.choiceList &&
      !HIDDEN_FROM_UI.has(r.key),
  );

  const choiceResults = await Promise.all(
    editableChoiceProps.map((r) =>
      typeof r.getChoices === "function"
        ? r.getChoices().catch(() => [])
        : Promise.resolve([]),
    ),
  );

  const mapped = editableChoiceProps.map((raw, i) => {
    const choices = choiceResults[i] || [];
    const currentVal = typeof raw.getValue === "function" ? raw.getValue() : null;

    return {
      id: raw.key,
      label: raw.name,
      type: choices.some((c) => c.largeIcon || c.smallIcon) ? "color" : "text",
      editable: true,
      currentValue: currentVal?.value ?? null,
      options: choices.map((c) => ({
        value: c.value,
        label: c.text,
        // Swatch UI'da ~40–96px gösterildiği için önce küçük ikonu tercih
        // ediyoruz; largeIcon (bazen ~1MB) yalnızca smallIcon yoksa fallback.
        // İkonlar WCF choiceList'inden her oturumda taze geldiği için pCon
        // tarafındaki değişiklikler kullanıcıya anında yansımaya devam eder.
        icon: c.smallIcon || c.largeIcon || null,
        available: c.selectable !== false,
      })),
    };
  });

  // PROPERTY_ORDER listesindeki ID'ler önce, tanımlı sırayla gelir.
  // Listede bulunmayanlar pCon'dan gelen orijinal sıralarını koruyarak arkaya eklenir.
  const orderMap = new Map(PROPERTY_ORDER.map((id, idx) => [id, idx]));
  return mapped.sort((a, b) => {
    const ai = orderMap.has(a.id) ? orderMap.get(a.id) : Infinity;
    const bi = orderMap.has(b.id) ? orderMap.get(b.id) : Infinity;
    if (ai !== bi) return ai - bi;
    // Her ikisi de listede yoksa orijinal pCon sırası korunur (sort stable)
    return 0;
  });
}

/**
 * WCF article'dan fiyat okur.
 *
 * YÖ1: getCompositeCalculation() — pricing procedure kuruluysa tüm fiyat
 *      detaylarını verir. Procedure yoksa "no active pricing procedure"
 *      exception fırlatır; ayrı try/catch ile yakalanır, YÖ2'ye geçilir.
 *
 * YÖ2: getItemProperties().article.salesPrice — pricing procedure olmadan
 *      da çalışır; temel satış fiyatını döndürür.
 *
 * KRİTİK: Her method kendi try/catch bloğundadır. Böylece YÖ1 exception
 * fırlatsa bile YÖ2 her zaman denenir.
 *
 * @param {object} article - WCF ArticleElement
 * @returns {Promise<{ price: number|null, currency: string }>}
 */
async function fetchWcfPrice(article) {
  if (!article) return { price: null, currency: "EUR" };

  const mainArticle =
    typeof article.getMainArticle === "function"
      ? (article.getMainArticle() ?? article)
      : article;

  // YÖ1 — getCompositeCalculation (pricing procedure kuruluysa çalışır)
  // Ayrı try/catch: exception fırlatırsa YÖ2'ye geçilir.
  try {
    if (typeof mainArticle.getCompositeCalculation === "function") {
      const calc = await mainArticle.getCompositeCalculation();
      const moneyObj = calc?.grossPrice ?? calc?.netPrice ?? calc?.salesPrice;
      if (moneyObj?.value != null) {
        return {
          price: moneyObj.value,
          currency: moneyObj.currency || "EUR",
        };
      }
    }
  } catch (err) {
    console.warn("[wcf] getCompositeCalculation failed (falling back to getItemProperties):", err?.message || err);
  }

  // YÖ2 — getItemProperties (pricing procedure olmadan da çalışır)
  // Ayrı try/catch: YÖ1'den bağımsız olarak her zaman denenir.
  try {
    if (typeof mainArticle.getItemProperties === "function") {
      const itemProps = await mainArticle.getItemProperties?.();
      const art = itemProps?.article;
      if (art?.salesPrice != null) {
        return {
          price: art.salesPrice,
          currency: art.salesCurrency || "EUR",
        };
      }
    }
  } catch (err) {
    console.warn("[wcf] getItemProperties failed:", err?.message || err);
  }

  console.warn("[wcf] price could not be determined — both methods failed");
  return { price: null, currency: "EUR" };
}

// ─── OBX export (EAIWS basket.copy) ────────────────────────────────────────

/**
 * exportObx bir SOAP round-trip'idir; sepete ekleme akışını süresiz bloke
 * etmemesi için üst sınır. Aşılırsa cart-add OBX olmadan tamamlanır.
 */
const OBX_EXPORT_TIMEOUT = 15000;

/**
 * Konfiguratörde yüklü article'ın GÜNCEL konfigürasyonunu EAIWS üzerinde OBX
 * olarak dışa aktarır ve dosyanın geçici URL'ini döner, örn.
 * "https://s3.eaiws.pcon-solutions.com/.../cut_buffer/00000007.obx".
 *
 * `ArticleManager.exportObx()` içeride `basket.copy()` SOAP çağrısını yapar;
 * bu yüzden yalnızca article yüklü (basketId mevcut) iken çalışır ve ağ
 * gecikmesine tabidir. Davranış kararları:
 *
 *   - CACHE: aynı konfigürasyon için tek round-trip. Kullanıcı adet değiştirip
 *     tekrar "Add to Cart" dediğinde EAIWS'e yeniden gidilmez. Cache
 *     `setWcfReady` (yeni article) ve `updateProperty` (konfigürasyon değişti)
 *     tarafından düşürülür.
 *   - FAIL-SOFT: hata/timeout durumunda "" döner ve sepete ekleme OBX alanı
 *     boş olarak tamamlanır. OBX, satışı bloke edecek kadar kritik değil;
 *     throw etmek kullanıcıyı sepetsiz bırakırdı.
 *
 * @returns {Promise<string>} OBX URL'i, üretilemediyse ""
 */
async function exportCurrentObxUrl() {
  if (_obxUrlCache) return _obxUrlCache;

  const manager = _wcfArticleManager;
  const article = _wcfArticle;
  if (!manager || typeof manager.exportObx !== "function" || !article) {
    console.warn("[wcf] exportObx skipped — article/manager not ready");
    return "";
  }

  // exportObx yalnızca MainArticleElement kabul eder (basketId üzerinden
  // basket.copy çağrılır); elimizdeki ref bir sub-article ise main'e çıkarız.
  const mainArticle =
    typeof article.getMainArticle === "function"
      ? (article.getMainArticle() ?? article)
      : article;

  let timeoutId;
  try {
    const url = await Promise.race([
      manager.exportObx([mainArticle]),
      new Promise((_resolve, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`exportObx timed out after ${OBX_EXPORT_TIMEOUT}ms`)),
          OBX_EXPORT_TIMEOUT,
        );
      }),
    ]);

    if (typeof url !== "string" || !url) {
      console.warn("[wcf] exportObx returned no url:", url);
      return "";
    }

    _obxUrlCache = url;
    console.log("[wcf] exportObx ok:", url);
    return url;
  } catch (err) {
    console.warn("[wcf] exportObx failed:", err?.message || err);
    return "";
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Shopify cart line item property'lerini (divider yapısı dahil) üretir.
 *
 * Bu fonksiyon hem `addToCart` (gerçek /cart/add.js çağrısı) hem de
 * `addToQuoteList` (window.CalmaQuoteList.addItem) tarafından kullanılır.
 * Böylece teklif listesine eklenen `properties` objesi, sepete eklenen
 * obje ile BİREBİR aynı olur — bu, draft order'a dönüşürken
 * _Configuration_Price / _currency gibi alanların tutarlı kalması için
 * kritiktir.
 *
 * @param {object} args
 * @param {object[]} args.properties     - store.properties (mapWcfProperties çıktısı)
 * @param {number|null} args.price       - WCF fiyatı
 * @param {string} args.currency
 * @param {string} args.articleNumber
 * @param {string} args.manufacturerId
 * @param {number} args.safeQuantity     - normalize edilmiş pozitif tam sayı
 * @param {string} [args.obxUrl]         - exportCurrentObxUrl() çıktısı ("" olabilir)
 * @returns {Record<string, string>} Shopify line item properties
 */
/**
 * Debug log amaçlı: TÜM ham WCF property'lerini (görünür/gizli, editable/
 * readonly farkı yapmadan) `mapWcfProperties` ile aynı zengin şekle
 * ({ id, label, type, editable, currentValue, options }) dönüştürür.
 *
 * `mapWcfProperties`'ten farkı: orada UI'da gösterilecek property'ler
 * (visible + editable + choiceList + !HIDDEN_FROM_UI) filtrelenir; burada
 * filtre YOK — "Full raw properties" logu'nun amacı pCon'dan gelen HER
 * property'yi görebilmek olduğu için tüm rawProps işlenir. choiceList'i
 * olmayan property'ler `options: []` ile döner.
 *
 * @param {object[]} rawProps - WCF `getProperties()` çıktısı
 * @returns {Promise<{id:string,label:string,type:string,editable:boolean,currentValue:(string|null),options:object[]}[]>}
 */
async function buildRawPropsRichForLog(rawProps) {
  if (!Array.isArray(rawProps)) return [];

  const choiceResults = await Promise.all(
    rawProps.map((r) =>
      r.choiceList && typeof r.getChoices === "function"
        ? r.getChoices().catch(() => [])
        : Promise.resolve([]),
    ),
  );

  return rawProps.map((raw, i) => {
    const choices = choiceResults[i] || [];
    const currentVal = typeof raw.getValue === "function" ? raw.getValue() : null;

    return {
      id: raw.key,
      label: raw.name,
      type: choices.some((c) => c.largeIcon || c.smallIcon) ? "color" : "text",
      editable: !!raw.editable,
      currentValue: currentVal?.value ?? null,
      options: choices.map((c) => ({
        value: c.value,
        label: c.text,
        icon: c.smallIcon || c.largeIcon || null,
        available: c.selectable !== false,
      })),
    };
  });
}

/**
 * WCF ham property listesinden serileştirilebilir bir snapshot üretir.
 *
 * pCon tarafındaki TÜM property'leri (UI'da gizli olanlar dahil) `_pcon_full`
 * içinde Axapta'ya taşımak için kullanılır. `console.table` debug çıktısıyla
 * aynı alanları içerir; `getValue()` fonksiyon ref'lerini düz değerlere çevirir.
 *
 * @param {object[]} rawProps  - WCF `getProperties()` çıktısı
 * @returns {{key:string,name:string,visible:boolean,editable:boolean,hasChoiceList:boolean,value:(string|null)}[]}
 */
function buildRawSnapshot(rawProps) {
  if (!Array.isArray(rawProps)) return [];
  return rawProps.map((r) => ({
    key: r.key,
    name: r.name,
    visible: !!r.visible,
    editable: !!r.editable,
    hasChoiceList: !!r.choiceList,
    value:
      typeof r.getValue === "function" ? (r.getValue()?.value ?? null) : null,
  }));
}

/**
 * Debug log öncesi `options[].icon` alanlarını kırpar. Icon değerleri base64
 * data URL olabilir (bazen ~1MB/option); tüm property listesinde toplanınca
 * çok büyük/yavaş bir log string'ine (hatta "Invalid string length" riskine)
 * yol açabilir — bu yüzden JSON'a basmadan önce uzunluk bilgisiyle değiştirilir.
 *
 * @param {{options?: {icon?: unknown}[]}[]} props
 * @returns {object[]}
 */
function truncateIconsForLog(props) {
  return props.map((p) => ({
    ...p,
    options: p.options?.map((o) => ({
      ...o,
      icon:
        typeof o.icon === "string" && o.icon.length > 100
          ? `[icon omitted, ${o.icon.length} chars]`
          : o.icon,
    })),
  }));
}

function buildShopifyProperties({
  properties,
  price,
  currency,
  articleNumber,
  manufacturerId,
  safeQuantity,
  rawSnapshot = [],
  variantId = null,
  obxUrl = "",
}) {
  // ── Konfigürasyon bölümü ─────────────────────────────────────────────────
  // Property'ler önce kategoriye göre gruplandırılır (GENERAL, WALL, TABLE…),
  // ardından her kategori için TEK bir "divider N" eklenir; o kategoriye ait
  // tüm property'ler ardı ardına sıralanır.
  //
  //   "divider 1": "GENERAL"
  //   "CALMA":     "CALMA SMALL - 100X110"
  //   "PLUG":      "UK PLUG"
  //   "divider 2": "WALL"
  //   "COLOUR OF INTERIOR FELT": "FLT02 - Light Grey"
  //   ...
  //
  // currentValue ham WCF kodu (örn. "m_100_110"); options listesinden
  // eşleşen label'ı buluruz (örn. "CALMA SMALL - 100X110").

  // Adım 1 — properties'i kategorilere göre grupla
  const grouped = new Map(); // category → [{label, selectedLabel}]
  const configDescParts = [];

  for (const p of properties) {
    if (p.currentValue == null || p.currentValue === "") continue;
    const cat = getPropertyCategory(p.id);
    if (!grouped.has(cat)) grouped.set(cat, []);
    const selectedOption = (p.options || []).find(
      (o) => o.value === p.currentValue,
    );
    const selectedLabel = selectedOption?.label || String(p.currentValue);
    grouped.get(cat).push({ label: p.label, selectedLabel });
    configDescParts.push(selectedLabel);
  }

  // Adım 1b — UI'dan gizlenen ama sepet payload'ına zorla eklenmesi gereken
  // property'leri (HIDDEN_CART_FORCED) uygun kategorilerine dahil et.
  //
  // FALLBACK davranışı: forced kayıt yalnızca AYNI etikete sahip görünür bir
  // property zaten yoksa eklenir. Aksi halde (örn. görünür "STOOL OPTION" =
  // NRUS_TABURE seçimi mevcutken) forced sabit değer kullanıcının seçimini
  // ezerdi — bu, sepette her zaman "NO" görünmesine yol açan hataydı.
  const existingLabels = new Set();
  for (const items of grouped.values()) {
    for (const it of items) existingLabels.add(it.label);
  }
  for (const forced of HIDDEN_CART_FORCED) {
    if (existingLabels.has(forced.propLabel)) continue;
    const cat = getPropertyCategory(forced.id);
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push({
      label: forced.propLabel,
      selectedLabel: forced.displayLabel,
    });
    configDescParts.push(forced.displayLabel);
  }

  // Adım 2 — CATEGORY_ORDER önce, ardından tanımsız kategoriler
  const orderedCats = [
    ...CATEGORY_ORDER.filter((c) => grouped.has(c)),
    ...[...grouped.keys()].filter((c) => !CATEGORY_ORDER.includes(c)),
  ];

  // Adım 3 — divider çiftlerini oluştur (kategori başına 1 divider)
  const configDividers = {};
  let dividerIdx = 1;

  for (const cat of orderedCats) {
    const items = grouped.get(cat);
    if (!items || items.length === 0) continue;
    configDividers[`divider ${dividerIdx}`] = cat;
    dividerIdx++;
    for (const { label, selectedLabel } of items) {
      configDividers[label] = selectedLabel;
    }
  }

  // _description / _Configuration: "articleNumber / manufacturerId — cfg1 / cfg2"
  const descStr = [
    articleNumber,
    manufacturerId || null,
    ...configDescParts.slice(0, 2),
  ]
    .filter(Boolean)
    .join(" / ");

  // ── Shopify cart properties — tam format ─────────────────────────────────
  // Önce sabit/sistem alanları, ardından konfigürasyon divider çiftleri.
  // _attachment, _article_image, _obx_url, _reopen_url: backend EAIWS
  // round-trip gerektirir; şimdilik boş — gerektiğinde entegre edilir.
  return {
    _description: descStr,
   /*  _quantity: String(safeQuantity), */
    /* _unit: "ST", */
    _Configuration_Price: price != null ? String(price) : "",
    _currency: currency || "EUR",
    _vendormat: articleNumber || "",
    _Configuration: descStr,
    /* _cust_field1: "",
    _cust_field2: "",
    _cust_field3: "",
    _cust_field4: "",
    _cust_field5: "", */
   /*  _ext_quote_id: "",
    _service: "",
    _leadtime: "",
    _ext_quote_item: "",
    _contract_item: "",
    _manufactcode: manufacturerId || "",
    _manufactmat: "", */
    _ext_product_id: articleNumber || "",
    // EAIWS'in ürettiği OBX dosyasının geçici URL'i — konfigürasyonun tam
    // (XML) hali. Export başarısızsa boş string gider; alan her zaman payload'da
    // bulunur ki tüketen taraf key'in varlığına güvenebilsin.
    // "_" prefix'i zorunlu: Shopify `_`-ile başlayan line item property'lerini
    // sepet/checkout/e-posta yüzeylerinde göstermez; `_pcon_full` ile aynı
    // şekilde dealer/CSR gösterim filtrelerinden de gizli kalır.
    _obxURL: obxUrl || "",
    /* _matgroup: "",
    _vendor: "",
    _contract: "",
    _priceunit: "1",
    _attachment: "",
    _attachment_purpose: "C",
    _item_type: "R",
    _parent_id: "",
    _article_image: "",
    _eco: "0",
    _eco_info: "Gross Eco Contribution",
    _obx_url: "",
    _oci_plugin: "true",
    _priceservice: "false",
    _reopen_url: "",
    _taxcode: "",
    _vat: "", */
    /* _ean: articleNumber || "",
    _basket_id: "",
    _seriesid: "",
    _additional_text: "",
    _special_model_info: "", */
    // ── Tam pCon ham verisi (Axapta entegrasyonu için) ─────────────────────
    // "_" ile başladığı için tüm dealer/CSR gösterim yüzeylerinden gizlidir
    // (groupProperties / quoteVisibleProps / dealer-portal hepsi `_`-prefix
    // filtreler). Yalnızca draft order customAttributes'a taşınır ve "Approve
    // for Production" anında Axapta'ya JSON olarak gönderilir. Görünür
    // konfigürasyon (divider/label çiftleri) bundan bağımsız, aynen korunur.
    _pcon_full: JSON.stringify({
      articleNumber: articleNumber || "",
      manufacturerId: manufacturerId || "",
      price: price != null ? price : null,
      currency: currency || "EUR",
      quantity: safeQuantity,
      variantId: variantId != null ? String(variantId) : "",
      properties: Array.isArray(rawSnapshot) ? rawSnapshot : [],
    }),
    // WCF konfigürasyon property'leri — "divider N" + "Label: değer" çiftleri
    ...configDividers,
  };
}

/**
 * Shopify variant ID'sini saf sayısal forma indirger.
 * "gid://shopify/ProductVariant/1234567890" → "1234567890"
 * "1234567890" → "1234567890"
 *
 * @param {string|number|null} variantId
 * @returns {string} sadece sayısal variant id (bulunamazsa "")
 */
function toNumericVariantId(variantId) {
  if (variantId == null) return "";
  const str = String(variantId);
  const match = str.match(/(\d+)\s*$/);
  return match ? match[1] : "";
}

// ─── URL sync helpers ──────────────────────────────────────────────────────

function syncCurrentToUrl(properties) {
  const map = {};
  for (const p of properties) {
    if (p.currentValue) map[p.id] = p.currentValue;
  }
  writeUrlProperties(map);
}

// ─── Quote line restore (Edit Quote → "Edit configuration") ───────────────

/**
 * Satırın `_pcon_full` JSON'unu güvenli şekilde çözer.
 * @param {object} props  line item properties
 * @returns {{articleNumber?: string, properties?: object[]}|null}
 */
function parsePconFull(props) {
  const raw = props && props._pcon_full;
  if (!raw) return null;
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Saklı .obx dosyasını sahneye yükler ve mevcut article'ın yerine koyar.
 *
 * `ArticleManager.importObx` article'ı EAIWS session'ında oluşturur ama
 * ModelManager'a EKLEMEZ (insertArticle ile aynı sözleşme) — eski article
 * sahneden çıkarılıp yenisi eklenir, module-level `_wcfArticle` güncellenir.
 * Bir OBX birden fazla ana article içerebilir; konfigüratör tek ürün
 * gösterdiği için yalnızca ilki kullanılır.
 *
 * ASLA throw etmez: false dönerse çağıran `_pcon_full` fallback'ine geçer.
 *
 * @returns {Promise<boolean>}
 */
async function importObxIntoScene({ customerId, fileId, url }) {
  const manager = _wcfArticleManager;
  if (!manager || typeof manager.importObx !== "function") {
    console.warn("[quote-edit] importObx unavailable — manager not ready");
    return false;
  }

  const blob = await fetchStoredObx({ customerId, fileId, url });
  if (!blob) {
    console.warn("[quote-edit] no stored OBX for this line — falling back to properties");
    return false;
  }

  let imported;
  try {
    imported = await manager.importObx(blob, { importArticlesWithoutPosition: true });
  } catch (err) {
    console.warn("[quote-edit] importObx failed:", err?.message || err);
    return false;
  }

  const main = Array.isArray(imported) ? imported.find(Boolean) : null;
  if (!main) {
    console.warn("[quote-edit] importObx returned no article");
    return false;
  }

  const app = manager.app;
  const previous = _wcfArticle;

  try {
    app?.model?.addElement(main);
  } catch (err) {
    console.warn("[quote-edit] could not add imported article to the scene:", err?.message || err);
    return false;
  }

  if (previous && previous !== main) {
    try {
      app?.model?.removeElement(previous, true, true);
    } catch (err) {
      console.warn("[quote-edit] could not remove previous article:", err?.message || err);
    }
  }

  _wcfArticle = main;
  _obxUrlCache = "";

  // Kamera: ConfiguratorScene'in ilk yüklemedeki ortalamasıyla aynı.
  try {
    await main.waitUntilGeometryUpdated?.();
    const cameraControl = app?.viewer?.view?.cameraControl;
    cameraControl?.zoomToFitElements?.([main], { margin: 0.15 });
    app?.viewer?.requestRenderFrame?.();
  } catch (err) {
    console.warn("[quote-edit] camera refit after import failed:", err?.message || err);
  }

  console.log("[quote-edit] configuration restored from stored OBX");
  return true;
}

// ─── Store ─────────────────────────────────────────────────────────────────

const useConfiguratorStore = create((set, get) => ({
  // ── Config (initialize() tarafından set edilir) ──────────────────────────
  proxyBase: "",
  gatekeeperId: "",
  // Giriş yapmış müşterinin region tag'inden türetilir (Liquid). Boş →
  // gatekeeper proxy'si UK/default'a düşer.
  region: "",
  articleNumber: "",
  manufacturerId: "",
  currency: "TRY",
  customIcons: {},
  variantId: null,
  routesRoot: "/",
  addToCartLabel: "Add to Cart",
  successAction: "drawer-event",
  // null → metafield yok veya customer login değil → discount gösterilmez
  discountPercentage: null,
  productTitle: "",
  productImageUrl: "",
  productSku: "",
  customerName: "",
  // App bloğunun "Stool product" ayarı: { title, options, variants } | null
  stool: null,

  // ── UI State ─────────────────────────────────────────────────────────────
  loading: false,
  updating: false,
  error: null,
  properties: [],
  // pCon ham property snapshot'ı (tüm gizli alanlar dahil) — _pcon_full için
  rawSnapshot: [],
  price: null,

  // ── Cart State ────────────────────────────────────────────────────────────
  // null = henüz hazır değil (buton disabled), {} = WCF article yüklendi (hazır)
  cartProperties: null,
  quantity: 1,
  cartLoading: false,
  cartError: null,
  cartSuccess: false,

  // ── Quote List State (window.CalmaQuoteList — mağaza tarafı API) ──────────
  // quoteLoading: addItem çağrısı sırasında butonu kilitler
  // quoteSuccess: kısa "Teklif listesine eklendi" geri bildirimi
  // quoteError  : API yoksa / hata olursa kullanıcıya gösterilir
  quoteLoading: false,
  quoteError: null,
  quoteSuccess: false,

  // ── Quote line edit (Edit Quote → "Edit configuration") ──────────────────
  // quoteEdit: aktif intent ({ quotationId, quoteNumber, lineIndex, lineName,
  //            returnUrl }) — varsa "Add to Cart" yerine "Update Quote Line".
  // restoring: satırın konfigürasyonu geri yüklenirken true (buton kilitli).
  quoteEdit: null,
  restoring: false,

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: initialize — App.jsx'ten config alınır, ConfiguratorScene
  // tetiklenir (loading: true seti). Asıl WCF başlatma ConfiguratorScene'de.
  // ────────────────────────────────────────────────────────────────────────
  initialize(config) {
    // Dealer bir teklif satırını düzenlemek için mi geldi? (kardeş app yazar)
    const quoteEdit = config.customerLoggedIn === false ? null : getQuoteEditIntent();
    set({
      quoteEdit,
      restoring: false,
      proxyBase: config.proxyBase,
      gatekeeperId: config.gatekeeperId || "",
      region: config.region || "",
      articleNumber: config.articleNumber,
      manufacturerId: config.manufacturerId,
      currency: config.currency,
      customIcons: config.customIcons || {},
      variantId: config.variantId || null,
      routesRoot: config.routesRoot || "/",
      addToCartLabel: config.addToCartLabel || "Add to Cart",
      successAction: config.successAction || "drawer-event",
      discountPercentage: config.discountPercentage ?? null,
      productTitle: config.productTitle || "",
      productImageUrl: config.productImageUrl || "",
      productSku: config.productSku || "",
      customerName: config.customerName || "",
      stool: config.stool || null,
      loading: true,
      error: null,
      properties: [],
      rawSnapshot: [],
      price: null,
      cartProperties: null,
    });
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: refreshWcfPrice — eventArticleChanged listener ve dışarıdan
  // fiyat yenilenmesi için. Mevcut price null ise veya pricing procedure
  // hazır olduğunda tekrar çağrılır.
  // ────────────────────────────────────────────────────────────────────────
  async refreshWcfPrice() {
    if (!_wcfArticle) return;
    try {
      const priceData = await fetchWcfPrice(_wcfArticle);
      if (priceData?.price != null) {
        set({
          price: priceData.price,
          currency: priceData.currency || get().currency,
        });
      }
    } catch (err) {
      console.warn("[store] refreshWcfPrice failed:", err?.message || err);
    }
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: setWcfReady — ConfiguratorScene WCF yüklemeyi tamamladığında
  // çağırır; article ve propMap module-level değişkenlere yazılmış olmalı.
  // ────────────────────────────────────────────────────────────────────────
  async setWcfReady(article, articleManager, rawProps) {
    _wcfArticle = article;
    _wcfArticleManager = articleManager;
    _wcfPropMap = new Map(rawProps.map((r) => [r.key, r]));
    // Yeni article → önceki session'dan kalan OBX URL'i geçersiz.
    _obxUrlCache = "";

    const priceData = await fetchWcfPrice(article).catch(() => ({
      price: null,
      currency: "EUR",
    }));

    const mapped = await mapWcfProperties(rawProps).catch(() => []);
    const customIcons = get().customIcons;
    const properties = applyCustomIcons(mapped, customIcons);

    // ─── pCon / WCF property debug logs ─────────────────────────────────────
    console.group("[pCon] Properties — raw (WCF)");
    console.log("rawProps count:", rawProps.length);
    console.table(
      rawProps.map((r) => ({
        key: r.key,
        name: r.name,
        visible: r.visible,
        editable: r.editable,
        hasChoiceList: !!r.choiceList,
        value: typeof r.getValue === "function" ? r.getValue()?.value : "(n/a)",
      })),
    );
    // NOT: rawProps elemanlarını (WCF sınıf instance'ları) DOĞRUDAN
    // JSON.stringify etmiyoruz — `mOwner` gibi alanlar tüm pCon session/
    // katalog ağacına uzanır ve bu hem "circular structure" hem de
    // "Invalid string length" (V8 max string boyutu aşımı) hatasına yol
    // açar. Bunun yerine `mapWcfProperties` ile aynı zengin şekli
    // (id/label/type/editable/currentValue/options) ama filtresiz üreten
    // buildRawPropsRichForLog() çıktısını loglarız (bkz. fonksiyon yorumu).
    const rawPropsRich = await buildRawPropsRichForLog(rawProps).catch(() => []);
    console.log(
      "[pCon] Full raw properties (JSON):",
      JSON.stringify(truncateIconsForLog(rawPropsRich), null, 2),
    );
    console.groupEnd();

    console.group("[pCon] Properties — mapped (store)");
    console.log("mapped count:", properties.length);
    console.table(
      properties.map((p) => ({
        id: p.id,
        label: p.label,
        type: p.type,
        currentValue: p.currentValue,
        optionCount: p.options?.length ?? 0,
      })),
    );
    console.log(
      "[pCon] Full mapped properties (JSON):",
      JSON.stringify(truncateIconsForLog(properties), null, 2),
    );
    console.groupEnd();
    // ─────────────────────────────────────────────────────────────────────────

    set({
      properties,
      rawSnapshot: buildRawSnapshot(rawProps),
      price: priceData.price,
      currency: priceData.currency || get().currency,
      cartProperties: {}, // signal: WCF article hazır → cart butonu açılır
      loading: false,
    });

    // Not: ConfiguratorScene, setWcfReady bittikten hemen sonra
    // refreshWcfPrice() çağırır. Burada ek retry'a gerek yok.

    // Teklif satırı düzenleme modu: URL override'ları yerine satırın kayıtlı
    // konfigürasyonu geri yüklenir (saklı OBX → importObx; fallback olarak
    // `_pcon_full` property değerleri).
    if (get().quoteEdit) {
      await get().restoreQuoteEditLine();
      return;
    }

    // URL'deki property override'larını uygula
    const urlProps = readUrlProperties();
    if (Object.keys(urlProps).length > 0) {
      for (const [propId, value] of Object.entries(urlProps)) {
        const currentProp = properties.find((p) => p.id === propId);
        if (currentProp && currentProp.currentValue !== value) {
          get()
            .updateProperty(propId, value)
            .catch((e) => console.warn("[store] URL prop apply failed:", e.message));
        }
      }
    } else {
      syncCurrentToUrl(properties);
    }
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: setWcfError — ConfiguratorScene hata durumunda çağırır.
  // ────────────────────────────────────────────────────────────────────────
  setWcfError(err) {
    set({ error: err?.message || String(err), loading: false });
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: reloadArticleState — module-level `_wcfArticle`'dan property,
  // fiyat ve snapshot'ı yeniden okuyup store'u tazeler (importObx sonrası
  // yeni article için). updateProperty'nin getProperties zinciriyle aynı.
  // ────────────────────────────────────────────────────────────────────────
  async reloadArticleState() {
    if (!_wcfArticle) return;
    const [rawProps, priceData] = await Promise.all([
      _wcfArticle.getProperties(),
      fetchWcfPrice(_wcfArticle).catch(() => ({ price: null, currency: get().currency })),
    ]);
    _wcfPropMap = new Map(rawProps.map((r) => [r.key, r]));
    const mapped = await mapWcfProperties(rawProps).catch(() => []);
    set({
      properties: applyCustomIcons(mapped, get().customIcons),
      rawSnapshot: buildRawSnapshot(rawProps),
      price: priceData.price,
      currency: priceData.currency || get().currency,
    });
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: applySnapshotProperties — `_pcon_full.properties` snapshot'ındaki
  // değerleri sırayla uygular (sadece düzenlenebilir choice-list property'ler,
  // değeri farklı olanlar ve seçenek listesinde hâlâ sunulanlar). Sıralı
  // çalışır: bir seçim (örn. boyut) diğerlerinin seçenek listesini
  // değiştirebilir. Hem OBX yoksa fallback hem de OBX sonrası doğrulama.
  //
  // @returns {Promise<number>} uygulanan property sayısı
  // ────────────────────────────────────────────────────────────────────────
  async applySnapshotProperties(snapshot) {
    if (!Array.isArray(snapshot) || !snapshot.length) return 0;

    const BIG = 1e9;
    const orderMap = new Map(PROPERTY_ORDER.map((id, idx) => [id, idx]));
    const rank = (key) => (orderMap.has(key) ? orderMap.get(key) : BIG);
    const entries = snapshot
      .filter((p) => p && p.key && p.value != null && p.value !== "")
      .sort((a, b) => rank(a.key) - rank(b.key));

    let applied = 0;
    for (const p of entries) {
      // pCon'un yeniden adlandırdığı property'ler: eski satırın key'i güncel
      // article'da yoksa yeni karşılığına uygulanır (bkz. LEGACY_PROPERTY_KEYS).
      const key =
        !_wcfPropMap.has(p.key) && LEGACY_PROPERTY_KEYS[p.key]
          ? LEGACY_PROPERTY_KEYS[p.key]
          : p.key;
      const raw = _wcfPropMap.get(key);
      if (!raw || raw.editable === false || !raw.choiceList) continue;

      const current = typeof raw.getValue === "function" ? raw.getValue()?.value : null;
      if (current === p.value) continue;

      try {
        const choices =
          typeof raw.getChoices === "function" ? await raw.getChoices() : null;
        if (Array.isArray(choices) && choices.length && !choices.some((c) => c.value === p.value)) {
          console.warn(`[quote-edit] value no longer available, skipped: ${key} = ${p.value}`);
          continue;
        }
      } catch {
        /* choice list okunamadı — yine de dene */
      }

      try {
        await get().updateProperty(key, p.value);
        applied++;
      } catch (err) {
        console.warn(`[quote-edit] could not apply ${key} = ${p.value}:`, err?.message || err);
      }
    }
    return applied;
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: restoreQuoteEditLine — düzenlenen teklif satırının kayıtlı
  // konfigürasyonunu konfigüratöre yükler.
  //
  //   1. Çalışma kopyasından satırı bul (yoksa intent düşürülür, normal mod).
  //   2. Adet satırdan alınır.
  //   3. Aynı article ise saklı OBX → importObx (en sadık yol).
  //   4. `_pcon_full.properties` değerleri uygulanır — OBX yoksa fallback,
  //      varsa farklı kalan değerler için doğrulama (eşleşiyorsa no-op).
  // ────────────────────────────────────────────────────────────────────────
  async restoreQuoteEditLine() {
    const intent = getQuoteEditIntent();
    if (!intent) {
      set({ quoteEdit: null, restoring: false });
      return false;
    }

    const line = getQuoteEditLine(intent);
    if (!line) {
      console.warn("[quote-edit] working copy / line not found — intent dropped");
      clearQuoteEditIntent();
      set({
        quoteEdit: null,
        restoring: false,
        cartError:
          "The quotation line to edit could not be found (your unsaved quotation copy may have expired). Please reopen the quotation and try again.",
      });
      return false;
    }

    const props = line.properties || {};
    const full = parsePconFull(props);
    const { articleNumber } = get();
    const sameArticle =
      !full?.articleNumber || !articleNumber || String(full.articleNumber) === String(articleNumber);
    if (!sameArticle) {
      console.warn(
        `[quote-edit] line article (${full.articleNumber}) differs from page article (${articleNumber}) — OBX import skipped`,
      );
    }

    set({
      quoteEdit: intent,
      quantity: Math.max(1, parseInt(line.quantity, 10) || 1),
      restoring: true,
      updating: true,
      error: null,
      cartError: null,
    });

    try {
      let imported = false;
      if (sameArticle && (props._obxFileId || props._obxURL)) {
        imported = await importObxIntoScene({
          customerId: getCustomerId(),
          fileId: props._obxFileId || "",
          url: props._obxURL || "",
        });
        if (imported) {
          await get().reloadArticleState();
        }
      }

      const snapshot = Array.isArray(full?.properties) ? full.properties : [];
      const applied = await get().applySnapshotProperties(snapshot);
      console.log(
        `[quote-edit] line restored (obx: ${imported ? "yes" : "no"}, properties applied: ${applied})`,
      );

      if (!imported && !snapshot.length) {
        set({
          cartError:
            "This line carries no stored configuration data; the product opened with its default configuration.",
        });
      }
    } catch (err) {
      console.warn("[quote-edit] restore failed:", err?.message || err);
      set({ cartError: "The saved configuration could not be fully restored. Please review the selections before updating the quote line." });
    } finally {
      set({ restoring: false, updating: false });
      try {
        syncCurrentToUrl(get().properties);
        _wcfArticleManager?.app?.viewer?.requestRenderFrame?.();
      } catch {
        /* viewer dispose edilmiş olabilir */
      }
    }
    return true;
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: updateProperty
  //
  // setValue() EAIWS sunucusunu günceller; BabylonJS sahne güncellemesi ise
  // eventArticleChanged ateşlenince tamamlanır.
  //
  // Race-condition fix: her iki koşul da gerçekleşene kadar bekle:
  //   1. setValue() promise'i resolve (EAIWS onayı)
  //   2. eventArticleChanged event'i (sahne güncellemesi tamamlandı)
  // Her ikisi birleşince getProperties() çağrılır → UI + sahne senkron.
  // ────────────────────────────────────────────────────────────────────────
  async updateProperty(key, value) {
    const rawProp = _wcfPropMap.get(key);
    if (!rawProp || typeof rawProp.setValue !== "function") {
      console.warn("[store] updateProperty: prop not found in propMap:", key);
      return;
    }

    const { properties, customIcons } = get();

    // Konfigürasyon değişiyor → cache'li OBX URL'i artık eski konfigürasyonu
    // temsil ediyor. setValue başarısız olup revert edilse bile cache'i
    // düşürmek güvenli taraftır (en kötü senaryo: bir ekstra export).
    _obxUrlCache = "";

    // Optimistik güncelleme — seçim anında active görünür.
    const optimistic = properties.map((p) =>
      p.id === key ? { ...p, currentValue: value } : p,
    );
    set({ properties: optimistic, updating: true, error: null });
    syncCurrentToUrl(optimistic);

    try {
      // WCF'nin eventArticleChanged sistemi mevcut mu?
      const eventBus = _wcfArticleManager?.eventArticleChanged;
      const hasEventBus =
        eventBus && typeof eventBus.addListener === "function";

      // setValue() + eventArticleChanged'i birlikte bekle.
      // Eğer event sistemi yoksa sadece setValue() beklen.
      await new Promise((resolve, reject) => {
        let setValueDone = false;
        let articleChangedFired = !hasEventBus; // event yoksa önceden true
        let settled = false;

        // Güvenlik timeout'u — event hiç gelmezse yine ilerle.
        const timeoutId = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (hasEventBus) eventBus.removeListener(onChanged);
          console.warn("[store] updateProperty: eventArticleChanged timeout, proceeding");
          resolve();
        }, 10000);

        function tryResolve() {
          if (settled || !setValueDone || !articleChangedFired) return;
          settled = true;
          clearTimeout(timeoutId);
          resolve();
        }

        function onChanged() {
          eventBus.removeListener(onChanged);
          articleChangedFired = true;
          tryResolve();
        }

        if (hasEventBus) eventBus.addListener(onChanged);

        rawProp.setValue(value)
          .then(() => {
            setValueDone = true;
            tryResolve();
          })
          .catch((err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            if (hasEventBus) eventBus.removeListener(onChanged);
            reject(err);
          });
      });

      // Sahne güncellendikten sonra fresh properties ve fiyat al.
      if (!_wcfArticle) throw new Error("WCF article ref lost");

      const [rawProps, priceData] = await Promise.all([
        _wcfArticle.getProperties(),
        fetchWcfPrice(_wcfArticle),
      ]);

      // propMap'i güncelle — yeni raw ref'lerle
      _wcfPropMap = new Map(rawProps.map((r) => [r.key, r]));

      // ─── pCon / WCF debug log — updateProperty sonrası ────────────────────
      // Amaç: property değişikliği sonrası pCon'dan (WCF) DÖNEN HAM veriyi,
      // hiçbir dönüşüme uğratmadan, ekrana basılan (mapped) veriyle
      // karşılaştırmalı şekilde loglamak. Böylece "ekranda görünen yanlış"
      // sorunu; pCon'un kendisinin yanlış/değişmemiş veri döndürmesinden mi,
      // yoksa mapWcfProperties/applyCustomIcons dönüşümünden mi kaynaklanıyor
      // ayırt edilebilir. setWcfReady'deki ilk yükleme logu ile aynı format.
      console.group(`[pCon] updateProperty(${key} = ${JSON.stringify(value)}) — pCon'dan gelen ham veri`);
      console.log("rawProps count:", rawProps.length);
      console.table(
        rawProps.map((r) => ({
          key: r.key,
          name: r.name,
          visible: r.visible,
          editable: r.editable,
          hasChoiceList: !!r.choiceList,
          value: typeof r.getValue === "function" ? r.getValue()?.value : "(n/a)",
        })),
      );
      const rawPropsRich = await buildRawPropsRichForLog(rawProps).catch(() => []);
      console.log(
        "[pCon] updateProperty — Full raw properties (JSON, değişmemiş pCon verisi):",
        JSON.stringify(truncateIconsForLog(rawPropsRich), null, 2),
      );
      console.log("[pCon] updateProperty — Fiyat (pCon'dan gelen, önceki → yeni):", {
        previousPrice: get().price,
        previousCurrency: get().currency,
        newPrice: priceData.price,
        newCurrency: priceData.currency,
      });
      console.groupEnd();
      // ─────────────────────────────────────────────────────────────────────────

      const mapped = await mapWcfProperties(rawProps);
      const updatedProps = applyCustomIcons(mapped, customIcons);

      // ─── pCon / WCF debug log — ekrana basılacak (mapped) veri ────────────
      console.group(`[pCon] updateProperty(${key}) — ekrana basılacak mapped veri`);
      console.log("mapped count:", updatedProps.length);
      console.table(
        updatedProps.map((p) => ({
          id: p.id,
          label: p.label,
          type: p.type,
          currentValue: p.currentValue,
          optionCount: p.options?.length ?? 0,
        })),
      );
      console.log(
        "[pCon] updateProperty — Full mapped properties (JSON):",
        JSON.stringify(truncateIconsForLog(updatedProps), null, 2),
      );
      console.groupEnd();
      // ─────────────────────────────────────────────────────────────────────────

      set({
        properties: updatedProps,
        rawSnapshot: buildRawSnapshot(rawProps),
        price: priceData.price,
        currency: priceData.currency || get().currency,
        updating: false,
      });
      syncCurrentToUrl(updatedProps);

      // ────────────────────────────────────────────────────────────────────
      // Render frame yedek garantisi — WCF on-demand rendering kullanır.
      // ConfiguratorScene içindeki eventArticleChanged listener'ı zaten
      // requestRenderFrame() çağırıyor, ancak event timeout'a düştüğü
      // (yukarıdaki 10s safety timeout'u) veya WCF event'i kaçırdığı
      // durumlarda listener tetiklenmez. Bu yedek çağrı, property update
      // tamamlandıktan sonra canvas'ın eski state'te kalmamasını garanti
      // eder. Multiple requestRenderFrame çağrıları WCF tarafından
      // deduplicate edilir (mRenderFrameRequested flag), zararsız.
      // ────────────────────────────────────────────────────────────────────
      try {
        _wcfArticleManager?.app?.viewer?.requestRenderFrame?.();
      } catch (_e) { /* viewer dispose edilmiş olabilir */ }
    } catch (err) {
      console.warn("[store] updateProperty revert:", err?.message || err);
      // Optimistik state'i geri al
      syncCurrentToUrl(properties);
      set({ properties, updating: false, error: err?.message || String(err) });
    }
  },

  // ─── No-op: WCF ile hover prefetch gerekmez (client-side, anında update) ─
  prefetchProperty() {},

  // ─── Cart actions ─────────────────────────────────────────────────────────

  setQuantity(qty) {
    const n = parseInt(qty, 10);
    set({ quantity: Number.isFinite(n) && n >= 1 ? n : 1 });
  },

  setVariantId(variantId) {
    if (!variantId) return;
    const current = get().variantId;
    if (String(current) === String(variantId)) return;
    set({ variantId: String(variantId), cartError: null, cartSuccess: false });
  },

  resetCartFeedback() {
    set({ cartError: null, cartSuccess: false });
  },

  resetQuoteFeedback() {
    set({ quoteError: null, quoteSuccess: false });
  },

  // ────────────────────────────────────────────────────────────────────────
  // Aksiyon: addToQuoteList — ürünü mağazanın "Teklif Listesi" API'sine ekler.
  //
  // window.CalmaQuoteList.addItem(...) çağrılır. Gönderilen `properties` objesi
  // addToCart() ile BİREBİR aynıdır (buildShopifyProperties) — teklif draft
  // order'a dönüştüğünde _Configuration_Price / _currency buradan okunur.
  //
  // Sepete ekleme YAPILMAZ, yönlendirme YAPILMAZ. Mağazadaki sağ-alt rozet
  // sayacı kendi kendine güncellenir.
  // ────────────────────────────────────────────────────────────────────────
  async addToQuoteList() {
    const {
      properties,
      rawSnapshot,
      price,
      currency,
      articleNumber,
      manufacturerId,
      quantity,
      variantId,
      productTitle,
      productImageUrl,
      productSku,
      loading,
      updating,
      cartProperties,
      quoteLoading,
    } = get();

    if (quoteLoading) return false;

    if (loading || updating) {
      set({ quoteError: "Configuration is still loading. Please wait." });
      return false;
    }

    if (!cartProperties) {
      set({ quoteError: "Configuration not ready. Please wait." });
      return false;
    }

    // API yoksa güvenli davran (bayi değil veya script yüklenmemiş).
    const api = typeof window !== "undefined" ? window.CalmaQuoteList : null;
    if (!api || typeof api.addItem !== "function") {
      set({
        quoteError:
          "Quote list is not available. Please make sure you are signed in as a dealer.",
      });
      return false;
    }

    const numericVariantId = toNumericVariantId(variantId);
    if (!numericVariantId) {
      set({
        quoteError:
          "Could not detect a product variant on this page. Please reload and try again.",
      });
      return false;
    }

    set({ quoteLoading: true, quoteError: null, quoteSuccess: false });

    const safeQuantity = Math.max(1, parseInt(quantity, 10) || 1);

    // addToCart() ile aynı OBX export adımı — teklif listesi de draft order'a
    // dönüştüğü için `_obxURL` burada da taşınmalı. Aynı konfigürasyon için
    // cache'lendiğinden, önce sepete eklenmişse ek bir EAIWS round-trip'i olmaz.
    const obxUrl = await exportCurrentObxUrl();

    // addToCart() ile birebir aynı properties objesi
    const shopifyProperties = buildShopifyProperties({
      properties,
      price,
      currency,
      articleNumber,
      manufacturerId,
      safeQuantity,
      rawSnapshot,
      variantId: numericVariantId,
      obxUrl,
    });

    try {
      api.addItem({
        variant_id: numericVariantId,
        quantity: safeQuantity,
        properties: shopifyProperties,
        name: productTitle || articleNumber || null,
        image: productImageUrl || null,
        sku: productSku || articleNumber || null,
      });
      set({ quoteLoading: false, quoteSuccess: true });
      return true;
    } catch (err) {
      console.error("[Configurator] addToQuoteList error:", err);
      set({
        quoteLoading: false,
        quoteError: err?.message || "Failed to add to quote list.",
      });
      return false;
    }
  },

  /**
   * Cart-add akışı (üç dallı: teklif satırı güncelleme, preorder, normal).
   *
   * Backend `/api/pcon/cart-payload` fresh OBX/attachment URL'leri üretir.
   * WCF ile itemId artık null — backend yeni EAIWS session açar ve current
   * property değerlerini uygular.
   */
  async addToCart(successOverride = null) {
    const {
      properties,
      rawSnapshot,
      price,
      currency,
      articleNumber,
      manufacturerId,
      quantity,
      variantId,
      routesRoot,
      successAction,
      cartLoading,
      updating,
      loading,
      restoring,
      cartProperties,
      stool,
      productTitle,
      productImageUrl,
      productSku,
    } = get();

    if (cartLoading) return false;

    if (restoring) {
      set({ cartError: "The saved configuration is still being restored. Please wait." });
      return false;
    }

    if (loading || updating) {
      set({ cartError: "Configuration is still loading. Please wait." });
      return false;
    }

    if (!cartProperties) {
      set({ cartError: "Configuration not ready. Please wait." });
      return false;
    }

    if (!variantId) {
      set({
        cartError:
          "Could not detect a product variant on this page. Please reload and try again.",
      });
      return false;
    }

    const stoolLine = resolveStoolLine({ stool, properties });
    if (stoolLine?.error) {
      set({ cartError: stoolLine.error });
      return false;
    }

    set({ cartLoading: true, cartError: null, cartSuccess: false });

    const safeQuantity = Math.max(1, parseInt(quantity, 10) || 1);

    // OBX export — properties üretilmeden ÖNCE yapılır, çünkü URL payload'ın
    // bir parçası. `cartLoading` zaten set edildiği için buton spinner'da
    // bekler; hata/timeout durumunda "" döner ve akış kesilmez
    // (bkz. exportCurrentObxUrl).
    const obxUrl = await exportCurrentObxUrl();

    const shopifyProperties = buildShopifyProperties({
      properties,
      price,
      currency,
      articleNumber,
      manufacturerId,
      safeQuantity,
      rawSnapshot,
      variantId: toNumericVariantId(variantId),
      obxUrl,
    });

    const bundleId = stoolLine ? createBundleId() : null;
    const parentProperties = bundleId
      ? { ...shopifyProperties, [BUNDLE_ID_KEY]: bundleId, [BUNDLE_ROLE_KEY]: "parent" }
      : shopifyProperties;
    const stoolProperties = stoolLine
      ? buildStoolProperties({
          stoolLine,
          includedWith: productTitle || articleNumber,
          currency,
          bundleId,
          manufacturerId,
          quantity: safeQuantity,
          rawSnapshot,
        })
      : null;

    const items = [
      {
        id: variantId,
        quantity: safeQuantity,
        properties: parentProperties,
      },
    ];
    if (stoolLine) {
      items.push({
        id: stoolLine.variantId,
        quantity: safeQuantity,
        parent_id: Number(toNumericVariantId(variantId)),
        properties: stoolProperties,
      });
    }

    console.log("[cart] Shopify cart/add.js payload:", JSON.stringify({ items }, null, 2));

    try {
      // ── Dal 1: Teklif satırı güncelleme (Edit Quote → "Edit configuration")
      // Sepete DEĞİL, teklifin çalışma kopyasına yazılır; revizyon dealer
      // modalda "SAVE REVISION" dediğinde tek seferde oluşur.
      const quoteEditIntent = getQuoteEditIntent();
      if (quoteEditIntent) {
        const customerId = getCustomerId();

        // pCon OBX linki kısa ömürlü ve bu satır sepete girmediği için
        // storefront'un obx-capture.js'i onu göremez: hemen kopyalat ki
        // "Download OBX" revizyon kaydedildikten sonra da çalışsın.
        if (obxUrl) await captureObxUrl(customerId, obxUrl);

        const numericParent = toNumericVariantId(variantId);
        const pageUrl =
          window.location.pathname + (numericParent ? "?variant=" + numericParent : "");
        const lines = items.map((item, i) => {
          const isParent = i === 0;
          return {
            variant_id: toNumericVariantId(item.id),
            quantity: item.quantity,
            properties: item.properties,
            name: isParent
              ? productTitle || articleNumber || ""
              : stool?.title || "Included stool",
            variantTitle:
              !isParent && stoolLine ? `${stoolLine.material} / ${stoolLine.color}` : "",
            image: isParent ? productImageUrl || null : null,
            sku: isParent ? productSku || articleNumber || "" : "",
            url: isParent ? pageUrl : null,
          };
        });

        const session = replaceQuoteEditLine(quoteEditIntent, lines);
        if (!session) {
          window.alert(
            "❌ Could not update the quotation line: the unsaved quotation copy was not found (it may have expired). Please reopen the quotation and try again.",
          );
          clearQuoteEditIntent();
          set({ cartLoading: false, quoteEdit: null });
          return false;
        }

        clearQuoteEditIntent();
        set({ cartLoading: false, cartSuccess: true });
        window.location.href = quoteEditReturnUrl(quoteEditIntent);
        return true;
      }

      // ── Dal 2: Preorder
      const preorderIntent = getPreorderIntent();

      if (preorderIntent) {
        const customerId = getCustomerId();
        let preorderResult;
        try {
          preorderResult = await postPreorderAddLine({
            logged_in_customer_id: customerId,
            draftOrderId: preorderIntent.draftOrderId,
            lines: items.map((item) => ({
              variantId: item.id,
              quantity: item.quantity,
              properties: item.properties,
            })),
          });
        } catch (err) {
          console.error("[Configurator] Preorder add-line error:", err);
          window.alert("❌ Could not add to preorder. Please try again.");
          set({ cartLoading: false });
          return false;
        }

        if (!preorderResult || preorderResult.error) {
          const detail = preorderResult?.error || "Unknown error";
          window.alert("❌ Could not add to preorder: " + detail);
          set({ cartLoading: false });
          return false;
        }

        const draftName =
          preorderResult.draftOrder?.name ||
          preorderIntent.draftOrderName ||
          "preorder";
        window.alert("✅ Product added to Preorder " + draftName);

        clearPreorderIntent();
        set({ cartLoading: false, cartSuccess: true });
        window.location.href =
          "/pages/b2b-account#preorder-" + preorderIntent.draftOrderId;
        return true;
      }

      // Normal mod — WCF properties doğrudan Shopify cart/add.js'e gönderilir.
      // Backend EAIWS round-trip yok: tam konfigürasyon zaten WCF state'inde.
      const cartPayload = await postCartAdd(routesRoot, items);
      set({ cartLoading: false, cartSuccess: true });

      // successAction'a göre post-add davranışı:
      // successOverride parametresi verilmişse o kullanılır (örn. guest modu),
      // yoksa store'daki successAction ayarı geçerlidir.
      //   drawer-event → drawer cart event'lerini dispatch et (Dawn ve türevleri)
      //   redirect      → /cart sayfasına yönlendir
      //   reload        → sayfayı yenile
      //   none          → hiçbir şey yapma
      const effectiveAction = successOverride ?? successAction;
      if (effectiveAction === "redirect") {
        window.setTimeout(() => {
          window.location.href =
            (window.Shopify?.routes?.root || "/").replace(/\/$/, "") + "/cart";
        }, 0);
      } else if (effectiveAction === "reload") {
        window.setTimeout(() => window.location.reload(), 0);
      } else if (effectiveAction !== "none") {
        dispatchCartUpdateEvents(cartPayload);
      }
      return true;
    } catch (err) {
      set({
        cartLoading: false,
        cartError: err?.message || "Failed to add to cart",
      });
      return false;
    }
  },

  setLoading(loading) {
    set({ loading });
  },

  setError(error) {
    set({ error });
  },

  // ──────────────────────────────────────────────────────────────────────────
  // exportRequest — "Add to Request" butonu için Excel indirme aksiyonu.
  //
  // addToCart() ile aynı configDividers yapısını kullanır (fiyat hariç).
  // Gerçek cart-add yapılmaz; yalnızca xlsx dosyası oluşturulup indirilir.
  // ──────────────────────────────────────────────────────────────────────────
  async exportRequest() {
    const {
      properties,
      articleNumber,
      manufacturerId,
      quantity,
      productTitle,
      productImageUrl,
      customerName,
    } = get();

    const safeQuantity = Math.max(1, parseInt(quantity, 10) || 1);

    // configDividers — addToCart() ile aynı kategori / divider mantığı
    const grouped = new Map();
    for (const p of properties) {
      if (p.currentValue == null || p.currentValue === "") continue;
      const cat = getPropertyCategory(p.id);
      if (!grouped.has(cat)) grouped.set(cat, []);
      const selectedOption = (p.options || []).find(
        (o) => o.value === p.currentValue,
      );
      const selectedLabel = selectedOption?.label || String(p.currentValue);
      grouped.get(cat).push({ label: p.label, selectedLabel });
    }

    // FALLBACK: aynı etiketli görünür property yoksa forced kayıt eklenir
    // (buildShopifyProperties ile aynı davranış — kullanıcı seçimini ezmez).
    const existingLabels = new Set();
    for (const items of grouped.values()) {
      for (const it of items) existingLabels.add(it.label);
    }
    for (const forced of HIDDEN_CART_FORCED) {
      if (existingLabels.has(forced.propLabel)) continue;
      const cat = getPropertyCategory(forced.id);
      if (!grouped.has(cat)) grouped.set(cat, []);
      grouped.get(cat).push({
        label: forced.propLabel,
        selectedLabel: forced.displayLabel,
      });
    }

    const orderedCats = [
      ...CATEGORY_ORDER.filter((c) => grouped.has(c)),
      ...[...grouped.keys()].filter((c) => !CATEGORY_ORDER.includes(c)),
    ];

    const configDividers = {};
    let dividerIdx = 1;
    for (const cat of orderedCats) {
      const items = grouped.get(cat);
      if (!items || items.length === 0) continue;
      configDividers[`divider ${dividerIdx}`] = cat;
      dividerIdx++;
      for (const { label, selectedLabel } of items) {
        configDividers[label] = selectedLabel;
      }
    }

    try {
      const { exportToExcel } = await import("../utils/excel-export.js");
      await exportToExcel({
        articleNumber,
        manufacturerId,
        productTitle,
        productImageUrl,
        quantity: safeQuantity,
        customerName,
        configDividers,
      });
    } catch (err) {
      console.error("[exportRequest] Excel export failed:", err);
      window.alert("Excel export failed: " + (err?.message || String(err)));
    }
  },
}));

// ─── Custom icon override logic (aynen korundu) ───────────────────────────────

const SOCKET_PROPERTY_IDS = new Set(["OI_NONE_PROPCLASS.PRIZ_TIPI"]);

const SOCKET_ICON_PATTERNS = [
  { keys: ["german", "deutsch", "alman"], iconKey: "german" },
  { keys: ["multi", "universal", "coklu", "çoklu"], iconKey: "multi" },
  { keys: ["swiss", "schweiz", "isvicre", "isviçre"], iconKey: "swiss" },
  { keys: ["uk", "british", "britisch", "ingiliz"], iconKey: "uk" },
  { keys: ["us", "american", "amerikan", "amerika"], iconKey: "american" },
];

const DIMENSION_PROPERTY_ID = "MT_TEXT.Meta_Dimension";

const DIMENSION_DEPENDENT_ICONS = {
  m_100_140: {
    "MEDIAWALL.MEDIAWALL": {
      false: "withoutMediawall",
      true: "withMediawall",
    },
    "KOLTUK_4U.KOLTUK": {
      false: "forUWithoutSofa",
      true: "forUWithSofa",
    },
  },
  m_100_220: {
    "KOLTUK.KOLTUK": {
      false: "mediumLargeForAllWithoutSofa",
      true: "mediumLargeForAllWithSofa",
    },
  },
  m_144_220: {
    "KOLTUK_L.KOLTUK": {
      false: "mediumLargeForAllWithoutSofa",
      true: "mediumLargeForAllWithSofa",
    },
  },
  m_188_220ALL: {
    "MASA_FA.MASA": {
      false: "mediumLargeForAllWithoutSofa",
      true: "mediumLargeForAllWithSofa",
    },
  },
};

function applyCustomIcons(properties, customIcons) {
  if (!customIcons || typeof customIcons !== "object") return properties;
  let result = applyVariantPickerIcons(properties, customIcons.variantPicker);
  result = applySocketIcons(result, customIcons.socket);
  result = applyContextualIcons(result, customIcons.contextual);
  return result;
}

let variantPickerLookup = null;
let variantPickerSource = null;

function getVariantPickerLookup(variantPicker) {
  if (variantPickerSource === variantPicker && variantPickerLookup) {
    return variantPickerLookup;
  }
  variantPickerSource = variantPicker;
  variantPickerLookup = new Map();
  if (variantPicker && typeof variantPicker === "object") {
    for (const [code, url] of Object.entries(variantPicker)) {
      if (!code || !url) continue;
      variantPickerLookup.set(normalizeCode(code), url);
    }
  }
  return variantPickerLookup;
}

function normalizeCode(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function applyVariantPickerIcons(properties, variantPicker) {
  const lookup = getVariantPickerLookup(variantPicker);
  if (lookup.size === 0) return properties;

  return properties.map((prop) => {
    let touched = false;
    const newOptions = prop.options.map((opt) => {
      if (opt.icon) return opt;
      const url = lookup.get(normalizeCode(opt.value));
      if (!url) return opt;
      touched = true;
      return { ...opt, icon: url };
    });
    if (!touched) return prop;
    return { ...prop, type: "color", options: newOptions };
  });
}

function applySocketIcons(properties, socketIcons) {
  if (!socketIcons) return properties;
  return properties.map((prop) => {
    if (!isSocketProperty(prop)) return prop;
    const newOptions = overrideSocketIcons(prop.options, socketIcons);
    const hasIcon = newOptions.some((o) => o.icon);
    return { ...prop, type: hasIcon ? "color" : prop.type, options: newOptions };
  });
}

function applyContextualIcons(properties, contextual) {
  if (!contextual) return properties;
  const dimensionProp = properties.find((p) => p.id === DIMENSION_PROPERTY_ID);
  const dimensionValue = dimensionProp?.currentValue;
  if (!dimensionValue) return properties;
  const ruleSet = DIMENSION_DEPENDENT_ICONS[dimensionValue];
  if (!ruleSet) return properties;

  return properties.map((prop) => {
    const optionRules = ruleSet[prop.id];
    if (!optionRules) return prop;
    const newOptions = prop.options.map((opt) => {
      const iconKey = optionRules[opt.value];
      const url = iconKey ? contextual[iconKey] : null;
      return url ? { ...opt, icon: url } : opt;
    });
    const hasIcon = newOptions.some((o) => o.icon);
    return { ...prop, type: hasIcon ? "color" : prop.type, options: newOptions };
  });
}

function isSocketProperty(prop) {
  if (!prop) return false;
  if (SOCKET_PROPERTY_IDS.has(prop.id)) return true;
  return /steckdose|socket|priz/i.test(prop.label || "");
}

function overrideSocketIcons(options, socketIcons) {
  if (!socketIcons || !Array.isArray(options)) return options;
  return options.map((opt) => {
    const customIcon = matchSocketIcon(opt, socketIcons);
    return customIcon ? { ...opt, icon: customIcon } : opt;
  });
}

function matchSocketIcon(opt, map) {
  const haystack = `${opt.value || ""} ${opt.label || ""}`.toLowerCase();
  for (const { keys, iconKey } of SOCKET_ICON_PATTERNS) {
    if (keys.some((k) => haystack.includes(k))) {
      return map[iconKey] || null;
    }
  }
  return null;
}

export default useConfiguratorStore;
