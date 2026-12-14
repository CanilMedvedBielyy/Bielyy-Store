// Conferência de preço no servidor: o site calcula o preço no navegador da cliente, e o navegador
// pode estar com uma versão antiga da página (ou alguém pode mexer no código da página).
// Antes de aceitar um pedido, conferimos se o valor dos produtos não ficou abaixo do mínimo possível
// com os preços de verdade do catálogo. Se ficou, o pedido é recusado e a cliente recarrega a página.
//
// O mínimo é calculado para nunca barrar uma compra legítima: usa o menor preço Pix de cada produto,
// já com o maior desconto que o site dá (8% dos kits + o maior cupom), menos R$ 10 de cupom fixo e uma folga de 2%.

const { getDoc } = require('./catalog');

const SITE = 'https://bielyystore.com.br';
const KIT_DISCOUNT = 0.08;     // desconto dos kits
const MAX_COUPON_PCT = 0.15;   // maior cupom em % (CPM15)
const MAX_COUPON_FIXED = 10;   // maior cupom fixo (BIELYY10)
const slackOf = (v) => Math.max(2, v * 0.02); // folga para arredondamentos (preço de kit termina em ,90)
// Cupom de teste (total R$ 1,00): só vale para as contas da loja
const TEST_COUPON = '1478180803';
const STORE_EMAILS = ['bielyystore@gmail.com', 'medvedbielyy@outlook.com', 'lulubonini@hotmail.com'];

let CACHE = null, CACHE_AT = 0;

function readArray(html, name) {
  const m = html.match(new RegExp('const ' + name + ' = (\\[[\\s\\S]*?\\]);\\n'));
  if (!m) return [];
  try { return JSON.parse(m[1]); } catch (e) { return []; }
}
const minPixOf = (variants) => {
  const vals = (variants || []).map(v => Number(v.pix) || Number(v.cartao) || 0).filter(n => n > 0);
  return vals.length ? Math.min(...vals) : 0;
};

// menor preço Pix de cada produto (id -> R$), com as mudanças feitas no painel
async function loadMinPrices(event) {
  if (CACHE && Date.now() - CACHE_AT < 5 * 60e3) {
    // o painel pode ter mudado preço: as mudanças do painel são lidas sempre
    return applyDoc(CACHE, await getDoc(event));
  }
  const base = (process.env.URL || SITE).replace(/\/$/, '');
  const res = await fetch(base + '/index.html', { headers: { 'Cache-Control': 'no-cache' } });
  if (!res.ok) throw new Error('index.html ' + res.status);
  const html = await res.text();
  const fams = readArray(html, 'PRODUCT_FAMILIES').filter(p => !p.kit);
  if (!fams.length) throw new Error('catálogo vazio');
  const baseMap = {};
  fams.forEach(p => { baseMap[String(p.id)] = minPixOf(p.variants); });
  CACHE = baseMap; CACHE_AT = Date.now();
  return applyDoc(baseMap, await getDoc(event));
}
function applyDoc(baseMap, doc) {
  const out = Object.assign({}, baseMap);
  const P = (doc && doc.products) || {}, A = (doc && doc.added) || {};
  Object.keys(A).forEach(k => { const a = A[k]; const id = String(a.id || k); const m = minPixOf(a.variants); if (m) out[id] = m; });
  Object.keys(P).forEach(id => { const o = P[id]; if (o && Array.isArray(o.variants)) { const m = minPixOf(o.variants); if (m) out[String(id)] = m; } });
  return out;
}

// items: [{ productId, qty, preorder }], stockItems: [{ productId, qty }]
// paid: valor dos produtos que a cliente vai pagar (subtotal antes do cupom) — e o total com cupom
async function checkPrices(event, { items, stockItems, subtotal, total, couponCode, credit, shipping, accountEmail }) {
  const result = { ok: true, checked: false };
  const code = String(couponCode || '').toUpperCase();
  const isStore = STORE_EMAILS.includes(String(accountEmail || '').trim().toLowerCase());
  if (code === TEST_COUPON && !isStore) {
    return { ok: false, checked: true, reason: 'cupom de teste fora da conta da loja', message: 'Esse cupom não é válido.' };
  }
  let prices;
  try { prices = await loadMinPrices(event); }
  catch (e) { console.error('Conferência de preço indisponível:', e && e.message); return Object.assign(result, { reason: 'sem catálogo' }); }
  result.checked = true;

  // produtos de verdade que saem do estoque (kits já abertos em cada item)
  const units = {};
  (Array.isArray(stockItems) ? stockItems : []).forEach(s => {
    const id = String(s.productId || ''); const q = Math.max(0, Math.floor(Number(s.qty) || 0));
    if (id && q) units[id] = (units[id] || 0) + q;
  });
  // produtos avulsos do carrinho têm de estar na lista do estoque (senão alguém tirou da lista)
  const sellable = (Array.isArray(items) ? items : []).filter(it => !it.preorder);
  for (const it of sellable) {
    const id = String(it.productId || '');
    if (id && Number(id) < 9000 && prices[id] && !(units[id] >= (Number(it.qty) || 1))) {
      units[id] = Math.max(units[id] || 0, Number(it.qty) || 1);
    }
  }
  // cada kit tem pelo menos 2 produtos
  const kitUnits = sellable.filter(it => Number(it.productId) >= 9000).reduce((a, it) => a + 2 * (Number(it.qty) || 1), 0);
  const listed = Object.values(units).reduce((a, b) => a + b, 0);
  if (kitUnits && listed < kitUnits) {
    return Object.assign(result, { ok: false, reason: 'kit sem itens', message: 'Seu carrinho está desatualizado. Atualize a página e monte o pedido de novo, por favor.' });
  }

  let list = 0; // valor de tabela no Pix
  Object.keys(units).forEach(id => { list += (prices[id] || 0) * units[id]; });
  list = Math.round(list * 100) / 100;
  const hasCoupon = !!code && code !== TEST_COUPON;
  const slack = slackOf(list);
  const minSubtotal = list * (1 - KIT_DISCOUNT) - slack;
  const minAfterCoupon = list * (1 - KIT_DISCOUNT) * (1 - (hasCoupon ? MAX_COUPON_PCT : 0)) - (hasCoupon ? MAX_COUPON_FIXED : 0) - slack;
  const sub = Number(subtotal) || 0;
  const products = (Number(total) || 0) - (Number(shipping) || 0) + (Number(credit) || 0); // o que a cliente paga pelos produtos
  Object.assign(result, { list, minSubtotal: Math.round(minSubtotal * 100) / 100, subtotal: sub, products: Math.round(products * 100) / 100 });
  if (code === TEST_COUPON && isStore) return Object.assign(result, { reason: 'cupom de teste da loja' });
  if (list > 0 && (sub < minSubtotal || products < minAfterCoupon)) {
    return Object.assign(result, { ok: false, reason: 'valor abaixo do preço', message: 'Os preços do site foram atualizados. Atualize a página (puxe para baixo ou aperte F5) e confira o carrinho antes de finalizar, por favor. 💜' });
  }
  return result;
}

module.exports = { checkPrices, loadMinPrices, TEST_COUPON };
