// Netlify Function: alterações do catálogo feitas no painel (público, só leitura)
// /.netlify/functions/catalog  -> { products, added, kits, settings, v, updatedAt }
const { getDoc } = require('../lib/catalog');

exports.handler = async function (event) {
  try {
    const doc = await getDoc(event);
    // custo dos produtos é só seu: não vai para o site
    const products = {};
    Object.keys(doc.products || {}).forEach(id => { const p = Object.assign({}, doc.products[id]); delete p.cost; products[id] = p; });
    return {
      statusCode: 200,
      headers: { 'Cache-Control': 'public, max-age=20', 'Content-Type': 'application/json' },
      body: JSON.stringify({ products, added: doc.added, kits: doc.kits || {}, settings: doc.settings || {}, v: doc.v || 0, updatedAt: doc.updatedAt })
    };
  } catch (err) {
    console.error('Erro ao ler catálogo:', err);
    return { statusCode: 200, headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ products: {}, added: {}, v: 0 }) };
  }
};
