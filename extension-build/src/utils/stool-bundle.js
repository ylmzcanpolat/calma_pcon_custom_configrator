/**
 * Calma Small + ücretsiz Gravity Stool bağı.
 *
 * Konfigürasyonda "STOOL OPTION" = YES seçiliyse, app bloğunun "Stool product"
 * ayarında seçilen ürünün (Gravity Stool) döşeme seçimine uyan varyantı Calma
 * ile aynı istekte, Calma'nın nested (child) satırı olarak sepete eklenir.
 *
 * Satırlar `_bundle_id` (ortak) + `_bundle_role` ("parent" | "child") ile
 * birbirine bağlanır. Shopify'ın nested ilişkisi Draft Order'a taşınmadığı
 * için tema, Generate Quote, preorder endpoint'leri ve Axapta payload'ı bu
 * iki property'yi okur — key isimleri bu tüketicilerle sözleşmedir.
 */

export const BUNDLE_ID_KEY = "_bundle_id";
export const BUNDLE_ROLE_KEY = "_bundle_role";

const STOOL_OPTION = { labels: ["STOOL OPTION"] };
const STOOL_YES = "YES";

// pCon, tabure döşeme property'lerini yeniden adlandırdı:
//   NRUS_PG_SOFA  ("UPHOLSTERY GROUP")      → NRUS_DOSEME_SERI_FONT ("UPHOLSTERY GROUP")
//   NRUS_MAT_SOFA ("FONT UPHOLSTERY SERIE") → NRUS_DOSEME_RENK_FONT ("UPHOLSTERY COLOR")
// Güncel id'ler önce denenir; eski id/etiketler, eski veriyi sunan bir
// gatekeeper/katalog sürümüne karşı yedek olarak tutulur.
const MATERIAL_ID = "[Character]NRUS_DOSEME_SERI_FONT";
const COLOR_ID = "[Character]NRUS_DOSEME_RENK_FONT";
const LEGACY_MATERIAL_ID = "[Character]NRUS_PG_SOFA";
const LEGACY_COLOR_ID = "[Character]NRUS_MAT_SOFA";

const MATERIAL_SOURCE = {
  ids: [MATERIAL_ID, LEGACY_MATERIAL_ID],
  labels: ["UPHOLSTERY GROUP"],
};
const COLOR_SOURCE = {
  ids: [COLOR_ID, LEGACY_COLOR_ID],
  labels: ["UPHOLSTERY COLOR", "FONT UPHOLSTERY SERIE"],
};

/**
 * Eski pCon property key'i → güncel key. Yeniden adlandırmadan önce kaydedilen
 * teklif satırlarının `_pcon_full.properties` snapshot'ları eski key'leri taşır;
 * satır geri yüklenirken değerler bu eşlemeyle güncel property'ye uygulanır.
 */
export const LEGACY_PROPERTY_KEYS = {
  [LEGACY_MATERIAL_ID]: MATERIAL_ID,
  [LEGACY_COLOR_ID]: COLOR_ID,
};

const MATERIAL_OPTION = "Upholstery Material";
const COLOR_OPTION = "Upholstery Color";

