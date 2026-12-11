// Função: a loja cria a conta de uma cliente pelo painel (ou atualiza o endereço salvo dela).
// Rota: /.netlify/functions/admin-account  (protegida pela senha do painel)
// POST { op: 'create', name, email, phone, address }
//
// A conta fica sem senha. A cliente entra em "Criar conta" no site com o mesmo e-mail
// (e o mesmo WhatsApp) e cria a senha dela; os pedidos e o endereço já estarão lá.

const crypto = require('crypto');
const { ensureStoreAccount, validEmail } = require('../lib/accounts');

function isAdmin(event, bodyPassword) {
  const given = (event.headers && (event.headers['x-admin-password'] || event.headers['X-Admin-Password'])) || bodyPassword || '';
  const real = process.env.ADMIN_PASSWORD || '';
  if (!given || !real) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Método não permitido' }) };
  let b; try { b = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'JSON inválido' }) }; }
  if (!isAdmin(event, b.password)) return { statusCode: 401, body: JSON.stringify({ error: 'Senha incorreta' }) };

  if (!validEmail(String(b.email || '').trim())) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Para criar a conta, coloque o e-mail da cliente (é o login dela no site).' }) };
  }
  if (!String(b.name || '').trim()) return { statusCode: 400, body: JSON.stringify({ error: 'Coloque o nome da cliente' }) };
  try {
    const r = await ensureStoreAccount(event, { name: b.name, email: b.email, phone: b.phone, address: b.address });
    const u = r.user;
    return { statusCode: 200, body: JSON.stringify({ success: true, created: r.created,
      user: { name: u.name || '', email: u.email, phone: u.phone || '', address: u.address || null, createdByStore: !!u.createdByStore, hasPassword: !!u.passwordHash } }) };
  } catch (err) {
    console.error('Erro ao criar conta pelo painel:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Não consegui criar a conta. Tente de novo.' }) };
  }
};
