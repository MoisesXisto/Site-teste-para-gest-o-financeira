// Testes da função do Cloudflare (functions/api/portfolio.js) fora do Cloudflare: banco D1 de mentira
// (SQLite em memória) e tokens do Access assinados com uma chave gerada aqui.
// Rode pelo rodar.py. Sozinho (pelo PowerShell, que enxerga o Node): node funcao.test.mjs <caminho do portfolio.js>
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const { onRequest } = await import(pathToFileURL(process.argv[2]).href);
const EQUIPE = 'equipe-teste.cloudflareaccess.com', AUD = 'aud-de-teste';
const resultados = [];
const teste = (nome, ok, detalhe = '') => {
  resultados.push([nome, !!ok, detalhe]);
  console.log(`  ${ok ? 'ok   ' : 'FALHA'} ${nome}${!ok && detalhe ? `  -> ${JSON.stringify(detalhe).slice(0, 300)}` : ''}`);
};

// ---- banco D1 de mentira
class BancoFalso {
  constructor() { this.db = new DatabaseSync(':memory:'); this.consultas = []; }
  prepare(sql) {
    const banco = this; let args = [];
    const st = {
      bind(...a) { args = a; return st; },
      async first() { banco.consultas.push(sql); return banco.db.prepare(sql).get(...args) ?? null; },
      async run() { banco.consultas.push(sql); const r = banco.db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    };
    return st;
  }
}

// ---- tokens do Access
const b64url = bytes => Buffer.from(bytes).toString('base64url');
const par = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const outroPar = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', par.publicKey)), kid: 'chave-1' };
const agora = () => Math.floor(Date.now() / 1000);
async function token(email, mudancas = {}, chave = par.privateKey, cabecalho = { alg: 'RS256', kid: 'chave-1' }) {
  const dados = { aud: [AUD], iss: `https://${EQUIPE}`, exp: agora() + 600, nbf: agora() - 10, email, ...mudancas };
  const base = `${b64url(JSON.stringify(cabecalho))}.${b64url(JSON.stringify(dados))}`;
  const assinatura = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', chave, new TextEncoder().encode(base));
  return `${base}.${b64url(new Uint8Array(assinatura))}`;
}
let pedidosDeCertificado = 0;
globalThis.fetch = async url => {
  pedidosDeCertificado++;
  if (String(url) !== `https://${EQUIPE}/cdn-cgi/access/certs`) throw new Error(`pedido inesperado: ${url}`);
  return { ok: true, json: async () => ({ keys: [jwk] }) };
};

const env = { DB: new BancoFalso(), ACCESS_EQUIPE: EQUIPE, ACCESS_AUD: AUD, EDITORES: 'editor@example.test, Outro.Editor@example.test' };
async function pedir(metodo, { jwt, corpo, cabecalhos = {}, consulta = '', ambiente = env } = {}) {
  const h = { ...cabecalhos };
  if (jwt) h['Cf-Access-Jwt-Assertion'] = jwt;
  const request = new Request(`https://painel-exemplo.pages.dev/api/portfolio${consulta}`, { method: metodo, headers: h, body: corpo });
  const r = await onRequest({ request, env: ambiente });
  return { status: r.status, corpo: await r.json(), cache: r.headers.get('Cache-Control') };
}
const cifrado = n => Buffer.from(`conteudo cifrado de teste ${n} `.repeat(40)).toString('base64');
const gravar = (jwt, base, n, extra = {}) => pedir('PUT', { jwt, corpo: JSON.stringify({ revisao_base: base, cifrado: cifrado(n) }), cabecalhos: { 'Content-Type': 'application/json', 'X-Painel': '1', ...extra } });

console.log('FUNÇÃO DO CLOUDFLARE (/api/portfolio)');
const editor = await token('Editor@example.test'), leitor = await token('socio@example.test');

let r = await pedir('GET');
teste('sem token do Access: 401', r.status === 401, r);
r = await pedir('GET', { jwt: await token('editor@example.test', {}, outroPar.privateKey) });
teste('token assinado com outra chave: 401', r.status === 401, r);
r = await pedir('GET', { jwt: await token('editor@example.test', { aud: ['outra-aplicacao'] }) });
teste('token de outra aplicação (AUD): 401', r.status === 401, r);
r = await pedir('GET', { jwt: await token('editor@example.test', { exp: agora() - 5 }) });
teste('token vencido: 401', r.status === 401, r);
r = await pedir('GET', { jwt: await token('editor@example.test', { iss: 'https://outra-equipe.cloudflareaccess.com' }) });
teste('token de outra equipe (emissor): 401', r.status === 401, r);
r = await pedir('GET', { jwt: await token('editor@example.test', {}, par.privateKey, { alg: 'none', kid: 'chave-1' }) });
teste('token com algoritmo "none": 401', r.status === 401, r);
r = await pedir('GET', { jwt: editor, ambiente: { ...env, DB: undefined } });
teste('banco não configurado: 503', r.status === 503 && r.corpo.erro === 'nao_configurado', r);
r = await pedir('POST', { jwt: editor, corpo: '{}' });
teste('método não permitido: 405', r.status === 405, r);

r = await pedir('GET', { jwt: editor });
teste('portfólio vazio: revisão 0, editor reconhecido (sem diferenciar maiúsculas)', r.status === 200 && r.corpo.revisao === 0 && r.corpo.cifrado === null && r.corpo.editor === true && r.corpo.usuario === 'editor@example.test' && r.cache === 'no-store', r);
r = await pedir('GET', { jwt: leitor });
teste('sócio que não é editor: vê, com editor = false', r.status === 200 && r.corpo.editor === false, r);
r = await pedir('GET', { jwt: leitor, consulta: '?desde=0' });
teste('?desde=0 com o banco vazio: inalterado', r.status === 200 && r.corpo.inalterado === true && !('cifrado' in r.corpo) && r.corpo.revisao === 0 && r.corpo.editor === false && r.corpo.usuario === 'socio@example.test', r);

r = await gravar(leitor, 0, 1);
teste('quem não é editor não grava: 403', r.status === 403 && r.corpo.erro === 'somente_leitura', r);
r = await pedir('PUT', { jwt: editor, corpo: JSON.stringify({ revisao_base: 0, cifrado: cifrado(1) }), cabecalhos: { 'Content-Type': 'application/json' } });
teste('gravação sem o cabeçalho X-Painel: 403', r.status === 403 && r.corpo.erro === 'origem', r);
r = await pedir('PUT', { jwt: editor, corpo: JSON.stringify({ revisao_base: 0, cifrado: 'não é base64!' }), cabecalhos: { 'X-Painel': '1' } });
teste('conteúdo fora do formato: 400', r.status === 400, r);
r = await pedir('PUT', { jwt: editor, corpo: '{nao e json', cabecalhos: { 'X-Painel': '1' } });
teste('pedido que não é JSON: 400', r.status === 400, r);
r = await gravar(editor, 0, 1);
teste('editor grava a revisão 1', r.status === 200 && r.corpo.revisao === 1 && r.corpo.salvo_por === 'editor@example.test', r);
r = await gravar(editor, 0, 2);
teste('gravação sobre a revisão antiga: 409, com a revisão atual', r.status === 409 && r.corpo.revisao === 1, r);
const [a, b] = await Promise.all([gravar(editor, 1, 'a'), gravar(await token('outro.editor@example.test'), 1, 'b')]);
teste('duas gravações ao mesmo tempo: uma passa e a outra recebe 409', [a.status, b.status].sort().join() === '200,409', [a, b]);

r = await pedir('GET', { jwt: leitor });
teste('leitura devolve a última revisão, cifrada', r.status === 200 && r.corpo.revisao === 2 && typeof r.corpo.cifrado === 'string' && r.corpo.cifrado.length > 500, r.corpo.revisao);
const inteiro = JSON.stringify(r.corpo).length;
env.DB.consultas.length = 0;
r = await pedir('GET', { jwt: leitor, consulta: '?desde=2' });
teste('?desde=2 (revisão atual): só "inalterado", sem o conteúdo', r.status === 200 && r.corpo.inalterado === true && r.corpo.revisao === 2 && !('cifrado' in r.corpo) && JSON.stringify(r.corpo).length < 120, r);
teste('?desde= com nada novo não lê a coluna do conteúdo no banco', env.DB.consultas.length === 1 && !/dados/.test(env.DB.consultas[0]), env.DB.consultas);
console.log(`        (resposta inteira: ${inteiro} bytes; resposta "inalterado": ${JSON.stringify(r.corpo).length} bytes)`);
r = await pedir('GET', { jwt: leitor, consulta: '?desde=1' });
teste('?desde=1 (revisão antiga): portfólio inteiro', r.status === 200 && r.corpo.revisao === 2 && typeof r.corpo.cifrado === 'string' && !r.corpo.inalterado, r.corpo.revisao);
for (const ruim of ['abc', '-1', '2.0', '', '9999999999999', '2;DROP TABLE portfolio_versoes']) {
  r = await pedir('GET', { jwt: leitor, consulta: `?desde=${encodeURIComponent(ruim)}` });
  teste(`?desde=${JSON.stringify(ruim)}: tratado como pedido comum`, r.status === 200 && r.corpo.revisao === 2 && typeof r.corpo.cifrado === 'string', r.corpo.revisao);
}
teste('certificados do Access buscados uma vez só (ficam guardados por 1 hora)', pedidosDeCertificado === 1, pedidosDeCertificado);

// limpeza das versões antigas: ficam as 200 últimas
for (let i = 2; i < 205; i++) await gravar(editor, i, i);
const linhas = env.DB.db.prepare('SELECT COUNT(*) AS n, MIN(revisao) AS menor, MAX(revisao) AS maior FROM portfolio_versoes').get();
teste('ficam guardadas as 200 últimas versões', Number(linhas.n) === 200 && Number(linhas.maior) === 205 && Number(linhas.menor) === 6, linhas);

const falhas = resultados.filter(x => !x[1]);
console.log(`\n${resultados.length - falhas.length} de ${resultados.length} testes passaram`);
for (const [nome, , detalhe] of falhas) console.log(`FALHOU: ${nome}\n   ${JSON.stringify(detalhe).slice(0, 600)}`);
process.exit(falhas.length ? 1 : 0);
