// Netlify Function: gera um link de pagamento InfinitePay
// Rota automática: /.netlify/functions/create-payment-link

const { blobStore } = require('../lib/blobs');
const { cleanStockItems, getDoc } = require('../lib/catalog');
const { readToken } = require('../lib/session');
const { notifyOrder } = require('../lib/mailer');
const { checkOrder } = require('../lib/ambassadors');
const { checkPrices } = require('../lib/price-guard');
const { HANDLE } = require('../lib/infinitepay');

const cpfOk = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return '';
  for (let t = 9; t < 11; t++) {
    let s = 0; for (let i = 0; i < t; i++) s += Number(d[i]) * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== Number(d[t])) return '';
  }
  return d;
};

const clean = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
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

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Método não permitido' }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body);
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'JSON inválido' }) };
  }

  if (!payload.handle || !Array.isArray(payload.items) || payload.items.length === 0) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Payload incompleto: precisa de handle e items' }) };
  }

  payload.handle = HANDLE; // o pagamento é sempre para a conta da loja
  payload.order_nsu = String(payload.order_nsu || '');
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(payload.order_nsu)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Número do pedido inválido. Atualize a página e tente de novo.' }) };
  }

  // orderDetails vem do front-end só pra guardarmos (não é enviado pra InfinitePay)
  const orderDetails = payload.orderDetails || {};
  delete payload.orderDetails;

  // Modo inauguração: com a loja fechada no painel, nenhum pedido é aceito
  try {
    const cat = await getDoc(event);
    if (cat.settings && cat.settings.closed) {
      return { statusCode: 409, body: JSON.stringify({ error: 'A Bielyy Store abre em breve! Ainda não estamos aceitando pedidos.', closed: true }) };
    }
  } catch (e) { /* sem catálogo: segue */ }

  const cpf = cpfOk(orderDetails.cpf);
  if (!cpf) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Informe um CPF válido', needCpf: true }) };
  }

  // Comprar exige conta: o pedido fica ligado ao e-mail de quem está logada
  const accountEmail = await readToken(orderDetails.token, event).catch(() => null);
  if (!accountEmail) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Entre na sua conta para finalizar o pedido', needLogin: true }) };
  }

  // cupom e crédito de embaixador (o crédito é conferido com o saldo de verdade)
  const amb = await checkOrder(event, accountEmail, orderDetails.coupon || null, orderDetails.credit).catch(e => { console.error('Erro ao conferir embaixador:', e); return { error: 'Não conseguimos conferir seu crédito agora. Tente de novo.', statusCode: 503 }; });
  if (amb.error) return { statusCode: amb.statusCode || 409, body: JSON.stringify({ error: amb.error, available: amb.available }) };

  // conferência de preço: o valor cobrado no cartão não pode ficar abaixo do preço de verdade do catálogo
  const charged = payload.items.reduce((t, it) => t + (Math.round(Number(it.price)) || 0) * (Math.max(1, parseInt(it.quantity, 10) || 1)), 0) / 100;
  const pc = await checkPrices(event, {
    items: (Array.isArray(orderDetails.itemsDetailed) ? orderDetails.itemsDetailed : []).map(it => ({ productId: it && it.productId, qty: it && it.qty, preorder: !!(it && it.preorder) })),
    stockItems: orderDetails.stockItems, subtotal: orderDetails.subtotal, total: charged,
    couponCode: orderDetails.coupon && orderDetails.coupon.code, credit: amb.credit ? amb.credit.amount : 0,
    shipping: orderDetails.shipping && orderDetails.shipping.price, accountEmail
  });
  if (!pc.ok) {
    console.warn('Link recusado na conferência de preço:', JSON.stringify(Object.assign({ email: accountEmail, charged }, pc)));
    return { statusCode: 409, body: JSON.stringify({ error: pc.message, priceCheck: true }) };
  }

  // nunca sobrescreve um pedido que já existe
  try {
    if (await blobStore('orders', event).get(payload.order_nsu, { type: 'json' })) {
      return { statusCode: 409, body: JSON.stringify({ error: 'Não deu para gerar o link agora. Tente de novo, por favor.' }) };
    }
  } catch (e) {
    console.error('Erro ao conferir o número do pedido:', e);
    return { statusCode: 503, body: JSON.stringify({ error: 'Não deu para gerar o link agora. Tente de novo em instantes.' }) };
  }

  try {
    const response = await fetch('https://api.checkout.infinitepay.io/links', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await response.json();

    if (!response.ok) {
      return { statusCode: response.status, body: JSON.stringify(data) };
    }

    // Salva o pedido completo (itens, endereço, cliente) com status "aguardando pagamento"
    try {
      const store = blobStore('orders', event);
      const order = {
        order_nsu: payload.order_nsu,
        status: 'aguardando_pagamento',
        createdAt: new Date().toISOString(),
        customer: Object.assign({}, payload.customer || {}, { cpf }),
        address: orderDetails.address || null,
        items: payload.items,
        total: orderDetails.total || null,
        shipping: orderDetails.shipping || null,
        paymentMethod: 'infinitepay',
        accountEmail: String(accountEmail).trim().toLowerCase().slice(0, 120),
        paymentDetail: orderDetails.paymentDetail || null,
        itemsDetailed: Array.isArray(orderDetails.itemsDetailed) ? orderDetails.itemsDetailed.slice(0, 60) : null,
        subtotal: orderDetails.subtotal != null ? orderDetails.subtotal : null,
        coupon: amb.coupon || null,
        credit: amb.credit || undefined,
        paymentUrl: data.url || null,
        stockItems: cleanStockItems(orderDetails.stockItems),
        trackStock: true,
        box: cleanBox(orderDetails.box),
        priceCheck: pc.checked ? { list: pc.list, min: pc.minSubtotal, charged } : { skipped: pc.reason || true }
      };
      await notifyOrder(order, 'recebido'); // e-mail "recebemos seu pedido" (com o link para pagar)
      await store.setJSON(payload.order_nsu, order);
    } catch (blobErr) {
      // Não deixa o pedido falhar por causa disso, só loga
      console.error('Erro ao salvar pedido:', blobErr);
    }

    return { statusCode: 200, body: JSON.stringify(data) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Falha ao falar com a InfinitePay', details: err.message }) };
  }
};
