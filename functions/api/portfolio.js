// Portfólio de obras no site publicado (Cloudflare Pages Functions): guarda e entrega o portfólio no banco D1.
//
// - O conteúdo chega já cifrado pelo navegador com a senha do painel (estatico/estatico.js): o Cloudflare só
//   guarda o texto embaralhado.
// - Quem chega aqui já passou pelo Cloudflare Access. Mesmo assim o token do Access (Cf-Access-Jwt-Assertion)
//   é conferido: assinatura, aplicação (AUD), emissor e validade. O e-mail dele diz quem está salvando.
// - Todos os e-mails liberados no Access leem; só os de EDITORES salvam.
// - Cada gravação é uma versão nova (revisão). Quem salva informa a revisão em que se baseou: se outra pessoa
//   salvou depois, a gravação é recusada (409) em vez de apagar o trabalho do outro. As últimas 200 versões
//   ficam guardadas, além do Time Travel do próprio D1.
//
// Configuração no projeto do Cloudflare Pages (Settings → Bindings e Variables and Secrets, em Production):
//   DB             banco D1 (binding)
//   ACCESS_EQUIPE  domínio da equipe do Zero Trust, ex.: autumn-sunset-efbe.cloudflareaccess.com
//   ACCESS_AUD     "Application Audience (AUD) Tag" da aplicação do Access
//   EDITORES       e-mails que podem alterar, separados por vírgula

const LIMITE = 1_500_000; // tamanho máximo do conteúdo cifrado (o D1 aceita até 2 MB por linha)
const VERSOES = 200;
const UMA_HORA = 3600 * 1000;

let tabelaPronta = false;
let certificados = { chaves: [], ate: 0 };

export const resposta = (corpo, status = 200) => new Response(JSON.stringify(corpo), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
export const erro = (status, codigo, mensagem) => resposta({ erro: codigo, mensagem }, status);

const deBase64Url = texto => {
  const base = texto.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base + '='.repeat((4 - (base.length % 4)) % 4)), c => c.charCodeAt(0));
};
const jsonDe = parte => JSON.parse(new TextDecoder().decode(deBase64Url(parte)));

