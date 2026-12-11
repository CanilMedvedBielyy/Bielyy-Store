// Netlify Function: lista os clientes (contas cadastradas + quem já comprou) — protegida por senha
// Rota automática: /.netlify/functions/get-customers
// Nunca devolve senha nem hash de senha.

const { blobStore } = require('../lib/blobs');
const crypto = require('crypto');

function isAdmin(event) {
  const given = (event.headers && (event.headers['x-admin-password'] || event.headers['X-Admin-Password']))
    || (event.queryStringParameters && event.queryStringParameters.password) || '';
  const real = process.env.ADMIN_PASSWORD || '';
  if (!given || !real) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

exports.handler = async function (event) {
  if (!isAdmin(event)) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Senha incorreta' }) };
  }
  try {
    let users = [];
    try {
      const us = blobStore('users', event);
      const { blobs } = await us.list();
      users = (await Promise.all(blobs.map(b => us.get(b.key, { type: 'json' }))))
        .filter(Boolean)
        .map(u => ({ name: u.name || '', email: u.email || '', phone: u.phone || '', createdAt: u.createdAt || null, address: u.address || null, createdByStore: !!u.createdByStore, hasPassword: !!u.passwordHash }));
    } catch (e) { console.error('users:', e); }
    users.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: JSON.stringify({ users })
    };
  } catch (err) {
    console.error('Erro ao listar clientes:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Erro ao buscar clientes' }) };
  }
};
