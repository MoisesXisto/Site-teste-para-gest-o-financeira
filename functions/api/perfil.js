// Perfil de cada pessoa no site publicado (Cloudflare Pages Functions): apelido e foto, no banco D1.
//
// - Mesma conferência do portfólio: quem chega já passou pelo Cloudflare Access, e o token dele é conferido
//   (quemEsta, em portfolio.js). O e-mail do token é a pessoa: cada um lê e grava só o próprio perfil.
// - O conteúdo chega cifrado pelo navegador com a chave da senha do painel (estatico/estatico.js), como o
//   portfólio: o Cloudflare guarda só o texto embaralhado.
// - O tema (claro ou escuro) não vem para cá: fica em cada aparelho.
//
// Configuração: usa as mesmas DB, ACCESS_EQUIPE, ACCESS_AUD e EDITORES do portfólio. Opcional:
//   NOMES   nome de cada pessoa, "email=Nome" separados por ponto e vírgula. É o apelido inicial, enquanto a
//           pessoa não escolhe outro. Sem a variável, o painel mostra a parte do e-mail antes do @.
import { quemEsta, resposta, erro, editores } from './portfolio.js';

const LIMITE = 400_000; // o navegador reduz a foto (fica perto de 30 KB); sobra folga para a cifra e o base64

let tabelaPronta = false;

async function prepararTabela(db) {
  if (tabelaPronta) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS perfis (
    usuario TEXT PRIMARY KEY,
    dados TEXT NOT NULL,
    salvo_em TEXT NOT NULL
  )`).run();
  tabelaPronta = true;
}

export function nomeConfigurado(env, usuario) {
  for (const par of String(env.NOMES || '').split(/[;\n]+/)) {
    const [email, ...resto] = par.split('=');
    const nome = resto.join('=').trim();
    if (nome && email.trim().toLowerCase() === usuario) return nome.slice(0, 60);
  }
  return '';
}

async function ler(env, usuario) {
  const atual = await env.DB.prepare('SELECT dados, salvo_em FROM perfis WHERE usuario = ?1').bind(usuario).first();
  return resposta({
    usuario,
    editor: editores(env).has(usuario),
    nome: nomeConfigurado(env, usuario),
    cifrado: atual?.dados || null,
    salvo_em: atual?.salvo_em || null,
  });
}

async function gravar(request, env, usuario) {
  // Cabeçalho próprio: um formulário de outro site não consegue enviá-lo (proteção contra CSRF).
  if (request.headers.get('X-Painel') !== '1') return erro(403, 'origem', 'Pedido recusado.');
  const texto = await request.text();
  if (texto.length > LIMITE + 1000) return erro(413, 'grande', 'A foto ficou grande demais para salvar.');
  let corpo;
  try {
    corpo = JSON.parse(texto);
  } catch {
    return erro(400, 'formato', 'Pedido em formato inválido.');
  }
  const cifrado = corpo?.cifrado;
  if (typeof cifrado !== 'string' || !cifrado || cifrado.length > LIMITE || !/^[A-Za-z0-9+/]+={0,2}$/.test(cifrado)) {
    return erro(400, 'formato', 'Pedido em formato inválido.');
  }
  const salvoEm = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO perfis (usuario, dados, salvo_em) VALUES (?1, ?2, ?3)
    ON CONFLICT(usuario) DO UPDATE SET dados = excluded.dados, salvo_em = excluded.salvo_em`)
    .bind(usuario, cifrado, salvoEm).run();
  return resposta({ salvo_em: salvoEm });
}

export async function onRequest({ request, env }) {
  if (!['GET', 'PUT'].includes(request.method)) return erro(405, 'metodo', 'Método não permitido.');
  if (!env.DB || !env.ACCESS_EQUIPE || !env.ACCESS_AUD) {
    return erro(503, 'nao_configurado', 'O perfil ainda não foi ativado no site (falta configurar o banco de dados no Cloudflare).');
  }
  try {
    const usuario = await quemEsta(request, env);
    if (!usuario) return erro(401, 'login', 'Sessão do Cloudflare Access inválida ou vencida. Recarregue a página para entrar de novo.');
    await prepararTabela(env.DB);
    return request.method === 'GET' ? await ler(env, usuario) : await gravar(request, env, usuario);
  } catch (falha) {
    console.error('perfil:', falha);
    return erro(500, 'falha', 'Falha ao acessar o perfil. Tente de novo em instantes.');
  }
}
