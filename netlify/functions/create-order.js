// Netlify Function: registra um pedido feito pelo WhatsApp (público)
// Rota automática: /.netlify/functions/create-order
// O pedido fica no painel admin com status "aguardando_pagamento".

const { blobStore } = require('../lib/blobs');
const { cleanStockItems, getDoc } = require('../lib/catalog');
const { readToken } = require('../lib/session');
const { notifyOrder } = require('../lib/mailer');
const { syncOrderStock } = require('../lib/catalog');
const { checkOrder } = require('../lib/ambassadors');
const { saveAddress } = require('../lib/accounts');
const { checkPrices } = require('../lib/price-guard');

const clean = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const cpfOk = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return '';
  for (let t = 9; t < 11; t++) {
    let s = 0; for (let i = 0; i < t; i++) s += Number(d[i]) * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== Number(d[t])) return '';
  }
  return d;
};
// Ficha da Bielyy BOX (assinatura): respostas do questionário do pet, para a curadoria
const cleanBox = (x) => {
  if (!x || typeof x !== 'object') return undefined;
  const linhas = (Array.isArray(x.linhas) ? x.linhas : []).slice(0, 40)
    .filter(p => Array.isArray(p) && p.length >= 2)
    .map(p => [clean(p[0], 60), clean(p[1], 600)])
    .filter(p => p[0] && p[1]);
  if (!linhas.length) return undefined;
  return {
    pet: clean(x.pet, 40),
    especie: x.especie === 'gato' ? 'gato' : 'cao',
    plano: clean(x.plano, 80),
    envios: Math.max(1, Math.min(12, parseInt(x.envios, 10) || 1)),
    linhas
  };
};
// foto do item (caminho do próprio site, ex.: fam25.jpg) para os e-mails de pedido
const imgPath = (v) => { const t = String(v || '').trim().slice(0, 200); return /^\/?[A-Za-z0-9_\-.]+(\/[A-Za-z0-9_\-.]+)*(\?[A-Za-z0-9_\-.=&%]*)?$/.test(t) && !t.includes('..') ? t : ''; };
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Método não permitido' }) };
  }
  if ((event.body || '').length > 20000) {
    return { statusCode: 413, body: JSON.stringify({ error: 'Pedido grande demais' }) };
  }

  let b;
  try { b = JSON.parse(event.body); } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'JSON inválido' }) };
  }

  // Modo inauguração: com a loja fechada no painel, nenhum pedido é aceito
  try {
    const cat = await getDoc(event);
    if (cat.settings && cat.settings.closed) {
      return { statusCode: 409, body: JSON.stringify({ error: 'A Bielyy Store abre em breve! Ainda não estamos aceitando pedidos.', closed: true }) };
    }
  } catch (e) { /* sem catálogo: segue */ }

  // Comprar exige conta: o pedido fica ligado ao e-mail de quem está logada
  const accountEmail = await readToken(b.token, event).catch(() => null);
  if (!accountEmail) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Entre na sua conta para finalizar o pedido', needLogin: true }) };
  }

  const items = (Array.isArray(b.itemsDetailed) ? b.itemsDetailed : []).slice(0, 60).map(it => ({
    name: clean(it.name, 320),
    variant: clean(it.variant, 60),
    qty: Math.max(1, Math.min(99, parseInt(it.qty, 10) || 1)),
    unitPrice: num(it.unitPrice),
    preorder: !!it.preorder,
    productId: clean(it.productId, 20),
    img: imgPath(it.img)
  })).filter(it => it.name);

  const customer = b.customer || {};
  const address = b.address || {};
  if (!items.length || !clean(customer.name) || !clean(customer.phone) || !clean(address.street)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Pedido incompleto' }) };
  }
  const cpf = cpfOk(customer.cpf);
  if (!cpf) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Informe um CPF válido', needCpf: true }) };
  }

  let orderNsu = /^W\d{12,16}$/.test(String(b.order_nsu || '')) ? String(b.order_nsu) : 'W' + Date.now() + Math.floor(Math.random() * 90 + 10);
  const coupon = b.coupon && b.coupon.code ? {
    code: clean(b.coupon.code, 40).toUpperCase(),
    label: clean(b.coupon.label, 120),
    discount: num(b.coupon.discount),
    percent: b.coupon.percent != null ? num(b.coupon.percent) : null,
    commissionPct: b.coupon.commissionPct != null ? Math.max(0, Math.min(50, num(b.coupon.commissionPct))) : null,
    first: b.coupon.first === true ? true : (b.coupon.first === false ? false : undefined)
  } : null;

  // cupom e crédito de embaixador (o crédito é conferido com o saldo de verdade)
  const amb = await checkOrder(event, accountEmail, coupon, b.credit).catch(e => { console.error('Erro ao conferir embaixador:', e); return { error: 'Não conseguimos conferir seu crédito agora. Tente de novo.', statusCode: 503 }; });
  if (amb.error) return { statusCode: amb.statusCode || 409, body: JSON.stringify({ error: amb.error, available: amb.available }) };
  // conferência de preço: o valor dos produtos não pode ficar abaixo do preço de verdade do catálogo
  const pc = await checkPrices(event, { items, stockItems: b.stockItems, subtotal: b.subtotal, total: b.total,
    couponCode: coupon && coupon.code, credit: amb.credit ? amb.credit.amount : 0, shipping: b.shipping && b.shipping.price, accountEmail });
  if (!pc.ok) {
    console.warn('Pedido recusado na conferência de preço:', JSON.stringify(Object.assign({ email: accountEmail }, pc)));
    return { statusCode: 409, body: JSON.stringify({ error: pc.message, priceCheck: true }) };
  }
  const payCredit = b.paymentMethod === 'credito';
  if (payCredit && (!amb.credit || num(b.total) > 0.01)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'O crédito não cobre o pedido inteiro. Escolha Pix, cartão ou WhatsApp para pagar o restante.' }) };
  }
  const now = new Date().toISOString();

  const order = {
    order_nsu: orderNsu,
    status: payCredit ? 'pago' : 'aguardando_pagamento',
    createdAt: now,
    paidAt: payCredit ? now : undefined,
    paymentMethod: payCredit ? 'credito' : b.paymentMethod === 'pix' ? 'pix' : 'whatsapp',
    paymentDetail: payCredit ? 'credito' : b.paymentMethod === 'pix' ? 'pix' : undefined,
    accountEmail: clean(accountEmail, 120).toLowerCase(),
    customer: { name: clean(customer.name, 120), phone: clean(customer.phone, 30), email: clean(customer.email, 120), cpf },
    address: {
      cep: clean(address.cep, 12), street: clean(address.street, 160), number: clean(address.number, 20),
      complement: clean(address.complement, 80), neighborhood: clean(address.neighborhood, 80), city: clean(address.city, 80)
    },
    items: items.map(it => ({ description: it.name + (it.variant ? ` (${it.variant})` : ''), quantity: it.qty, price: Math.round(it.unitPrice * 100) })),
    itemsDetailed: items,
    subtotal: num(b.subtotal),
    coupon: amb.coupon,
    credit: amb.credit || undefined,
    shipping: b.shipping ? { label: clean(b.shipping.label, 60), price: num(b.shipping.price), free: !!b.shipping.free, local: !!b.shipping.local } : null,
    total: num(b.total),
    stockItems: cleanStockItems(b.stockItems),
    trackStock: true,
    box: cleanBox(b.box),
    priceCheck: pc.checked ? { list: pc.list, min: pc.minSubtotal } : { skipped: pc.reason || true }
  };

  try {
    const store = blobStore('orders', event);
    // nunca sobrescreve um pedido que já existe
    if (await store.get(orderNsu, { type: 'json' })) {
      orderNsu = 'W' + Date.now() + Math.floor(Math.random() * 90 + 10);
      order.order_nsu = orderNsu;
    }
    if (payCredit) {
      await syncOrderStock(order, event); // pago com crédito: já sai do estoque
      await notifyOrder(order, 'pago');
    } else {
      await notifyOrder(order, 'recebido'); // e-mail "recebemos seu pedido" para a cliente
    }
    await store.setJSON(orderNsu, order);
    await saveAddress(event, order.accountEmail, order.address); // endereço salvo para a próxima compra
    return { statusCode: 200, body: JSON.stringify({ success: true, order_nsu: orderNsu }) };
  } catch (err) {
    console.error('Erro ao salvar pedido:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Erro ao salvar pedido' }) };
  }
};
