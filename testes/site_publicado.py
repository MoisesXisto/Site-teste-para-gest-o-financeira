"""Testes do site publicado (gerar_site.py): senha, criptografia, cabeçalhos do _headers (inclusive a
Content-Security-Policy), portfólio e perfil cifrados, tema, senha trocada, site sem a função e cópia em arquivo único.

Rode pelo rodar.py, que monta a cópia temporária. Sozinho:
  python site_publicado.py <pasta da cópia do dashboard> <pasta com o pacote cryptography, ou "">
O servidor de teste aplica o _headers como o Cloudflare Pages e imita o /api/portfolio e o /api/perfil (banco D1) na memória.
"""
import base64
import json
import os
import subprocess
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright

copia, pacotes = Path(sys.argv[1]), sys.argv[2]
SITE = copia / "site"
PORTA = 8075
SENHA, SENHA_NOVA = "senha-de-teste-123", "outra-senha-456789"
resultados = []


def teste(nome, condicao, detalhe=""):
    resultados.append((nome, bool(condicao), detalhe))
    print(f"  {'ok   ' if condicao else 'FALHA'} {nome}{'  -> ' + str(detalhe)[:300] if detalhe and not condicao else ''}")


def gerar(senha, *args):
    base = {k: v for k, v in os.environ.items() if not k.startswith(("API_", "PORTFOLIO_", "PORTA"))}
    r = subprocess.run([sys.executable, "gerar_site.py", *args], cwd=copia, capture_output=True, text=True, encoding="utf-8",
                       env={**base, "PAINEL_SENHA": senha, **({"PYTHONPATH": pacotes} if pacotes else {}), "PYTHONIOENCODING": "utf-8"})
    if r.returncode:
        raise SystemExit(f"gerar_site.py falhou:\n{r.stdout}\n{r.stderr}")
    return r.stdout


def regras_de_cabecalho():
    """Lê o _headers do site como o Cloudflare Pages: blocos de caminho com os cabeçalhos recuados."""
    regras, atual = [], None
    for linha in (SITE / "_headers").read_text(encoding="utf-8").splitlines():
        if not linha.strip() or linha.strip().startswith("#"):
            continue
        if not linha[0].isspace():
            atual = (linha.strip(), [])
            regras.append(atual)
        elif atual:
            nome, _, valor = linha.strip().partition(":")
            atual[1].append((nome.strip(), valor.strip()))
    return regras


banco = {"versoes": [], "ativo": True, "perfil": None}  # o /api/portfolio e o /api/perfil de mentira guardam só o texto cifrado, como o D1


