// Contas de clientes criadas pela loja (pelo painel) e endereço salvo para as próximas compras.
//
// A conta criada pela loja não tem senha: a cliente "ativa" clicando em "Criar conta" no site
// com o mesmo e-mail (e o mesmo WhatsApp, se a loja cadastrou um). Os pedidos e o endereço já
// ficam lá esperando por ela.
const { blobStore } = require('./blobs');

const clean = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const lower = (v) => String(v || '').trim().toLowerCase();
const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || ''));

function cleanAddress(a) {
  a = a || {};
  const out = {
    cep: clean(a.cep, 12), street: clean(a.street, 160), number: clean(a.number, 20),
    complement: clean(a.complement, 80), neighborhood: clean(a.neighborhood, 80), city: clean(a.city, 80)
  };
  return (out.street && (out.cep || out.city)) ? out : null;
}

// Cria a conta (sem senha) ou completa a que já existe. Devolve { email, created, user }.
async function ensureStoreAccount(event, { name, email, phone, address }) {
  email = lower(email);
  if (!validEmail(email)) throw new Error('E-mail inválido');
  const store = blobStore('users', event);
  const existing = await store.get(email, { type: 'json' }).catch(() => null);
  const addr = cleanAddress(address);
  if (existing) {
    const up = Object.assign({}, existing);
    if (!up.name && name) up.name = clean(name, 120);
    if (!up.phone && phone) up.phone = clean(phone, 30);
    if (addr) { up.address = addr; up.addressUpdatedAt = new Date().toISOString(); }
    await store.setJSON(email, up);
    return { email, created: false, user: up };
  }
  const user = {
    name: clean(name, 120), email, phone: clean(phone, 30),
    address: addr || undefined,
    createdAt: new Date().toISOString(),
    createdByStore: true,
    migrated: true // sem senha: a cliente cria a senha em "Criar conta"
  };
  await store.setJSON(email, user);
  return { email, created: true, user };
}

// Guarda o endereço do último pedido na conta da cliente
async function saveAddress(event, email, address) {
  email = lower(email);
  const addr = cleanAddress(address);
  if (!validEmail(email) || !addr) return false;
  try {
    const store = blobStore('users', event);
    const u = await store.get(email, { type: 'json' });
    if (!u) return false;
    u.address = addr; u.addressUpdatedAt = new Date().toISOString();
    await store.setJSON(email, u);
    return true;
  } catch (e) { console.error('Não consegui salvar o endereço da conta:', e && e.message); return false; }
}

module.exports = { ensureStoreAccount, saveAddress, cleanAddress, validEmail };
