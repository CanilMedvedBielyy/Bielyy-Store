// Lista de produtos para o Google Merchant Center (Google Shopping e anúncios de produtos)
// Endereço: https://bielyystore.com.br/google-feed.xml
//
// Monta sozinha, sempre atualizada, a partir do site + do que foi mudado no painel:
//   - nome, descrição, marca, foto, preço (o preço do cartão, o mesmo que aparece na página do produto)
//   - estoque: "em estoque" ou "esgotado"
//   - produtos escondidos no painel, "sob encomenda" e "aguardando chegada" ficam de fora
// No Merchant Center: Produtos → Fontes de dados → Adicionar fonte → "Adicionar produtos de um arquivo"
// → "Inserir um link" → https://bielyystore.com.br/google-feed.xml (busca diária).
const { getDoc } = require('../lib/catalog');

const SITE = 'https://bielyystore.com.br';

function productSlug(f) {
  return f.id + '-' + String(f.name || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}
function readArray(html, name) {
  const m = html.match(new RegExp('const ' + name + ' = (\\[[\\s\\S]*?\\]);\\n'));
  if (!m) return [];
  try { return JSON.parse(m[1]); } catch (e) { return []; }
}
function readImages(html) {
  const m = html.match(/const PRODUCT_IMAGES = (\{[\s\S]*?\});\n/);
  if (!m) return {};
  try { return JSON.parse(m[1]); } catch (e) { return {}; }
}
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trim() + '…' : s; };

// Código de barras (GTIN) e código do fabricante (MPN) de cada produto, conferidos em lojas dos EUA/Canadá.
// Com o GTIN o Google liga o produto à pesquisa das pessoas e à comparação de preços.
const GTIN = {"3": ["035585111216", "T2"], "72": ["035585125008", "T4"], "73": ["035585111117", "T1"], "74": ["035585111148", "K2"], "75": ["035585111124", "K1"], "76": ["035585131214", "KP2"], "77": ["035585131115", "KP1"], "17": ["035585775203", "AST2"], "2": ["660048170303", "17030"], "4": ["660048170013", "17001"]};