class Site(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(SITE), **k)

    def log_message(self, *a):
        pass

    def end_headers(self):
        caminho = urlsplit(self.path).path
        if not caminho.startswith("/api/"):  # no Cloudflare, o _headers não vale para as respostas das funções
            for padrao, cabecalhos in regras_de_cabecalho():
                if padrao == caminho or (padrao.endswith("*") and caminho.startswith(padrao[:-1])):
                    for nome, valor in cabecalhos:
                        self.send_header(nome, valor)
        super().end_headers()

    def json(self, status, objeto):
        corpo = json.dumps(objeto).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(corpo)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(corpo)

    def do_GET(self):
        partes = urlsplit(self.path)
        if partes.path not in ("/api/portfolio", "/api/perfil"):
            return super().do_GET()
        if not banco["ativo"]:
            return self.send_error(404)  # site sem a função: o Pages devolve uma página 404 em HTML
        if partes.path == "/api/perfil":
            return self.json(200, {"usuario": "teste@exemplo.com", "editor": True, "nome": "Pessoa de Teste", "cifrado": banco["perfil"], "salvo_em": None})
        quem = {"usuario": "teste@exemplo.com", "editor": True}
        atual = banco["versoes"][-1] if banco["versoes"] else None
        revisao = atual["revisao"] if atual else 0
        desde = parse_qs(partes.query).get("desde", [None])[0]
        banco.setdefault("pedidos", []).append(self.path)
        if desde is not None and desde.isdigit() and int(desde) == revisao:
            return self.json(200, {"revisao": revisao, "inalterado": True, **quem})
        self.json(200, {"revisao": revisao, "cifrado": atual["dados"] if atual else None, "salvo_em": atual["salvo_em"] if atual else None,
                        "salvo_por": atual["salvo_por"] if atual else "", **quem})

    def do_PUT(self):
        corpo = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
        if self.headers.get("X-Painel") != "1":
            return self.json(403, {"erro": "origem", "mensagem": "Pedido recusado."})
        if urlsplit(self.path).path == "/api/perfil":
            banco["perfil"] = corpo["cifrado"]
            banco.setdefault("perfis_gravados", []).append(sorted(corpo))
            return self.json(200, {"salvo_em": "2026-11-13T10:00:00Z"})
        revisao =banco["versoes"][-1]["revisao"] if banco["versoes"] else 0
        if corpo.get("revisao_base") != revisao:
            return self.json(409, {"erro": "conflito", "mensagem": "Outra pessoa salvou antes.", "revisao": revisao})
        banco.setdefault("gravados", []).append(sorted(corpo))
        banco["versoes"].append({"revisao": revisao + 1, "dados": corpo["cifrado"], "salvo_em": "2026-11-12T10:00:00Z", "salvo_por": "teste@exemplo.com"})
        self.json(200, {"revisao": revisao + 1, "salvo_em": "2026-11-12T10:00:00Z", "salvo_por": "teste@exemplo.com"})


VIGIA = """
  window.__csp = window.__csp || [];
  document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' | ' + e.blockedURI + ' | ' + e.sourceFile + ':' + e.lineNumber));
"""


def nova_pagina(navegador, erros, pedidos):
    contexto = navegador.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
    contexto.add_init_script(VIGIA)
    pagina = contexto.new_page()
    pagina.on("console", lambda m: erros.append(f"console: {m.text}") if m.type == "error" else None)
    pagina.on("pageerror", lambda e: erros.append(f"erro: {e}"))
    pagina.on("request", lambda r: pedidos.append(r.url))
    pagina.on("dialog", lambda d: d.accept())
    return contexto, pagina


def violacoes(pagina):
    achadas = []
    for quadro in pagina.frames:
        try:
            achadas += quadro.evaluate("() => window.__csp || []")
        except Exception:
            pass
    return achadas


def esperar(pagina, expressao, segundos=15):
    """True se a expressão (JavaScript) ficar verdadeira dentro do prazo; False em vez de derrubar o teste."""
    try:
        pagina.wait_for_function(expressao, timeout=segundos * 1000)
        return True
    except Exception:
        return False


def abrir_com_senha(pagina, senha):
    pagina.fill('.tela-senha input[name="senha"]', senha)
    pagina.click('.tela-senha button[type="submit"]')


print("SITE PUBLICADO (cópia, dados de demonstração)")
saida = gerar(SENHA)
teste("site gerado", (SITE / "dados.bin").exists() and (SITE / "index.html").exists(), saida)
teste("login.html e login.js ficam fora do site", not (SITE / "login.html").exists() and not (SITE / "login.js").exists())
teste("portfolio-original.js e o leitor de planilhas vão para o site", (SITE / "portfolio-original.js").exists() and (SITE / "vendor" / "xlsx.full.min.js").exists())
html = (SITE / "index.html").read_text(encoding="utf-8")
teste("index.html do site carrega estatico.js antes do app.js e sai pelo Cloudflare Access", html.index("estatico.js") < html.index('src="app.js"') and "/cdn-cgi/access/logout" in html)
teste("tema.js vai para o site e é o primeiro script da página", (SITE / "tema.js").exists() and html.index('src="tema.js"') < html.index("estilo.css") < html.index("estatico.js"))
teste("dados.bin começa com VDP1 e não tem texto legível", (SITE / "dados.bin").read_bytes()[:4] == b"VDP1" and b"tabelas" not in (SITE / "dados.bin").read_bytes())
regras = dict(regras_de_cabecalho())
teste("_headers lido: regra /* com a Content-Security-Policy e /dados.bin sem cache", "Content-Security-Policy" in dict(regras.get("/*", [])) and dict(regras.get("/dados.bin", [])).get("Cache-Control") == "no-store", regras)

