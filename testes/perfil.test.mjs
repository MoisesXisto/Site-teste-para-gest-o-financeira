// Testes da função do perfil no Cloudflare (functions/api/perfil.js) fora do Cloudflare: banco D1 de mentira
// (SQLite em memória) e tokens do Access assinados com uma chave gerada aqui. Mesmo formato do funcao.test.mjs.
// Rode pelo rodar.py. Sozinho (pelo PowerShell, que enxerga o Node): node perfil.test.mjs <caminho do perfil.js>
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const { onRequest, nomeConfigurado } = await import(pathToFileURL(process.argv[2]).href);
const EQUIPE = 'equipe-teste.cloudflareaccess.com', AUD = 'aud-de-teste';
const resultados = [];
const teste = (nome, ok, detalhe = '') => {
  resultados.push([nome, !!ok, detalhe]);
  console.log(`  ${ok ? 'ok   ' : 'FALHA'} ${nome}${!ok && detalhe ? `  -> ${JSON.stringify(detalhe).slice(0, 300)}` : ''}`);
};

class BancoFalso {
  constructor() { this.db = new DatabaseSync(':memory:'); }
  prepare(sql) {
    const banco = this; let args = [];
    const st = {
      bind(...a) { args = a; return st; },
      async first() { return banco.db.prepare(sql).get(...args) ?? null; },
      async run() { const r = banco.db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    };
    return st;
  }
}

const b64url = bytes => Buffer.from(bytes).toString('base64url');
const par = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', par.publicKey)), kid: 'chave-1' };
const agora = () => Math.floor(Date.now() / 1000);
async function token(email, mudancas = {}) {
  const dados = { aud: [AUD], iss: `https://${EQUIPE}`, exp: agora() + 600, nbf: agora() - 10, email, ...mudancas };
  const base = `${b64url(JSON.stringify({ alg: 'RS256', kid: 'chave-1' }))}.${b64url(JSON.stringify(dados))}`;
  const assinatura = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', par.privateKey, new TextEncoder().encode(base));
  return `${base}.${b64url(new Uint8Array(assinatura))}`;
}
globalThis.fetch = async url => {
  if (String(url) !== `https://${EQUIPE}/cdn-cgi/access/certs`) throw new Error(`pedido inesperado: ${url}`);
  return { ok: true, json: async () => ({ keys: [jwk] }) };
};

const env = {
  DB: new BancoFalso(), ACCESS_EQUIPE: EQUIPE, ACCESS_AUD: AUD, EDITORES: 'editor@example.test',
  NOMES: 'editor@example.test=Editor da Silva; socio@example.test = Sócio Teste ;sem-nome@example.test=',
};
async function pedir(metodo, { jwt, corpo, cabecalhos = {}, ambiente = env } = {}) {
  const h = { ...cabecalhos };
  if (jwt) h['Cf-Access-Jwt-Assertion'] = jwt;
  const request = new Request('https://painel-exemplo.pages.dev/api/perfil', { method: metodo, headers: h, body: corpo });
  const r = await onRequest({ request, env: ambiente });
  return { status: r.status, corpo: await r.json(), cache: r.headers.get('Cache-Control') };
}
const cifrado = texto => Buffer.from(`perfil cifrado de teste: ${texto}`).toString('base64');
const gravar = (jwt, texto, extra = {}) => pedir('PUT', { jwt, corpo: JSON.stringify({ cifrado: cifrado(texto) }), cabecalhos: { 'Content-Type': 'application/json', 'X-Painel': '1', ...extra } });

console.log('FUNÇÃO DO CLOUDFLARE (/api/perfil)');
const editor = await token('Editor@example.test'), socio = await token('socio@example.test');

let r = await pedir('GET');
teste('sem token do Access: 401', r.status === 401, r);
r = await pedir('GET', { jwt: await token('socio@example.test', { exp: agora() - 5 }) });
teste('token vencido: 401', r.status === 401, r);
r = await pedir('GET', { jwt: socio, ambiente: { ...env, DB: undefined } });
teste('banco não configurado: 503', r.status === 503, r);
r = await pedir('DELETE', { jwt: socio });
teste('método não permitido: 405', r.status === 405, r);

r = await pedir('GET', { jwt: editor });
teste('perfil vazio: sem conteúdo, com o nome configurado e sem cache', r.status === 200 && r.corpo.cifrado === null && r.corpo.nome === 'Editor da Silva'
  && r.corpo.usuario === 'editor@example.test' && r.corpo.editor === true && r.cache === 'no-store', r);
r = await pedir('GET', { jwt: socio });
teste('sócio: nome com espaços em volta e editor = false', r.corpo.nome === 'Sócio Teste' && r.corpo.editor === false, r.corpo);
teste('NOMES sem nome ou sem a pessoa: nome vazio', nomeConfigurado(env, 'sem-nome@example.test') === '' && nomeConfigurado(env, 'outro@example.test') === '' && nomeConfigurado({}, 'editor@example.test') === '');

r = await gravar(socio, 'sem cabecalho', { 'X-Painel': '' });
teste('gravação sem o cabeçalho X-Painel: 403', r.status === 403, r);
r = await pedir('PUT', { jwt: socio, corpo: 'não é json', cabecalhos: { 'X-Painel': '1' } });
teste('pedido que não é JSON: 400', r.status === 400, r);
r = await pedir('PUT', { jwt: socio, corpo: JSON.stringify({ cifrado: 'tem espaço e <html>' }), cabecalhos: { 'X-Painel': '1' } });
teste('conteúdo fora do formato (não é base64): 400', r.status === 400, r);
r = await pedir('PUT', { jwt: socio, corpo: JSON.stringify({ cifrado: 'A'.repeat(400_001) }), cabecalhos: { 'X-Painel': '1' } });
teste('conteúdo grande demais: recusado', r.status === 413 || r.status === 400, r.status);

r = await gravar(socio, 'apelido do sócio');
teste('sócio (que não edita o portfólio) grava o próprio perfil', r.status === 200 && typeof r.corpo.salvo_em === 'string', r);
r = await pedir('GET', { jwt: socio });
teste('leitura devolve o perfil gravado, cifrado', r.corpo.cifrado === cifrado('apelido do sócio') && r.corpo.salvo_em, r.corpo);
r = await pedir('GET', { jwt: editor });
teste('cada um vê só o próprio perfil', r.corpo.cifrado === null, r.corpo);
await gravar(socio, 'segunda versão');
r = await pedir('GET', { jwt: socio });
const linhas = env.DB.db.prepare('SELECT COUNT(*) AS n FROM perfis').get().n;
teste('gravar de novo troca o perfil (uma linha por pessoa)', r.corpo.cifrado === cifrado('segunda versão') && linhas === 1, { linhas, corpo: r.corpo });
await gravar(editor, 'perfil do editor');
r = await pedir('GET', { jwt: editor });
teste('e-mail com maiúsculas no token é a mesma pessoa', r.corpo.cifrado === cifrado('perfil do editor') && env.DB.db.prepare("SELECT usuario FROM perfis WHERE usuario = 'editor@example.test'").get(), r.corpo);

const falhas = resultados.filter(([, ok]) => !ok);
console.log(`\n${resultados.length - falhas.length} de ${resultados.length} testes passaram`);
for (const [nome, , detalhe] of falhas) console.log(`FALHOU: ${nome}\n   ${JSON.stringify(detalhe).slice(0, 600)}`);
process.exit(falhas.length ? 1 : 0);