// Fotos pequenas demais para o Google (menos de 500×500): o feed usa a versão 800×800 da pasta g800
const FEED_IMG = {"benebone_puppy.jpg": "g800/benebone_puppy.jpg", "chuckit_ultra_2pack.jpg": "g800/chuckit_ultra_2pack.jpg", "fam1.jpg": "g800/fam1.jpg", "fam11.jpg": "g800/fam11.jpg", "fam15.jpg": "g800/fam15.jpg", "fam151.jpg": "g800/fam151.jpg", "fam152.jpg": "g800/fam152.jpg", "fam153.jpg": "g800/fam153.jpg", "fam154.jpg": "g800/fam154.jpg", "fam155.jpg": "g800/fam155.jpg", "fam157.jpg": "g800/fam157.jpg", "fam17.jpg": "g800/fam17.jpg", "fam18.jpg": "g800/fam18.jpg", "fam22.jpg": "g800/fam22.jpg", "fam23.jpg": "g800/fam23.jpg", "fam31.jpg": "g800/fam31.jpg", "fam34new.jpg": "g800/fam34new.jpg", "fam42new.jpg": "g800/fam42new.jpg", "fam44new.jpg": "g800/fam44new.jpg", "fam50.jpg": "g800/fam50.jpg", "fam50new.jpg": "g800/fam50new.jpg", "fam78.jpg": "g800/fam78.jpg", "fam79.jpg": "g800/fam79.jpg", "fam9.jpg": "g800/fam9.jpg", "kong_classic_treats.jpg": "g800/kong_classic_treats.jpg", "kong_cozie_green.jpg": "g800/kong_cozie_green.jpg", "kong_highland_cow_v2.jpg": "g800/kong_highland_cow_v2.jpg", "kong_hippo.jpg": "g800/kong_hippo.jpg", "kong_squeakair_medium.jpg": "g800/kong_squeakair_medium.jpg", "kong_wildknots_brown.jpg": "g800/kong_wildknots_brown.jpg"};
function photoUrl(key, images) {
  if (!key) return null;
  if (/^p\d+_/.test(key)) return SITE + '/.netlify/functions/product-photo?k=' + encodeURIComponent(key);
  const f = images[key] ? String(images[key]).replace(/^\//, '') : null;
  return f ? SITE + '/' + (FEED_IMG[f] || f) : null;
}

// Categoria do Google (taxonomia oficial, em inglês)
function googleCategory(f) {
  const cat = String(f.category || '');
  const gato = /gato|cat\b/i.test(f.name + ' ' + cat);
  const base = 'Animals & Pet Supplies > Pet Supplies';
  if (gato) {
    if (/petisc|snack|cremos|lata/i.test(f.name + ' ' + cat)) return base + ' > Cat Supplies > Cat Treats';
    if (/brinquedo|lickimat|enriquec/i.test(f.name + ' ' + cat)) return base + ' > Cat Supplies > Cat Toys';
    return base + ' > Cat Supplies';
  }
  if (/brinquedo|mordedor|enriquec/i.test(cat)) return base + ' > Dog Supplies > Dog Toys';
  if (/petisc/i.test(cat)) return base + ' > Dog Supplies > Dog Treats';
  if (/aliment/i.test(cat)) return base + ' > Dog Supplies > Dog Food';
  if (/higiene|banho/i.test(cat)) return base + ' > Pet Grooming Supplies';
  if (/comedouro|lambedor/i.test(cat)) return base + ' > Pet Bowls, Feeders & Waterers';
  if (/transporte|passeio/i.test(cat)) return base + ' > Dog Supplies';
  return base;
}

// Peso de cada produto (kg) — o mesmo que o site usa para calcular o frete na SuperFrete
function weightKg(name) {
  const n = String(name || '');
  if (n === 'Kong Travel Bolsa para Trilhas') return 0.14;
  if (n === 'Kong Travel Cinto de Segurança Ultimate') return 0.35;
  if (n === 'Kong Travel Assento Elevado de Segurança') return 2.0;
  if (n === 'Kong Travel Capa e Rede para Banco Traseiro XL') return 1.0;
  if (n === 'Kong Travel Capa e Rede 2 em 1 para Banco Traseiro') return 1.8;
  if (n === 'Kong Travel Comedouro Dobrável') return 0.12;
  if (n === 'Kong Travel Kit Comedouros Dobráveis') return 0.15;
  if (n === 'Zee Dog Zee.Bed Naturals G') return 4.2;
  if (/Lata 400g/.test(n)) return 0.45;
  if (n === 'Carnilove Lata para Gatos 100g') return 0.12;
  if (/Cremi Petisco Cremoso/.test(n) || /Crunchy Snack/.test(n)) return 0.08;
  if (/Aditivo para a Água 473ml/.test(n)) return 0.55;
  return 0.4;
}

// Frete dos produtos pesados (a partir de 0,9 kg), por região. Os produtos leves usam a tabela
// de frete da conta no Merchant Center (Sudeste 25, Sul 32, Centro-Oeste 38, Norte/Nordeste 60).
// Valores com folga: o Google aceita frete informado acima do real, nunca abaixo.
const HEAVY_KG = 0.9;
const REGION_STATES = {
  sudeste: ['SP', 'RJ', 'MG', 'ES'],
  sul: ['PR', 'SC', 'RS'],
  centro: ['GO', 'MT', 'MS', 'DF'],
  nne: ['AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'MA', 'PA', 'PB', 'PE', 'PI', 'RN', 'RO', 'RR', 'SE', 'TO']
};
const HEAVY_PRICE = { sudeste: 65, sul: 80, centro: 90, nne: 150 };
function heavyShippingXml() {
  return Object.keys(REGION_STATES).map(r => REGION_STATES[r].map(uf => `      <g:shipping>
        <g:country>BR</g:country>
        <g:region>${uf}</g:region>
        <g:service>Correios e transportadora</g:service>
        <g:price>${HEAVY_PRICE[r].toFixed(2)} BRL</g:price>
        <g:min_handling_time>0</g:min_handling_time>
        <g:max_handling_time>1</g:max_handling_time>
        <g:min_transit_time>2</g:min_transit_time>
        <g:max_transit_time>10</g:max_transit_time>
      </g:shipping>
`).join('')).join('');
}

exports.handler = async function (event) {
  try {
    const base = process.env.URL || SITE;
    const res = await fetch(base + '/index.html', { headers: { 'Cache-Control': 'no-cache' } });
    const html = await res.text();
    const images = readImages(html);
    const products = readArray(html, 'PRODUCT_FAMILIES').filter(p => !p.kit);

    const doc = await getDoc(event);
    const P = doc.products || {}, A = doc.added || {};
    Object.keys(A).forEach(k => {
      const a = A[k]; const id = Number(a.id || k);
      if (!products.find(p => p.id === id)) products.push(Object.assign({ id, added: true }, a));
    });

    const items = [];
    const seen = new Set();
    products.forEach(p => {
      if (seen.has(p.id)) return; seen.add(p.id);
      const o = P[String(p.id)] || {};
      if (o.hidden) return;
      if (p.added && !A[String(p.id)]) return;
      const preorder = ('preorder' in o) ? !!o.preorder : !!p.preorder;
      if (preorder) return; // sob encomenda: fica fora dos anúncios
      const soldOut = ('soldOut' in o) ? !!o.soldOut : !!p.soon;
      if (!('soldOut' in o) && p.soon) return; // "aguardando chegada": ainda não está à venda
      const f = {
        id: p.id,
        name: o.name || p.name,
        desc: (o.desc != null && o.desc !== '') ? o.desc : (p.desc || ''),
        brand: o.brand || p.brand || 'Bielyy Store',
        category: o.category || p.category || '',
        photo: o.photo || p.photo,
        photos: (o.photos || p.photos || []).filter(Boolean)
      };
      if (!f.name) return;
      const img = photoUrl(f.photo, images);
      if (!img) return; // o Google não aceita produto sem foto
      const extra = f.photos.map(k => photoUrl(k, images)).filter(u => u && u !== img).slice(0, 5);
      const stock = Math.max(0, (Number(('stock' in o) ? o.stock : p.stock) || 0) - (Number(o.sold) || 0));
      const inStock = !soldOut && stock > 0;
      const variants = (o.variants || p.variants || []).filter(v => Number(v.cartao) > 0);
      if (!variants.length) return;
      const link = SITE + '/?produto=' + productSlug(f);
      const kg = weightKg(p.name || f.name);
      const many = variants.length > 1 && new Set(variants.map(v => v.label)).size > 1;
      variants.forEach((v, i) => {
        const label = v.label && v.label !== 'Único' ? v.label : '';
        items.push({
          id: many ? `${f.id}-${i + 1}` : String(f.id),
          group: many ? String(f.id) : '',
          title: clip(f.name + (many && label && !f.name.includes(label) ? ' - ' + label : ''), 150),
          description: clip(f.desc || f.name, 4900),
          link, img, extra,
          price: Number(v.cartao).toFixed(2) + ' BRL',
          availability: inStock && v.available !== false && !(v.vstock != null && Number(v.vstock) <= 0) ? 'in_stock' : 'out_of_stock',
          brand: f.brand,
          gtin: !many && GTIN[String(f.id)] ? GTIN[String(f.id)][0] : '',
          mpn: !many && GTIN[String(f.id)] ? GTIN[String(f.id)][1] : '',
          category: googleCategory(f),
          productType: f.category,
          variantLabel: many ? label : '',
          variantAttr: (p.colors && p.colors.length) || /cor/i.test(p.colorWord || '') ? 'color' : 'size',
          kg
        });
      });
    });

    const xmlItems = items.map(it => `    <item>
      <g:id>${esc(it.id)}</g:id>
      <title>${esc(it.title)}</title>
      <description>${esc(it.description)}</description>
      <link>${esc(it.link)}</link>
      <g:image_link>${esc(it.img)}</g:image_link>
${it.extra.map(u => `      <g:additional_image_link>${esc(u)}</g:additional_image_link>\n`).join('')}      <g:availability>${it.availability}</g:availability>
      <g:price>${it.price}</g:price>
      <g:brand>${esc(it.brand)}</g:brand>
      <g:condition>new</g:condition>
${it.gtin ? `      <g:gtin>${it.gtin}</g:gtin>\n      <g:mpn>${esc(it.mpn)}</g:mpn>\n` : '      <g:identifier_exists>no</g:identifier_exists>\n'}      <g:google_product_category>${esc(it.category)}</g:google_product_category>
${it.productType ? `      <g:product_type>${esc(it.productType)}</g:product_type>\n` : ''}${it.group ? `      <g:item_group_id>${esc(it.group)}</g:item_group_id>\n` : ''}${it.variantLabel ? `      <g:${it.variantAttr}>${esc(it.variantLabel)}</g:${it.variantAttr}>\n` : ''}      <g:shipping_weight>${it.kg} kg</g:shipping_weight>
${it.kg >= HEAVY_KG ? heavyShippingXml() : ''}    </item>`).join('\n');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Bielyy Store</title>
    <link>${SITE}/</link>
    <description>Pet boutique com marcas premium para cães e gatos</description>
${xmlItems}
  </channel>
</rss>
`;
    return { statusCode: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }, body: xml };
  } catch (err) {
    console.error('Erro ao montar o feed do Google:', err);
    return { statusCode: 500, headers: { 'Cache-Control': 'no-store' }, body: 'Erro ao montar a lista de produtos' };
  }
};
