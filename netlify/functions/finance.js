// Função: controle financeiro da loja (só no painel, protegido pela senha).
// Rota: /.netlify/functions/finance
//   POST { op: 'get' }                    -> o caderno financeiro
//   POST { op: 'save', doc, baseV }       -> salva tudo (recusa se outra aba salvou antes)
//
// O caderno guarda o que não está nos pedidos do site:
//   settings  : taxa do cartão, kit de embalagem padrão
//   costs     : custo de cada produto (id do produto do site -> R$ por unidade, já com frete)
//   materials : embalagens e brindes (total pago, quantidade comprada) + buys (cada compra)
//   orders    : ajustes por pedido (frete que você pagou, embalagens usadas, custo extra)
//   expenses  : despesas (únicas ou mensais), inclusive campanhas pagas
//   purchases : compras de mercadoria
//   legacy    : vendas antigas, anteriores ao painel (vieram da planilha)
// Nada disso vai para o site: só a senha do painel abre.

const crypto = require('crypto');
const { blobStore } = require('../lib/blobs');

const KEY = 'doc';
const MAX = 900000;

function isAdmin(event, bodyPassword) {
  const given = (event.headers && (event.headers['x-admin-password'] || event.headers['X-Admin-Password'])) || bodyPassword || '';
  const real = process.env.ADMIN_PASSWORD || '';
  if (!given || !real) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

function emptyDoc() {
  return { v: 0, updatedAt: null, settings: { cardFee: 0.079, packDefault: {} }, costs: {}, materials: [], orders: {}, expenses: [], purchases: [], legacy: [] };
}
function shape(d) {
  const e = emptyDoc();
  if (!d || typeof d !== 'object') return e;
  return {
    v: Number(d.v) || 0,
    updatedAt: d.updatedAt || null,
    importedAt: d.importedAt || undefined,
    settings: Object.assign(e.settings, d.settings && typeof d.settings === 'object' ? d.settings : {}),
    costs: d.costs && typeof d.costs === 'object' ? d.costs : {},
    materials: Array.isArray(d.materials) ? d.materials : [],
    orders: d.orders && typeof d.orders === 'object' ? d.orders : {},
    expenses: Array.isArray(d.expenses) ? d.expenses : [],
    purchases: Array.isArray(d.purchases) ? d.purchases : [],
    legacy: Array.isArray(d.legacy) ? d.legacy : []
  };
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Método não permitido' }) };
  if ((event.body || '').length > MAX + 5000) return { statusCode: 413, body: JSON.stringify({ error: 'Dados grandes demais' }) };
  let b; try { b = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'JSON inválido' }) }; }
  if (!isAdmin(event, b.password)) return { statusCode: 401, body: JSON.stringify({ error: 'Senha incorreta' }) };

  const store = blobStore('finance', event);
  try {
    const cur = shape(await store.get(KEY, { type: 'json' }).catch(() => null));
    if (b.op === 'get') {
      return { statusCode: 200, headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ success: true, doc: cur }) };
    }
    if (b.op === 'save') {
      if (Number(b.baseV) !== cur.v) {
        return { statusCode: 409, body: JSON.stringify({ error: 'O financeiro foi alterado em outra aba. Atualizei para a versão mais nova: confira e salve de novo.', doc: cur }) };
      }
      const next = shape(b.doc);
      next.v = cur.v + 1;
      next.updatedAt = new Date().toISOString();
      if (JSON.stringify(next).length > MAX) return { statusCode: 413, body: JSON.stringify({ error: 'Dados grandes demais' }) };
      await store.setJSON(KEY, next);
      return { statusCode: 200, body: JSON.stringify({ success: true, doc: next }) };
    }
    return { statusCode: 400, body: JSON.stringify({ error: 'Operação inválida' }) };
  } catch (err) {
    console.error('Erro no financeiro:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Erro ao acessar o financeiro. Tente de novo.' }) };
  }
};
