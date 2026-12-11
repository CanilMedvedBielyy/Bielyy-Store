// Função: registra pelo painel uma venda feita fora do site (WhatsApp, presencial, Instagram...).
// Rota: /.netlify/functions/admin-create-order  (protegida pela senha do painel)
//
// - O pedido fica junto com os outros no painel e conta no faturamento.
// - Aparece em "Meus pedidos" na conta da cliente (pelo e-mail ou pelo WhatsApp do cadastro).
// - Se a venda já está paga, os produtos saem do estoque do site na hora.
// - Se tiver cupom de embaixador, a comissão entra no relatório dele como nas vendas do site.

const crypto = require('crypto');
const { blobStore } = require('../lib/blobs');
const { cleanStockItems, syncOrderStock } = require('../lib/catalog');
const { notifyOrder } = require('../lib/mailer');
const { ensureStoreAccount, saveAddress } = require('../lib/accounts');

const clean = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };
const lower = (v) => String(v || '').trim().toLowerCase();
const phoneKey = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || ''));
const imgPath = (v) => { const t = String(v || '').trim().slice(0, 200); return /^\/?[A-Za-z0-9_\-.]+(\/[A-Za-z0-9_\-.]+)*(\?[A-Za-z0-9_\-.=&%]*)?$/.test(t) && !t.includes('..') ? t : ''; };
const cpfOk = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return '';
  for (let t = 9; t < 11; t++) {
    let s = 0; for (let i = 0; i < t; i++) s += Number(d[i]) * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== Number(d[t])) return '';
  }
  return d;
};

const STATUSES = ['aguardando_pagamento', 'pago', 'em_preparacao', 'enviado', 'entregue'];
const PAYS = { pix: 'Pix', cartao: 'Cartão', dinheiro: 'Dinheiro', link: 'Link de pagamento', outro: 'Outro' };
const CHANNELS = { whatsapp: 'WhatsApp', instagram: 'Instagram', presencial: 'Presencial', outro: 'Outro' };
const CARRIERS = ['correios', 'loggi', 'jadlog', 'motoboy', 'outra'];

