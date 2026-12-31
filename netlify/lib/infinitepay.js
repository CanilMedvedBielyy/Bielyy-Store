// Confirmação de pagamento com a própria InfinitePay (consulta /payment_check).
// Documentação: https://www.infinitepay.io/checkout-documentacao

const HANDLE = 'bielyystore'; // conta da loja na InfinitePay
const CHECK_URL = 'https://api.checkout.infinitepay.io/payment_check';

// Valor do pedido em centavos. No checkout da InfinitePay é a soma dos itens enviados
// (já com frete, cupom e crédito); nos outros pedidos vale o total.
function expectedCents(order) {
  if (order.paymentMethod === 'infinitepay' && Array.isArray(order.items) && order.items.length) {
    return order.items.reduce((t, it) => t + (Math.round(Number(it.price)) || 0) * Math.max(1, parseInt(it.quantity, 10) || 1), 0);
  }
  return Math.round((Number(order.total) || 0) * 100);
}

// Devolve { ok: true, paidAmount, captureMethod } só quando a InfinitePay confirma o pagamento
// deste pedido e o valor cobrado cobre o valor do pedido.
async function confirmPayment(order, { orderNsu, transactionNsu, slug }) {
  if (!transactionNsu || !slug) return { ok: false, reason: 'aviso incompleto' };
  const expected = expectedCents(order);
  if (!(expected > 0)) return { ok: false, reason: 'pedido sem valor' };

  let data;
  try {
    const res = await fetch(CHECK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: HANDLE, order_nsu: orderNsu, transaction_nsu: transactionNsu, slug: String(slug).slice(0, 120) }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return { ok: false, reason: 'consulta respondeu ' + res.status };
    data = await res.json();
  } catch (e) {
    return { ok: false, reason: 'consulta falhou: ' + (e && e.message) };
  }

  if (!data || data.success !== true || data.paid !== true) return { ok: false, reason: 'pagamento não encontrado' };
  // "amount" é o valor da cobrança; "paid_amount" pode ser maior (juros do parcelamento)
  const amount = Number(data.amount);
  if (!(amount >= expected)) return { ok: false, reason: `valor menor que o do pedido (${data.amount} de ${expected})` };
  return { ok: true, paidAmount: Number(data.paid_amount) || amount, captureMethod: data.capture_method || null };
}

// O link do recibo aparece no painel: só aceita endereço da InfinitePay
function safeReceiptUrl(v) {
  try {
    const u = new URL(String(v || ''));
    return u.protocol === 'https:' && /(^|\.)infinitepay\.io$/.test(u.hostname) ? u.toString() : null;
  } catch (e) { return null; }
}

module.exports = { HANDLE, confirmPayment, safeReceiptUrl };