function norm(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

function codeOf(value) {
  return norm(value).split(" - ")[0];
}

/** Önce id'ler (sırayla), bulunamazsa etiketlerden biriyle eşleşen ilk property. */
function findProperty(properties, { ids = [], labels = [] }) {
  for (const id of ids) {
    const byId = properties.find((p) => p.id === id);
    if (byId) return byId;
  }
  const wanted = labels.map(norm);
  return properties.find((p) => wanted.includes(norm(p.label))) || null;
}

function selectedLabel(prop) {
  if (!prop || prop.currentValue == null || prop.currentValue === "") return "";
  const option = (prop.options || []).find((o) => o.value === prop.currentValue);
  return String(option?.label ?? prop.currentValue);
}

function findVariant(variants, materialIdx, colorIdx, material, color, compare) {
  return variants.find(
    (v) =>
      compare(v.options?.[materialIdx], material) &&
      compare(v.options?.[colorIdx], color),
  );
}

/**
 * @typedef {{ id: string, label: string, value: string, selectedLabel: string }} StoolSource
 *   Calma'nın stool'a ait pCon property'si (ham kod + görünen etiket).
 */

function toSource(prop) {
  return {
    id: String(prop.id ?? ""),
    label: String(prop.label ?? ""),
    value: String(prop.currentValue),
    selectedLabel: selectedLabel(prop),
  };
}

/**
 * @param {{ stool: object|null, properties: object[] }} args
 * @returns {null | { error: string } | {
 *   variantId: number, material: string, color: string,
 *   articleNumber: string, sources: StoolSource[]
 * }}
 *   null → stool eklenmeyecek (ürün ayarlı değil veya stool seçilmemiş)
 */
export function resolveStoolLine({ stool, properties }) {
  if (!stool || !Array.isArray(stool.variants) || stool.variants.length === 0) {
    return null;
  }
  if (norm(selectedLabel(findProperty(properties, STOOL_OPTION))) !== STOOL_YES) {
    return null;
  }

  const materialProp = findProperty(properties, MATERIAL_SOURCE);
  const colorProp = findProperty(properties, COLOR_SOURCE);
  const material = selectedLabel(materialProp);
  const color = selectedLabel(colorProp);
  if (!material || !color) {
    return {
      error: "Please select the upholstery group and upholstery color for the included stool.",
    };
  }

  const options = (stool.options || []).map(norm);
  const materialIdx = options.indexOf(norm(MATERIAL_OPTION));
  const colorIdx = options.indexOf(norm(COLOR_OPTION));
  if (materialIdx === -1 || colorIdx === -1) {
    return { error: "The included stool product is not set up correctly." };
  }

  const variant =
    findVariant(stool.variants, materialIdx, colorIdx, material, color, (a, b) => norm(a) === norm(b)) ||
    findVariant(stool.variants, materialIdx, colorIdx, material, color, (a, b) => codeOf(a) === codeOf(b));

  if (!variant) {
    return {
      error: `No matching stool found for ${material} / ${color}. Please contact us.`,
    };
  }

  return {
    variantId: Number(variant.id),
    material: variant.options[materialIdx],
    color: variant.options[colorIdx],
    articleNumber: String(stool.articleNumber ?? "").trim(),
    sources: [toSource(materialProp), toSource(colorProp)],
  };
}

/**
 * Stool'un `_pcon_full.properties` kaydı: Calma'nın WCF snapshot'ındaki kayıt
 * birebir kullanılır; snapshot'ta yoksa store property'sinden aynı şekil kurulur.
 */
function pconPropertyFor(source, rawSnapshot) {
  const raw = Array.isArray(rawSnapshot)
    ? rawSnapshot.find((r) => r?.key === source.id)
    : null;
  if (raw) return { ...raw };
  return {
    key: source.id,
    name: source.label,
    visible: true,
    editable: true,
    hasChoiceList: true,
    value: source.value,
  };
}

export function createBundleId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Stool satırının sepet property'leri — Calma'nın formatıyla aynı: görünen
 * etiketler Calma'nın property adları/etiketleri, `_pcon_full` ise Calma'nın
 * ham pCon kayıtları (Axapta `pcon.properties` bunları okur).
 */
export function buildStoolProperties({
  stoolLine,
  includedWith,
  currency,
  bundleId,
  manufacturerId,
  quantity,
  rawSnapshot,
}) {
  const { articleNumber, sources } = stoolLine;
  const visible = {};
  for (const source of sources) {
    visible[source.label] = source.selectedLabel;
  }
  const descStr = [articleNumber, manufacturerId || null, ...sources.map((s) => s.selectedLabel)]
    .filter(Boolean)
    .join(" / ");

  return {
    ...visible,
    "Included with": includedWith,
    _description: descStr,
    _Configuration_Price: "0",
    _currency: currency || "EUR",
    ...(articleNumber ? { _vendormat: articleNumber, _ext_product_id: articleNumber } : {}),
    _Configuration: descStr,
    _pcon_full: JSON.stringify({
      articleNumber: articleNumber || "",
      manufacturerId: manufacturerId || "",
      price: 0,
      currency: currency || "EUR",
      quantity,
      variantId: String(stoolLine.variantId),
      properties: sources.map((source) => pconPropertyFor(source, rawSnapshot)),
    }),
    [BUNDLE_ID_KEY]: bundleId,
    [BUNDLE_ROLE_KEY]: "child",
  };
}