function isAdmin(event, bodyPassword) {
  const given = (event.headers && (event.headers['x-admin-password'] || event.headers['X-Admin-Password'])) || bodyPassword || '';
  const real = process.env.ADMIN_PASSWORD || '';
  if (!given || !real) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

// Procura a conta da cliente no site (pelo e-mail ou pelo WhatsApp) para ligar o pedido a ela
async function findAccount(event, email, phone) {
  try {
    const us = blobStore('users', event);
    if (validEmail(email)) {
      const u = await us.get(lower(email), { type: 'json' }).catch(() => null);
      if (u && u.email) return lower(u.email);
    }
    const ph = phoneKey(phone);
    const { blobs } = await us.list();
    const all = await Promise.all(blobs.map(b => us.get(b.key, { type: 'json' }).catch(() => null)));
    const byMail = validEmail(email) && all.find(u => u && lower(u.email) === lower(email));
    if (byMail) return lower(byMail.email);
    const byPhone = ph && all.filter(u => u && phoneKey(u.phone) === ph);
    if (byPhone && byPhone.length === 1) return lower(byPhone[0].email);
  } catch (e) { console.error('Não consegui procurar a conta da cliente:', e && e.message); }
  return '';
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Método não permitido' }) };
  }
  if ((event.body || '').length > 40000) {
    return { statusCode: 413, body: JSON.stringify({ error: 'Pedido grande demais' }) };
  }
  let b;
  try { b = JSON.parse(event.body || '{}'); } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'JSON inválido' }) };
  }
  if (!isAdmin(event, b.password)) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Senha incorreta' }) };
  }

  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map(it => ({
    name: clean(it.name, 320),
    variant: clean(it.variant, 60),
    qty: Math.max(1, Math.min(99, parseInt(it.qty, 10) || 1)),
    unitPrice: Math.max(0, num(it.unitPrice)),
    preorder: !!it.preorder,
    productId: clean(it.productId, 20),
    img: imgPath(it.img)
  })).filter(it => it.name);

  const c = b.customer || {};
  const name = clean(c.name, 120), phone = clean(c.phone, 30), email = lower(clean(c.email, 120));
  if (!items.length) return { statusCode: 400, body: JSON.stringify({ error: 'Coloque pelo menos um produto' }) };
  if (!name) return { statusCode: 400, body: JSON.stringify({ error: 'Coloque o nome da cliente' }) };
  if (!phone && !email) return { statusCode: 400, body: JSON.stringify({ error: 'Coloque o WhatsApp ou o e-mail da cliente (é assim que o pedido aparece na conta dela)' }) };
  if (email && !validEmail(email)) return { statusCode: 400, body: JSON.stringify({ error: 'O e-mail da cliente parece errado' }) };

  const status = STATUSES.includes(b.status) ? b.status : 'pago';
  const pay = PAYS[b.payment] ? b.payment : 'pix';
  const channel = CHANNELS[b.channel] ? b.channel : 'whatsapp';

  // data da venda (pode registrar uma venda de dias atrás)
  let created = new Date();
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ''))) {
    // mesma hora de agora (horário de São Paulo), no dia escolhido
    const spTime = new Date(Date.now() - 3 * 3600e3).toISOString().slice(11, 19);
    const d = new Date(b.date + 'T' + spTime + '-03:00');
    if (!isNaN(d) && d <= new Date(Date.now() + 864e5) && d > new Date('2025-01-01')) created = d;
  }
  const createdAt = created.toISOString();

  const subtotal = num(items.reduce((s, i) => s + i.unitPrice * i.qty, 0));
  const discount = Math.min(subtotal, Math.max(0, num(b.discount)));
  const code = clean(b.couponCode, 40).toUpperCase().replace(/\s+/g, '');
  const coupon = (code || discount > 0) ? {
    code: code || 'DESCONTO',
    label: code ? 'Venda pelo ' + CHANNELS[channel] : 'Desconto dado na venda',
    discount,
    percent: null
  } : null;
  const s = b.shipping || {};
  const shipPrice = Math.max(0, num(s.price));
  const shipping = s.label ? { label: clean(s.label, 60), price: shipPrice, free: shipPrice === 0, local: !!s.local } : null;
  const total = num(Math.max(0, subtotal - discount) + shipPrice);

  const a = b.address || {};
  const address = {
    cep: clean(a.cep, 12), street: clean(a.street, 160), number: clean(a.number, 20),
    complement: clean(a.complement, 80), neighborhood: clean(a.neighborhood, 80), city: clean(a.city, 80)
  };

  let accountEmail = clean(b.accountEmail, 120) && validEmail(b.accountEmail)
    ? lower(b.accountEmail)
    : await findAccount(event, email, phone);
  // a cliente ainda não tem conta: a loja cria (sem senha) com o e-mail dela
  let accountCreated = false;
  if (!accountEmail && b.createAccount === true && validEmail(email)) {
    try { const r = await ensureStoreAccount(event, { name, email, phone, address }); accountEmail = r.email; accountCreated = r.created; }
    catch (e) { console.error('Não consegui criar a conta da cliente:', e && e.message); }
  }

  const now = new Date().toISOString();
  const isSale = status !== 'aguardando_pagamento';
  const order = {
    order_nsu: 'W' + created.getTime() + Math.floor(Math.random() * 90 + 10),
    status,
    createdAt,
    statusUpdatedAt: now,
    paidAt: isSale ? createdAt : undefined,
    paidManually: isSale || undefined,
    deliveredAt: status === 'entregue' ? createdAt : undefined,
    paymentMethod: 'whatsapp',
    paymentDetail: pay,
    source: 'painel',
    channel,
    accountEmail: accountEmail || undefined,
    customer: { name, phone, email: email || accountEmail || '', cpf: cpfOk(c.cpf) || undefined },
    address,
    items: items.map(it => ({ description: it.name + (it.variant ? ` (${it.variant})` : ''), quantity: it.qty, price: Math.round(it.unitPrice * 100) })),
    itemsDetailed: items,
    subtotal,
    coupon,
    shipping,
    total,
    stockItems: cleanStockItems(b.stockItems), // também serve para o financeiro calcular o custo
    trackStock: b.updateStock !== false,
    carrier: CARRIERS.includes(s.carrier) ? s.carrier : undefined,
    trackingCode: clean(b.trackingCode, 60) || undefined,
    note: clean(b.note, 1000) || undefined
  };
  if (!order.address.street && !order.address.cep) order.address = {};

  try {
    const store = blobStore('orders', event);
    while (await store.get(order.order_nsu, { type: 'json' })) {
      order.order_nsu = 'W' + created.getTime() + Math.floor(Math.random() * 900 + 100);
    }
    await syncOrderStock(order, event); // venda paga: já tira do estoque do site
    let emailSent = false;
    if (b.notify === true) emailSent = await notifyOrder(order, isSale ? (status === 'entregue' ? 'entregue' : 'pago') : 'recebido');
    await store.setJSON(order.order_nsu, order);
    if (accountEmail && b.saveAddress !== false) await saveAddress(event, accountEmail, address); // endereço salvo para as próximas compras
    return { statusCode: 200, body: JSON.stringify({ success: true, order, linked: !!accountEmail, accountCreated, emailSent }) };
  } catch (err) {
    console.error('Erro ao registrar venda do painel:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Erro ao salvar a venda. Tente de novo.' }) };
  }
};