class Servidor(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        # O navegador fecha conexões no meio ao trocar de página: não é erro do site.
        if not isinstance(sys.exc_info()[1], ConnectionError):
            super().handle_error(request, client_address)


servidor = Servidor(("127.0.0.1", PORTA), Site)
threading.Thread(target=servidor.serve_forever, daemon=True).start()
local = f"http://127.0.0.1:{PORTA}"
try:
    with sync_playwright() as p:
        navegador = p.chromium.launch(channel="msedge", headless=True)
        erros, pedidos = [], []
        contexto, pagina = nova_pagina(navegador, erros, pedidos)
        resposta = pagina.goto(f"{local}/")
        teste("página do site chega com a Content-Security-Policy", "script-src 'self'" in (resposta.headers.get("content-security-policy") or ""), resposta.headers)
        pagina.wait_for_selector(".tela-senha", timeout=30000)
        abrir_com_senha(pagina, "senha-errada-000")
        pagina.wait_for_selector(".tela-senha .login-erro:not([hidden])", timeout=30000)
        teste("senha errada: 'Senha incorreta.'", pagina.inner_text(".tela-senha .login-erro") == "Senha incorreta.")
        abrir_com_senha(pagina, SENHA)
        pagina.wait_for_selector(".modo-portfolio, .kpi", timeout=60000)
        teste("senha certa abre o painel", pagina.query_selector(".tela-senha") is None)
        pagina.wait_for_selector("iframe.quadro-original", timeout=30000)
        quadro = pagina.frame_locator("iframe.quadro-original")
        quadro.locator("#resumo").wait_for(timeout=20000)
        pagina.wait_for_timeout(1500)
        teste("site: portfólio (resumo personalizado) abre", len(quadro.locator("#resumo").inner_text()) > 20)
        botao = quadro.locator('[data-acao="apagar-exemplos"]')
        if botao.count():
            botao.first.click()
            pagina.wait_for_function("() => port.revisao >= 1", timeout=15000)
        teste("site: alteração no resumo personalizado vai cifrada para o banco", banco["versoes"] and banco["gravados"][-1] == ["cifrado", "revisao_base"]
              and "projetos" not in banco["versoes"][-1]["dados"], banco.get("gravados"))
        with pagina.expect_response(lambda r: "/api/portfolio?desde=" in r.url, timeout=15000) as resp:
            pagina.evaluate("() => buscarNovidadesPersonalizado()")
        teste("site: conferência de novidades recebe só 'inalterado'", resp.value.json().get("inalterado") is True and len(resp.value.body()) < 200, resp.value.text()[:200])
        with pagina.expect_download(timeout=30000) as d:
            quadro.locator('[data-acao="exportar"]').click()
        teste("site: Excel do resumo personalizado, com o leitor do próprio painel", d.value.suggested_filename.lower().endswith(".xlsx") and any(u.endswith("/vendor/xlsx.full.min.js") for u in pedidos))
        pagina.click('[data-modo="api"]')
        pagina.wait_for_selector("#pQuadro", timeout=20000)
        pagina.fill("#novaMeta", "Meta gravada no site")
        pagina.press("#novaMeta", "Enter")
        pagina.wait_for_selector(".metas li", timeout=15000)
        revisao = pagina.evaluate("() => port.revisao")
        teste("site: meta gravada", revisao == banco["versoes"][-1]["revisao"] and revisao >= 1, revisao)
        pagina.click("#btnPerfil")
        nome_ok = esperar(pagina, "() => document.getElementById('perfilNome').textContent === 'Pessoa de Teste'")
        teste("site: perfil com o nome configurado no Cloudflare (NOMES) e o e-mail do Access", nome_ok and pagina.inner_text("#perfilConta") == "teste@exemplo.com", pagina.inner_text("#perfilNome"))
        pagina.fill("#campoApelido", "Apelido no site")
        pagina.click('#formApelido button[type="submit"]')
        esperar(pagina, "() => document.getElementById('perfilNota').textContent === 'Apelido salvo.'")
        aberto = base64.b64decode(banco["perfil"] or "")
        teste("site: apelido vai cifrado para o banco (sem o texto legível)", banco.get("perfis_gravados") == [["cifrado"]] and len(aberto) > 20 and b"Apelido" not in aberto, banco.get("perfis_gravados"))
        pagina.click('#opcoesTema [data-tema="escuro"]')
        pagina.keyboard.press("Escape")
        for nome in ("geral", "movimento", "custos", "obras", "abertas"):
            pagina.click("#btnMenu")
            pagina.click(f'#menu button[data-pagina="{nome}"]')
            pagina.wait_for_timeout(500)
            teste(f"site: página {nome} sem erro", pagina.query_selector("#conteudo .erro") is None and len(pagina.query_selector_all(".kpi")) >= 3)
        teste("site: valores escondidos ao abrir", "••••" in pagina.inner_text(".kpi strong"))
        pagina.evaluate("() => history.back()"); pagina.wait_for_timeout(500)
        teste("site: botão Voltar leva à página anterior", pagina.inner_text("#titulo") == "Obras", pagina.inner_text("#titulo"))

        # recarregar: a chave lembrada abre sem senha, e o portfólio volta decifrado
        pagina.goto("about:blank")
        pagina.goto(f"{local}/#portfolio")
        pagina.wait_for_selector("iframe.quadro-original", timeout=60000)
        teste("site: 'Lembrar neste aparelho' abre sem pedir a senha de novo", pagina.query_selector(".tela-senha") is None)
        pagina.click('[data-modo="api"]')
        pagina.wait_for_selector(".metas li", timeout=20000)
        teste("site: o que foi gravado volta decifrado depois de recarregar", "Meta gravada no site" in pagina.input_value(".metas li .meta-texto"))
        teste("site: apelido volta decifrado e o tema escuro continua", esperar(pagina, "() => document.getElementById('perfilNome').textContent === 'Apelido no site'")
              and pagina.evaluate("() => document.documentElement.dataset.theme") == "dark", pagina.inner_text("#perfilNome"))
        teste("site: nenhum erro de JavaScript", not erros, erros[:5])
        teste("site: nenhum bloqueio pela Content-Security-Policy", not violacoes(pagina), violacoes(pagina)[:5])
        fora = sorted({u.split("/")[2] for u in pedidos if u.startswith("http") and not u.startswith(f"{local}/")})
        teste("site: nenhum pedido a outro site", not fora, fora)
        contexto.close()

        # senha do painel trocada: o portfólio guardado continua cifrado com a anterior
        gerar(SENHA_NOVA)
        erros, pedidos = [], []
        contexto, pagina = nova_pagina(navegador, erros, pedidos)
        pagina.goto(f"{local}/")
        pagina.wait_for_selector(".tela-senha", timeout=30000)
        abrir_com_senha(pagina, SENHA_NOVA)
        pagina.wait_for_selector(".senha-antiga", timeout=60000)
        teste("senha trocada: o painel pede a senha anterior para reabrir o portfólio", "senha anterior" in pagina.inner_text(".aviso-portfolio").lower())
        pagina.fill('.senha-antiga input[name="senha"]', "chute-errado-123")
        pagina.click(".senha-antiga button")
        pagina.wait_for_selector(".aviso-portfolio .erro-form:not([hidden])", timeout=30000)
        teste("senha anterior errada: 'Senha incorreta.'", pagina.inner_text(".aviso-portfolio .erro-form") == "Senha incorreta.")
        pagina.fill('.senha-antiga input[name="senha"]', SENHA)
        pagina.click(".senha-antiga button")
        pagina.wait_for_selector("iframe.quadro-original", timeout=60000)
        pagina.click('[data-modo="api"]')
        pagina.wait_for_selector(".metas li", timeout=20000)
        teste("senha anterior certa: portfólio reaberto e regravado com a senha nova", "Meta gravada no site" in pagina.input_value(".metas li .meta-texto"))
        teste("senha trocada: o perfil cifrado com a anterior volta ao nome inicial, sem erro", esperar(pagina, "() => document.getElementById('perfilNome').textContent === 'Pessoa de Teste'"),
              pagina.inner_text("#perfilNome"))
        teste("senha trocada: nenhum erro nem bloqueio", not erros and not violacoes(pagina), (erros[:3], violacoes(pagina)[:3]))
        contexto.close()

        # site sem a função do portfólio (banco ainda não configurado)
        banco["ativo"] = False
        erros, pedidos = [], []
        contexto, pagina = nova_pagina(navegador, erros, pedidos)
        pagina.goto(f"{local}/")
        pagina.wait_for_selector(".tela-senha", timeout=30000)
        abrir_com_senha(pagina, SENHA_NOVA)
        pagina.wait_for_selector(".kpi", timeout=60000)
        pagina.wait_for_timeout(1500)
        erros = [e for e in erros if "404" not in e]  # o próprio pedido do portfólio, que não existe neste caso
        teste("site sem a função: abre na Visão geral, sem o portfólio no menu", pagina.inner_text("#titulo") == "Visão geral"
              and pagina.query_selector('#menu [data-pagina="portfolio"]') is None and not erros, (pagina.inner_text("#titulo"), erros[:3]))
        pagina.click("#btnPerfil")
        teste("site sem a função: a caixa da pessoa mostra só o tema e o Sair, com um aviso", pagina.is_hidden("#perfilEdicao")
              and pagina.is_visible("#opcoesTema") and pagina.is_visible("#painelPerfil a.sair") and "não estão disponíveis" in pagina.inner_text("#perfilNota"))
        contexto.close()
        banco["ativo"] = True

        # cópia em arquivo único
        saida = gerar(SENHA, "--arquivo-unico")
        unico = sorted(copia.glob("Painel-Demo-*.html"))
        teste("arquivo único gerado", len(unico) == 1 and unico[0].stat().st_size > 1_000_000, saida)
        erros, pedidos = [], []
        contexto, pagina = nova_pagina(navegador, erros, pedidos)
        pagina.goto(unico[0].as_uri())
        pagina.wait_for_selector(".tela-senha", timeout=30000)
        abrir_com_senha(pagina, SENHA)
        pagina.wait_for_selector(".kpi", timeout=60000)
        pagina.click("#btnMenu")
        pagina.click('#menu button[data-pagina="obras"]')
        pagina.wait_for_timeout(500)
        pagina.evaluate("() => history.back()"); pagina.wait_for_timeout(500)
        fora = sorted({u for u in pedidos if u.startswith("http")})
        teste("arquivo único: abre na Visão geral, sem portfólio, sem internet e com o botão Voltar",
              pagina.inner_text("#titulo") == "Visão geral" and pagina.query_selector('#menu [data-pagina="portfolio"]') is None and not erros and not fora, (pagina.inner_text("#titulo"), erros[:3], fora[:3]))
        contexto.close()
        navegador.close()
finally:
    servidor.shutdown()

falhas = [r for r in resultados if not r[1]]
print(f"\n{len(resultados) - len(falhas)} de {len(resultados)} testes passaram")
for nome, _, detalhe in falhas:
    print(f"FALHOU: {nome}\n   {str(detalhe)[:600]}")
sys.exit(1 if falhas else 0)
