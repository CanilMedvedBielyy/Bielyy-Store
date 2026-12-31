// Netlify Function: recebe a confirmação de pagamento da InfinitePay
// Rota automática: /.netlify/functions/infinitepay-webhook
// Configure essa URL como webhook_url no Checkout Integrado da InfinitePay.

const { blobStore } = require('../lib/blobs');
const { syncOrderStock } = require('../lib/catalog');
const { notifyOrder } = require('../lib/mailer');
const { confirmPayment, safeReceiptUrl } = require('../lib/infinitepay');

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ success: false, message: 'Método não permitido' }) };
  }

  let body;
  try {
    body = JSON.parse(event.body);
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ success: false, message: 'JSON inválido' }) };
  }

  const orderNsu = body && body.order_nsu ? String(body.order_nsu).slice(0, 60) : '';
  if (!orderNsu) {
    return { statusCode: 400, body: JSON.stringify({ success: false, message: 'order_nsu ausente' }) };
  }

  try {
    const store = blobStore('orders', event);
    const existing = await store.get(orderNsu, { type: 'json' });

    if (!existing) {
      // Pedido não encontrado no nosso registro, mas confirmamos recebimento mesmo assim
      return { statusCode: 200, body: JSON.stringify({ success: true, message: null }) };
    }

    const transactionNsu = String(body.transaction_nsu || '').slice(0, 120);
    // Aviso repetido de um pagamento que já foi confirmado: nada a fazer
    if (existing.paymentVerifiedAt && existing.transaction_nsu === transactionNsu) {
      return { statusCode: 200, body: JSON.stringify({ success: true, message: null }) };
    }

    // O pedido só muda depois que a própria InfinitePay confirma o pagamento e o valor.
    // Sem confirmação respondemos 400, e a InfinitePay manda o aviso de novo mais tarde.
    const payment = await confirmPayment(existing, { orderNsu, transactionNsu, slug: body.invoice_slug || body.slug });
    if (!payment.ok) {
      console.warn('Pagamento não confirmado pela InfinitePay:', orderNsu, payment.reason);
      return { statusCode: 400, body: JSON.stringify({ success: false, message: 'Pagamento não confirmado' }) };
    }

    // Só avança para "pago" se ainda estava aguardando (a InfinitePay pode reenviar o aviso
    // e não queremos voltar um pedido "enviado" para "pago")
    let virouPago = false;
    if (!existing.status || existing.status === 'aguardando_pagamento') {
      existing.status = 'pago';
      existing.statusUpdatedAt = new Date().toISOString();
      virouPago = true;
    }
    if (!existing.paidAt) existing.paidAt = new Date().toISOString();
    existing.paymentVerifiedAt = new Date().toISOString();
    existing.paid_amount = payment.paidAmount;
    existing.capture_method = payment.captureMethod;
    existing.transaction_nsu = transactionNsu;
    existing.receipt_url = safeReceiptUrl(body.receipt_url);

    await syncOrderStock(existing, event); // baixa o estoque dos produtos vendidos
    if (virouPago) await notifyOrder(existing, 'pago'); // e-mail "pagamento confirmado" para a cliente
    await store.setJSON(orderNsu, existing);

    return { statusCode: 200, body: JSON.stringify({ success: true, message: null }) };
  } catch (err) {
    console.error('Erro no webhook:', err);
    return { statusCode: 400, body: JSON.stringify({ success: false, message: 'Erro ao processar' }) };
  }
};