async function chavesDoAccess(equipe, renovar) {
  if (!renovar && certificados.ate > Date.now()) return certificados.chaves;
  const r = await fetch(`https://${equipe}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error(`certificados do Access: HTTP ${r.status}`);
  certificados = { chaves: (await r.json()).keys || [], ate: Date.now() + UMA_HORA };
  return certificados.chaves;
}

// E-mail de quem fez o pedido, se o token do Access for válido; senão, null. Usado também pelo perfil.js.
export async function quemEsta(request, env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || '';
  const partes = token.split('.');
  if (partes.length !== 3) return null;
  let cabecalho, dados, assinatura;
  try {
    cabecalho = jsonDe(partes[0]);
    dados = jsonDe(partes[1]);
    assinatura = deBase64Url(partes[2]);
  } catch {
    return null;
  }
  if (cabecalho.alg !== 'RS256') return null;
  let jwk = (await chavesDoAccess(env.ACCESS_EQUIPE, false)).find(k => k.kid === cabecalho.kid);
  if (!jwk) jwk = (await chavesDoAccess(env.ACCESS_EQUIPE, true)).find(k => k.kid === cabecalho.kid); // chave trocada
  if (!jwk) return null;
  const chave = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valido = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', chave, assinatura,
    new TextEncoder().encode(`${partes[0]}.${partes[1]}`));
  if (!valido) return null;
  const agora = Date.now() / 1000;
  const aud = Array.isArray(dados.aud) ? dados.aud : [dados.aud];
  if (!aud.includes(env.ACCESS_AUD) || dados.iss !== `https://${env.ACCESS_EQUIPE}`) return null;
  if (!(dados.exp > agora) || (dados.nbf && dados.nbf > agora + 60)) return null;
  return typeof dados.email === 'string' && dados.email ? dados.email.trim().toLowerCase() : null;
}

export const editores = env => new Set(String(env.EDITORES || '').split(/[\s,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean));

async function prepararTabela(db) {
  if (tabelaPronta) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS portfolio_versoes (
    revisao INTEGER PRIMARY KEY,
    dados TEXT NOT NULL,
    salvo_em TEXT NOT NULL,
    salvo_por TEXT NOT NULL
  )`).run();
  tabelaPronta = true;
}

async function ler(request, env, usuario) {
  const quem = { usuario, editor: editores(env).has(usuario) };
  // Conferência de novidades: o painel manda ?desde=N (a revisão que já tem) a cada 30 segundos. Se ninguém
  // salvou depois, a resposta vai sem o conteúdo, que pode ter centenas de KB.
  const desde = new URL(request.url).searchParams.get('desde');
  if (desde !== null && /^\d{1,12}$/.test(desde)) {
    const topo = await env.DB.prepare('SELECT COALESCE(MAX(revisao), 0) AS revisao FROM portfolio_versoes').first();
    if ((topo?.revisao || 0) === Number(desde)) return resposta({ revisao: Number(desde), inalterado: true, ...quem });
  }
  const atual = await env.DB.prepare(
    'SELECT revisao, dados, salvo_em, salvo_por FROM portfolio_versoes ORDER BY revisao DESC LIMIT 1').first();
  return resposta({
    revisao: atual?.revisao || 0,
    cifrado: atual?.dados || null,
    salvo_em: atual?.salvo_em || null,
    salvo_por: atual?.salvo_por || '',
    ...quem,
  });
}

async function gravar(request, env, usuario) {
  if (!editores(env).has(usuario)) return erro(403, 'somente_leitura', 'Só os editores do portfólio podem alterar.');
  // Cabeçalho próprio: um formulário de outro site não consegue enviá-lo (proteção contra CSRF).
  if (request.headers.get('X-Painel') !== '1') return erro(403, 'origem', 'Pedido recusado.');
  const texto = await request.text();
  if (texto.length > LIMITE + 1000) return erro(413, 'grande', 'O portfólio ficou grande demais para salvar.');
  let corpo;
  try {
    corpo = JSON.parse(texto);
  } catch {
    return erro(400, 'formato', 'Pedido em formato inválido.');
  }
  const { revisao_base: base, cifrado } = corpo || {};
  if (!Number.isInteger(base) || base < 0 || typeof cifrado !== 'string' || !cifrado
    || cifrado.length > LIMITE || !/^[A-Za-z0-9+/]+={0,2}$/.test(cifrado)) {
    return erro(400, 'formato', 'Pedido em formato inválido.');
  }
  const revisao = base + 1;
  const salvoEm = new Date().toISOString();
  let gravou = 0;
  try {
    // Só grava se a versão mais nova ainda for a "base" de quem salva (tudo num comando só, sem corrida).
    const r = await env.DB.prepare(`INSERT INTO portfolio_versoes (revisao, dados, salvo_em, salvo_por)
      SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COALESCE(MAX(revisao), 0) FROM portfolio_versoes) = ?5`)
      .bind(revisao, cifrado, salvoEm, usuario, base).run();
    gravou = r.meta?.changes || 0;
  } catch (falha) {
    if (!/UNIQUE|constraint/i.test(String(falha?.message))) throw falha; // outro pedido gravou essa revisão antes
  }
  if (!gravou) {
    const atual = await env.DB.prepare('SELECT COALESCE(MAX(revisao), 0) AS revisao FROM portfolio_versoes').first();
    return resposta({ erro: 'conflito', mensagem: 'Outra pessoa salvou antes.', revisao: atual?.revisao || 0 }, 409);
  }
  await env.DB.prepare('DELETE FROM portfolio_versoes WHERE revisao <= ?1').bind(revisao - VERSOES).run();
  return resposta({ revisao, salvo_em: salvoEm, salvo_por: usuario });
}

export async function onRequest({ request, env }) {
  if (!['GET', 'PUT'].includes(request.method)) return erro(405, 'metodo', 'Método não permitido.');
  if (!env.DB || !env.ACCESS_EQUIPE || !env.ACCESS_AUD) {
    return erro(503, 'nao_configurado', 'O portfólio ainda não foi ativado no site (falta configurar o banco de dados no Cloudflare).');
  }
  try {
    const usuario = await quemEsta(request, env);
    if (!usuario) return erro(401, 'login', 'Sessão do Cloudflare Access inválida ou vencida. Recarregue a página para entrar de novo.');
    await prepararTabela(env.DB);
    return request.method === 'GET' ? await ler(request, env, usuario) : await gravar(request, env, usuario);
  } catch (falha) {
    console.error('portfolio:', falha);
    return erro(500, 'falha', 'Falha ao acessar o portfólio. Tente de novo em instantes.');
  }
}
