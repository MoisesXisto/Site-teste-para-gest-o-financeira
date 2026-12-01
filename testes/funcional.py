"""Testes de funcionamento do painel: prévia (sem login) e modo normal (com login), com dados de demonstração.

Rode pelo rodar.py, que monta a cópia temporária. Sozinho: python funcional.py <pasta da cópia do dashboard>
(a cópia não pode ter .env nem cache/, para o servidor usar os dados de demonstração e não tocar na API).
"""
import http.client
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

copia = Path(sys.argv[1])
PREVIA, LOGIN = 8073, 8074
resultados = []


def teste(nome, condicao, detalhe=""):
    resultados.append((nome, bool(condicao), detalhe))
    print(f"  {'ok   ' if condicao else 'FALHA'} {nome}{'  -> ' + str(detalhe)[:300] if detalhe and not condicao else ''}")


def esperar_porta(porta, segundos=30):
    fim = time.time() + segundos
    while time.time() < fim:
        with socket.socket() as s:
            s.settimeout(0.5)
            if s.connect_ex(("127.0.0.1", porta)) == 0:
                return
        time.sleep(0.2)
    raise SystemExit(f"o servidor não abriu a porta {porta}")


def pedir(porta, caminho, metodo="GET", host=None, cabecalhos=None, corpo=None):
    c = http.client.HTTPConnection("127.0.0.1", porta, timeout=30)
    h = dict(cabecalhos or {})
    if host:
        h["Host"] = host
    c.request(metodo, caminho, body=corpo, headers=h)
    r = c.getresponse()
    dados = r.read()
    c.close()
    return r.status, {k.lower(): v for k, v in r.getheaders()}, dados


def iniciar(args, ambiente):
    base = {k: v for k, v in os.environ.items() if not k.startswith(("API_", "PORTFOLIO_", "PORTA"))}
    return subprocess.Popen([sys.executable, "servidor.py", *args], cwd=copia, env={**base, "PYTHONIOENCODING": "utf-8", **ambiente},
                            stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)


VIGIA = """
  window.__csp = window.__csp || [];
  document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' | ' + e.blockedURI + ' | ' + e.sourceFile + ':' + e.lineNumber));
"""


def nova_pagina(navegador, erros, pedidos, largura=1440):
    contexto = navegador.new_context(viewport={"width": largura, "height": 900}, accept_downloads=True)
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


def ir_pelo_menu(pagina, nome):
    pagina.click("#btnMenu")
    pagina.click(f'#menu button[data-pagina="{nome}"]')
    pagina.wait_for_timeout(500)


def reais(texto):
    """'-R$ 1.234,56' -> -1234.56"""
    return float(texto.replace("R$", "").replace("\xa0", "").replace(" ", "").replace(".", "").replace(",", "."))


def imagem_png(largura=300, altura=200):
    """Uma foto de mentira (PNG retangular), para testar a troca de foto do perfil."""
    import struct
    import zlib
    bloco = lambda tipo, dados: struct.pack(">I", len(dados)) + tipo + dados + struct.pack(">I", zlib.crc32(tipo + dados) & 0xFFFFFFFF)
    linhas = (b"\x00" + bytes([200, 60, 40]) * largura) * altura
    return (b"\x89PNG\r\n\x1a\n" + bloco(b"IHDR", struct.pack(">IIBBBBB", largura, altura, 8, 2, 0, 0, 0))
            + bloco(b"IDAT", zlib.compress(linhas)) + bloco(b"IEND", b""))


# ------------------------------------------------------------------ prévia (sem login)
print("PRÉVIA (sem login, dados de demonstração)")
(copia / "dados").mkdir(exist_ok=True)
for antigo in [*(copia / "dados").glob("portfolio*"), copia / "dados" / "perfis.json"]:
    if antigo.is_file():
        antigo.unlink()
srv = iniciar(["--previa"], {"PORTA_PREVIA": str(PREVIA)})
try:
    esperar_porta(PREVIA)
    local = f"127.0.0.1:{PREVIA}"
    s, h, _ = pedir(PREVIA, "/", host="painel.exemplo.com")
    teste("endereço de outro site é recusado na prévia (403)", s == 403, s)
    s, h, _ = pedir(PREVIA, "/api/dados", host=f"evil.test:{PREVIA}")
    teste("dados recusados para endereço de outro site (403)", s == 403, s)
    s, h, corpo = pedir(PREVIA, "/")
    teste("página abre pelo endereço local", s == 200 and b"app.js" in corpo, s)
    csp = h.get("content-security-policy", "")
    teste("cabeçalho Content-Security-Policy igual ao do site", "script-src 'self'" in csp and "default-src 'none'" in csp, csp)
    teste("cabeçalhos nosniff, SAMEORIGIN e no-referrer", h.get("x-content-type-options") == "nosniff" and h.get("x-frame-options") == "SAMEORIGIN" and h.get("referrer-policy") == "no-referrer", h)
    teste("arquivo com Cache-Control: no-cache", h.get("cache-control") == "no-cache", h.get("cache-control"))
    s2, h2, _ = pedir(PREVIA, "/app.js", cabecalhos={"If-Modified-Since": pedir(PREVIA, "/app.js")[1].get("last-modified", "")})
    teste("arquivo sem mudança responde 304", s2 == 304, s2)
    s, h, corpo = pedir(PREVIA, "/vendor/")
    teste("pasta não mostra a lista de arquivos (404)", s == 404, s)
    s, h, corpo = pedir(PREVIA, "/api/dados")
    teste("/api/dados responde com no-store", s == 200 and h.get("cache-control") == "no-store" and b'"tabelas"' in corpo[:200000], (s, h.get("cache-control")))
    s, h, corpo = pedir(PREVIA, "/api/portfolio")
    p0 = json.loads(corpo)
    teste("portfólio vazio começa na revisão 0", s == 200 and p0["revisao"] == 0 and "inalterado" not in p0, p0)
    s, h, corpo = pedir(PREVIA, "/api/portfolio?desde=0")
    teste("?desde= igual à revisão atual: só 'inalterado'", json.loads(corpo) == {"revisao": 0, "inalterado": True, "usuario": "previa", "editor": True}, corpo)
    for ruim in ("5", "abc", "-1", "1.5", ""):
        s, h, corpo = pedir(PREVIA, f"/api/portfolio?desde={ruim}")
        teste(f"?desde={ruim!r} (diferente ou inválido): portfólio inteiro", s == 200 and "inalterado" not in json.loads(corpo) and "conteudo" in json.loads(corpo), corpo)
    novo = json.dumps({"revisao_base": 0, "conteudo": {"projetos": []}})
    s, h, corpo = pedir(PREVIA, "/api/portfolio", "PUT", cabecalhos={"Content-Type": "application/json"}, corpo=novo)
    teste("gravação sem o cabeçalho X-Painel é recusada (403)", s == 403, s)
    s, h, corpo = pedir(PREVIA, "/api/portfolio", "PUT", host="evil.test", cabecalhos={"Content-Type": "application/json", "X-Painel": "1"}, corpo=novo)
    teste("gravação por endereço de outro site é recusada (403)", s == 403, s)
    s, h, corpo = pedir(PREVIA, "/api/portfolio", "PUT", cabecalhos={"Content-Type": "application/json", "X-Painel": "1"}, corpo=novo)
    teste("gravação normal passa (revisão 1)", s == 200 and json.loads(corpo)["revisao"] == 1, corpo)
    s, h, corpo = pedir(PREVIA, "/api/portfolio?desde=0")
    teste("?desde=0 depois de gravar: portfólio inteiro, revisão 1", json.loads(corpo).get("revisao") == 1 and "conteudo" in json.loads(corpo), corpo)
    s, h, corpo = pedir(PREVIA, "/api/portfolio?desde=1")
    teste("?desde=1: inalterado", json.loads(corpo).get("inalterado") is True, corpo)
    s, h, corpo = pedir(PREVIA, "/api/portfolio", "PUT", cabecalhos={"Content-Type": "application/json", "X-Painel": "1"}, corpo=novo)
    teste("gravação sobre revisão antiga dá conflito (409)", s == 409, s)

    # perfil (apelido e foto)
    s, h, corpo = pedir(PREVIA, "/api/perfil")
    pf = json.loads(corpo)
    teste("perfil da prévia começa vazio, com o nome 'Prévia'", s == 200 and pf["usuario"] == "previa" and pf["nome"] == "Prévia" and pf["conteudo"] is None and h.get("cache-control") == "no-store", pf)
    s, h, corpo = pedir(PREVIA, "/api/perfil", "PUT", cabecalhos={"Content-Type": "application/json"}, corpo=json.dumps({"conteudo": {"apelido": "x", "foto": ""}}))
    teste("perfil: gravação sem o cabeçalho X-Painel é recusada (403)", s == 403, s)
    for nome_ruim, ruim in (("foto que não é imagem", {"apelido": "x", "foto": "javascript:alert(1)"}),
                            ("foto em SVG", {"apelido": "x", "foto": "data:image/svg+xml;base64,PHN2Zz4="}),
                            ("campo a mais", {"apelido": "x", "foto": "", "editor": True}),
                            ("apelido longo demais", {"apelido": "x" * 41, "foto": ""}),
                            ("sem conteúdo", None)):
        s, h, corpo = pedir(PREVIA, "/api/perfil", "PUT", cabecalhos={"Content-Type": "application/json", "X-Painel": "1"}, corpo=json.dumps({"conteudo": ruim}))
        teste(f"perfil: {nome_ruim} é recusado (400)", s == 400, (s, corpo))

    with sync_playwright() as p:
        navegador = p.chromium.launch(channel="msedge", headless=True)
        erros, pedidos = [], []
        contexto, pagina = nova_pagina(navegador, erros, pedidos)
        pagina.goto(f"http://{local}/#geral")
        pagina.wait_for_selector(".kpi", timeout=60000)
        teste("valores abrem escondidos", "••••" in pagina.inner_text(".kpi strong"))
        pagina.click("#btnOlho")
        teste("o olho mostra os valores", "••••" not in pagina.inner_text(".kpi strong"), pagina.inner_text(".kpi strong"))
        teste("selo de demonstração no rodapé do menu", "demonstração" in pagina.text_content("#fonte").lower(), pagina.text_content("#fonte"))

        # resultado da empresa (Visão geral)
        partes = pagina.evaluate("() => [...document.querySelectorAll('.parte .total dd')].map(e => e.innerText)")
        resultado_kpi = pagina.evaluate("() => [...document.querySelectorAll('.kpi')].find(k => k.innerText.includes('Resultado do período')).querySelector('strong').innerText")
        teste("Resultado da empresa: quatro partes que somam o Resultado do período",
              len(partes) == 4 and abs(sum(map(reais, partes)) - reais(resultado_kpi)) < 0.02, (partes, resultado_kpi))
        teste("Visão geral: gráficos de entradas por natureza e de gastos da empresa",
              pagina.query_selector("#gNaturezas canvas") is not None and pagina.query_selector("#gGastosEmpresa canvas") is not None)
        classes = pagina.evaluate("""() => [
          ['Taxa de Administração', 'Reembolso', 'Empréstimo', 'Aporte de Capital', 'Estorno', '', 'Execução de Obras', 'Medição'].map(n => parteDaEntrada({ natureza: n })),
          [['Cliente c/ reembolso', 'Materiais'], ['Cliente', 'Materiais'], ['Empresa', 'Pagamento de Empréstimo (Somente Fluxo de Caixa)'],
           ['Empresa', 'Despesas Financeiras'], ['Empresa', 'Devolução de Compras (Somente Fluxo de Caixa)'], ['Empresa', 'Pro Labore'],
           ['Não informado', '']].map(([quem, plano_de_conta]) => parteDaSaida({ quem, plano_de_conta })),
        ]""")
        teste("Resultado da empresa: cada natureza e cada plano de contas na parte certa", classes == [
            ["empresa", "cliente", "financeiro", "financeiro", "outros", "outros", "empresa", "empresa"],
            ["cliente", "cliente", "financeiro", "financeiro", "outros", "empresa", "empresa"]], classes)

        # tema escuro e perfil (botão da pessoa, no canto de cima)
        pagina.click("#btnPerfil")
        teste("botão da pessoa abre a caixa com tema, apelido, foto e Sair",
              pagina.is_visible("#painelPerfil") and pagina.is_visible("#campoApelido") and pagina.get_attribute("#painelPerfil a.sair", "href") == "/sair")
        teste("menu lateral não tem mais o Sair (ficou na caixa da pessoa)", pagina.query_selector("#lateral a.sair") is None)
        teste("tema claro por padrão", pagina.evaluate("() => document.documentElement.dataset.theme") == "light"
              and pagina.get_attribute('#opcoesTema [data-tema="claro"]', "aria-pressed") == "true")
        pagina.click('#opcoesTema [data-tema="escuro"]')
        pagina.wait_for_timeout(500)
        teste("tema escuro aplicado na hora, com os gráficos refeitos", pagina.evaluate("() => document.documentElement.dataset.theme") == "dark"
              and pagina.evaluate("() => getComputedStyle(document.querySelector('.cartao')).backgroundColor") == "rgb(33, 34, 30)"
              and pagina.evaluate("() => TINTA.texto") == "#E6E7E1" and pagina.query_selector("#gFluxo canvas") is not None)
        pagina.fill("#campoApelido", "Apelido <b>de teste</b>")
        pagina.click('#formApelido button[type="submit"]')
        salvo = esperar(pagina, "() => document.getElementById('perfilNome').textContent === 'Apelido <b>de teste</b>'")
        gravado = json.loads(pedir(PREVIA, "/api/perfil")[2])
        teste("apelido salvo, mostrado como texto (sem HTML) e gravado no servidor", salvo and (gravado["conteudo"] or {}).get("apelido") == "Apelido <b>de teste</b>", gravado)
        pagina.set_input_files("#arquivoFoto", files=[{"name": "foto.png", "mimeType": "image/png", "buffer": imagem_png()}])
        foto_ok = esperar(pagina, "() => !!document.querySelector('#avatarTopo img') && !!document.querySelector('#avatarPerfil img')")
        foto = (json.loads(pedir(PREVIA, "/api/perfil")[2])["conteudo"] or {}).get("foto", "")
        teste("foto reduzida (JPEG) gravada e mostrada no botão da pessoa", foto_ok and foto.startswith("data:image/jpeg;base64,") and len(foto) < 60000, len(foto))
        pagina.set_input_files("#arquivoFoto", files=[{"name": "texto.txt", "mimeType": "text/plain", "buffer": b"nao sou imagem"}])
        teste("arquivo que não é imagem: aviso, e a foto continua", esperar(pagina, "() => document.getElementById('perfilNota').classList.contains('falhou')")
              and pagina.query_selector("#avatarTopo img") is not None, pagina.inner_text("#perfilNota"))
        pagina.click("#btnTirarFoto")
        teste("remover a foto volta ao ícone", esperar(pagina, "() => !document.querySelector('#avatarTopo img') && !!document.querySelector('#avatarTopo svg')"))
        pagina.keyboard.press("Escape")
        teste("Esc fecha a caixa do perfil", esperar(pagina, "() => document.getElementById('painelPerfil').hidden"))
        pagina.reload()
        pagina.wait_for_selector(".kpi", timeout=60000)
        teste("depois de recarregar: tema escuro (tema.js) e o apelido gravado", pagina.evaluate("() => document.documentElement.dataset.theme") == "dark"
              and esperar(pagina, "() => document.getElementById('perfilNome').textContent === 'Apelido <b>de teste</b>'"), pagina.inner_text("#perfilNome"))
        pagina.click("#btnOlho")

        # navegação e botão Voltar
        titulo = lambda: pagina.inner_text("#titulo")
        ir_pelo_menu(pagina, "obras")
        teste("menu leva a Obras", titulo() == "Obras" and pagina.url.endswith("#obras"), (titulo(), pagina.url))
        pagina.evaluate("() => window.scrollTo(0, 600)")
        ir_pelo_menu(pagina, "abertas")
        teste("página nova abre no alto", pagina.evaluate("() => window.scrollY") == 0)
        teste("menu leva a Contas a pagar e a receber", titulo() == "Contas a pagar e a receber" and pagina.url.endswith("#abertas"), (titulo(), pagina.url))
        pagina.evaluate("() => history.back()"); pagina.wait_for_timeout(500)
        teste("Voltar: de Contas para Obras", titulo() == "Obras" and pagina.url.endswith("#obras"), (titulo(), pagina.url))
        pagina.evaluate("() => history.back()"); pagina.wait_for_timeout(500)
        teste("Voltar de novo: Visão geral", titulo() == "Visão geral" and pagina.url.endswith("#geral"), (titulo(), pagina.url))
        pagina.evaluate("() => history.forward()"); pagina.wait_for_timeout(500)
        teste("Avançar: Obras", titulo() == "Obras", titulo())
        pagina.click("#btnAvisos")
        alvo = pagina.query_selector("#painelAvisos button[data-ir]")
        if alvo:
            destino = alvo.get_attribute("data-ir")
            alvo.click(); pagina.wait_for_timeout(500)
            teste("aviso do sino leva à página dele e entra no histórico", pagina.url.endswith(f"#{destino}"), pagina.url)
            pagina.evaluate("() => history.back()"); pagina.wait_for_timeout(500)
            teste("Voltar depois do aviso: Obras", titulo() == "Obras", titulo())
        else:
            teste("sino tem avisos clicáveis", False, pagina.inner_text("#painelAvisos"))

        for nome in ("geral", "movimento", "custos", "obras", "abertas"):
            ir_pelo_menu(pagina, nome)
            teste(f"página {nome} sem erro e com indicadores", pagina.query_selector("#conteudo .erro") is None and len(pagina.query_selector_all(".kpi")) >= 3)

        # agenda de pagamentos (página Contas a pagar e a receber, a última aberta acima)
        agenda = pagina.evaluate("""() => {
          const dias = [...document.querySelectorAll('#cAgenda .dia-agenda')];
          return {
            dias: dias.length, hoje: document.querySelectorAll('#cAgenda .dia-agenda.hoje').length,
            primeiro: dias[0]?.querySelector('strong').textContent, semana: semanaAgenda, segunda: segundaDe(HOJE),
            itens: document.querySelectorAll('#cAgenda .dia-agenda ul li').length,
            valores: [...document.querySelectorAll('#cAgenda .ag-valor')].map(e => e.textContent),
            resumo: document.querySelector('#cAgenda .agenda-resumo b')?.textContent || '',
            esperado: linhasDaAgenda(segundaDe(HOJE)).length,
            vencidas: document.querySelector('#cAgenda .agenda-resumo .negativo')?.textContent || '',
            kpiVencido: [...document.querySelectorAll('.kpi')].find(k => k.innerText.includes('A pagar vencido')).querySelector('strong').textContent,
          };
        }""")
        teste("agenda: os 7 dias desta semana, começando na segunda, com hoje marcado",
              agenda["dias"] == 7 and agenda["hoje"] == 1 and agenda["semana"] == agenda["segunda"] and agenda["primeiro"].startswith("Segunda"), agenda)
        teste("agenda: uma linha por parcela, e o total da semana é a soma das linhas",
              agenda["itens"] == agenda["esperado"] and (not agenda["itens"] or abs(sum(map(reais, agenda["valores"])) - reais(agenda["resumo"])) < 0.02), agenda)
        teste("agenda: 'Já vencidas' bate com o indicador 'A pagar vencido'", not agenda["vencidas"] or agenda["kpiVencido"] in agenda["vencidas"], agenda)
        so_abertas = pagina.evaluate("""() => {
          const s = somarDias(segundaDe(HOJE), 7), linhas = linhasDaAgenda(s);
          return linhas.every(r => r.valor_aberto > 0.004 && r.data_vencimento >= s && r.data_vencimento <= somarDias(s, 6));
        }""")
        teste("agenda: só parcelas com saldo e dentro da semana", so_abertas)
        pagina.click('#cAgenda [data-semana="7"]')
        teste("agenda: seta leva à semana que vem, e o botão volta para esta semana", pagina.inner_text("#cAgenda .semana-nav span").startswith("Semana que vem")
              and pagina.is_visible('#cAgenda [data-agenda="hoje"]'), pagina.inner_text("#cAgenda .semana-nav span"))
        pagina.click('#cAgenda [data-agenda="hoje"]')
        teste("agenda: de volta a esta semana", pagina.inner_text("#cAgenda .semana-nav span").startswith("Esta semana"))
        if agenda["itens"]:
            with pagina.expect_download() as d:
                pagina.click('#cAgenda [data-agenda="csv"]')
            linhas_csv = Path(d.value.path()).read_bytes().decode("utf-8").lstrip("﻿").split("\r\n")
            teste("agenda: CSV com uma linha por parcela", linhas_csv[0].startswith('"Vencimento";"Dia";"Fornecedor";"Obra"') and len(linhas_csv) == agenda["itens"] + 1, linhas_csv[:2])
        impressao = pagina.evaluate("""() => {
          const original = window.print; let classe = null; window.print = () => { classe = document.documentElement.classList.contains('imprimir-agenda'); };
          document.querySelector('#cAgenda [data-agenda="imprimir"]').click();
          window.print = original; window.dispatchEvent(new Event('afterprint'));
          return [classe, document.documentElement.classList.contains('imprimir-agenda')];
        }""")
        teste("agenda: Imprimir prepara a página só com a agenda e desfaz depois", impressao == [True, False], impressao)

        # exportação CSV (botão de verdade)
        ir_pelo_menu(pagina, "movimento")
        with pagina.expect_download() as d:
            pagina.click("#tPagamentos .exportar")
        arquivo = Path(d.value.path())
        texto = arquivo.read_bytes().decode("utf-8")
        linhas = texto.split("\r\n")
        teste("CSV baixado com BOM, ponto e vírgula e cabeçalho", texto.startswith("﻿") and linhas[0].lstrip("﻿").startswith('"Pagamento";"Obra";"Valor pago"') and len(linhas) > 10, linhas[0])
        valores = [l.split(";")[2] for l in linhas[1:] if l]
        teste("valores do CSV com no máximo 2 casas e vírgula decimal", all("." not in v and len(v.split(",")[1]) <= 2 if "," in v else v.lstrip("-").isdigit() for v in valores), valores[:5])

        # exportação CSV (regras, com linhas montadas para o teste)
        saida = pagina.evaluate("""async () => {
          const original = URL.createObjectURL; let blob;
          URL.createObjectURL = b => { blob = b; return original.call(URL, b); };
          const clique = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () {};
          const colunas = [{ campo: 't', titulo: 'Texto' }, { campo: 'v', titulo: 'Valor', tipo: 'moeda' }, { campo: 'p', titulo: 'Pct', tipo: 'pct' }, { campo: 'd', titulo: 'Data', tipo: 'data' }, { campo: 'n', titulo: 'Num', tipo: 'num' }];
          const linhas = [
            { t: '=1+1', v: 1234.5600000001, p: 0.12345, d: '2026-11-12', n: 3 },
            { t: '-abc', v: -0.001, p: null, d: '', n: 1.5 }, { t: '+55 86', v: 10 }, { t: '@x', v: 0.1 + 0.2 }, { t: 'normal "aspas"', v: 7 },
          ];
          exportarCSV('teste', colunas, linhas, (c, r) => r[c.campo]);
          URL.createObjectURL = original; HTMLAnchorElement.prototype.click = clique;
          return await blob.text();
        }""")
        esperado = ['"Texto";"Valor";"Pct";"Data";"Num"', '"\'=1+1";1234,56;12,35;"12/11/2026";3', '"\'-abc";0;;;1,5', '"\'+55 86";10;;;', '"\'@x";0,3;;;', '"normal ""aspas""";7;;;']
        teste("CSV: centavos exatos, aspas e textos que o Excel leria como fórmula", saida.lstrip("﻿").split("\r\n") == esperado, saida)

        # portfólio: resumo da API
        ir_pelo_menu(pagina, "portfolio")
        pagina.wait_for_selector(".modo-portfolio", timeout=30000)
        pagina.click('[data-modo="api"]')
        pagina.wait_for_selector("#pQuadro", timeout=30000)
        teste("resumo da API mostra as obras", len(pagina.query_selector_all("#tPortfolio tbody tr")) >= 3)
        pagina.click('[data-port="novo"]')
        pagina.fill('#dlgProjeto input[name="nome"]', "Projeto de teste <b>x</b>")
        pagina.click("#dlgProjeto .botao-primario")
        pagina.wait_for_function("() => !document.getElementById('dlgProjeto').open", timeout=15000)
        teste("projeto novo gravado e mostrado sem interpretar HTML", "Projeto de teste <b>x</b>" in pagina.inner_text("#tPortfolio"), pagina.inner_text("#avisoRapido"))
        linha_do_projeto = pagina.locator("#tPortfolio tbody tr", has_text="Projeto de teste")
        ficha_aberta = "() => document.getElementById('dlgProjeto').open"
        ficha_fechada = "() => !document.getElementById('dlgProjeto').open"
        linha_do_projeto.click()
        esperar(pagina, ficha_aberta)
        pagina.fill('#dlgProjeto input[name="responsavel"]', "Maria Teste")
        pagina.click("#dlgProjeto .botao-primario")
        esperar(pagina, ficha_fechada)
        teste("ficha editada: o responsável aparece na tabela", "Maria Teste" in linha_do_projeto.inner_text(), pagina.inner_text("#avisoRapido"))
        linha_do_projeto.click()
        esperar(pagina, ficha_aberta)
        pagina.click("#dlgProjeto [data-excluir]")  # a confirmação é aceita sozinha (ver nova_pagina)
        esperar(pagina, ficha_fechada)
        sumiu = esperar(pagina, "() => !document.getElementById('tPortfolio').innerText.includes('Projeto de teste')")
        pagina.click("#avisoRapido button")
        voltou = esperar(pagina, "() => document.getElementById('tPortfolio').innerText.includes('Projeto de teste')")
        teste("excluir o projeto e desfazer", sumiu and voltou, (sumiu, voltou))
        pagina.fill("#novaMeta", "Meta de teste")
        pagina.press("#novaMeta", "Enter")
        pagina.wait_for_selector(".metas li", timeout=15000)
        pagina.click('.metas li input[type="checkbox"]')
        pagina.wait_for_function("() => document.querySelector('.metas-conta')?.textContent.startsWith('1 de 1')", timeout=15000)
        teste("meta criada e marcada como feita", True)
        pagina.click(".meta-remover")
        pagina.wait_for_function("() => !document.querySelector('.metas li')", timeout=15000)
        pagina.click("#avisoRapido button")
        pagina.wait_for_selector(".metas li", timeout=15000)
        teste("Desfazer traz a meta de volta", "Meta de teste" in pagina.input_value(".metas li .meta-texto"))
        revisoes = pagina.evaluate("""async () => {
          await mudar(() => { throw new Error('falha de teste'); });
          const antes = port.revisao;
          await mudar(c => { (c.metas[port.semana] ||= []).push({ id: 'depois-do-erro', texto: 'Gravada depois de um erro', resp: '', ref: '', feita: false, de: '' }); });
          return port.revisao - antes;
        }""")
        teste("um erro numa alteração não trava as gravações seguintes", revisoes == 1 and "Gravada depois de um erro" in pagina.content(), revisoes)
        pagina.wait_for_timeout(300)
        pagina.click('[data-port="config"]')
        pagina.fill('#dlgProjeto input[name="dias"]', "20")
        pagina.click("#dlgProjeto .botao-primario")
        pagina.wait_for_function("() => document.body.innerText.includes('Vencem em até 20 dias')", timeout=15000)
        teste("Configurações salvas (alerta de 20 dias)", True)
        pagina.click('[data-vista="kanban"]')
        teste("Kanban abre", pagina.query_selector(".kanban") is not None)
        try:
            pagina.locator(".ficha-kanban", has_text="Projeto de teste").drag_to(pagina.locator('.kanban-corpo[data-soltar="f2"]'), timeout=15000)
        except Exception as falha:
            print("     (arrastar falhou:", str(falha)[:200], ")")
        mudou = esperar(pagina, """() => [...document.querySelectorAll('.kanban-corpo[data-soltar="f2"] .ficha-kanban')].some(e => e.innerText.includes('Projeto de teste'))""")
        teste("Kanban: arrastar o cartão muda a fase do projeto", mudou, pagina.inner_text("#avisoRapido"))
        pagina.click('[data-vista="cronograma"]')
        teste("Cronograma abre", pagina.query_selector(".cronograma, .vazio-bloco") is not None)
        pagina.click('[data-vista="tabela"]')
        linha = pagina.query_selector("#tPortfolio tbody tr.clicavel")
        linha.click()
        pagina.wait_for_function("() => document.getElementById('dlgProjeto').open", timeout=10000)
        teste("ficha da obra abre com os prazos por fase", len(pagina.query_selector_all('#dlgProjeto tr[data-fase] input[type="date"]')) >= 28)
        pagina.evaluate("() => history.back()"); pagina.wait_for_timeout(600)
        teste("Voltar fecha a ficha aberta e muda de página", not pagina.evaluate("() => document.getElementById('dlgProjeto').open") and titulo() != "Portfólio de obras", titulo())
        pagina.evaluate("() => history.forward()"); pagina.wait_for_timeout(600)
        pagina.wait_for_selector("#pQuadro", timeout=15000)
        with pagina.expect_download() as d:
            pagina.click('[data-port="exportar"]')
        teste("Excel do resumo da API baixado", d.value.suggested_filename.startswith("Portfolio-obras-") and Path(d.value.path()).stat().st_size > 5000, d.value.suggested_filename)
        exportado = copia.parent / "exportado.xlsx"
        d.value.save_as(exportado)
        pagina.click('[data-port="importar"]')
        pagina.set_input_files("#impArquivo", str(exportado))
        leu = esperar(pagina, "() => !!document.querySelector('.resumo-importacao')")
        previa = pagina.inner_text("#impCorpo") if leu else pagina.inner_text("#dlgProjeto")
        pagina.click("#dlgProjeto .botao-primario")
        importou = esperar(pagina, "() => !document.getElementById('dlgProjeto').open && document.getElementById('avisoRapido').innerText.includes('Planilha importada')")
        teste("Excel: importar a planilha exportada mostra a prévia e grava", leu and importou and "atualizad" in previa, previa)
        pagina.click("#avisoRapido button")
        teste("Excel: Desfazer a importação", esperar(pagina, "() => document.getElementById('avisoRapido').innerText.includes('Alteração desfeita')"), pagina.inner_text("#avisoRapido"))

        # portfólio: resumo personalizado (arquivo original num quadro)
        pagina.click('[data-modo="personalizado"]')
        pagina.wait_for_selector("iframe.quadro-original", timeout=15000)
        quadro = pagina.frame_locator("iframe.quadro-original")
        quadro.locator("#resumo").wait_for(timeout=20000)
        pagina.wait_for_timeout(1500)
        altura = pagina.evaluate("() => document.querySelector('iframe.quadro-original').offsetHeight")
        teste("resumo personalizado abre no quadro, com a altura do conteúdo", altura > 400 and len(quadro.locator("#resumo").inner_text()) > 20, altura)
        tema_quadro = lambda: pagina.evaluate("() => document.querySelector('iframe.quadro-original').contentDocument.documentElement.dataset.theme")
        fundo_quadro = lambda: pagina.evaluate("() => { const d = document.querySelector('iframe.quadro-original').contentDocument; return getComputedStyle(d.querySelector('.painel, .card, section') || d.body).backgroundColor; }")
        escuro = (tema_quadro(), fundo_quadro())
        pagina.evaluate("() => escolherTema('claro')")
        claro = (tema_quadro(), fundo_quadro())
        teste("resumo personalizado segue o tema do painel (escuro e, ao trocar, claro)", escuro[0] == "dark" and claro[0] == "light" and escuro[1] != claro[1], (escuro, claro))
        with pagina.expect_download(timeout=30000) as d:
            quadro.locator('[data-acao="exportar"]').click()
        teste("Excel do resumo personalizado baixado", d.value.suggested_filename.lower().endswith(".xlsx") and Path(d.value.path()).stat().st_size > 3000, d.value.suggested_filename)
        teste("leitor de planilhas veio do próprio painel", any(u.endswith("/vendor/xlsx.full.min.js") for u in pedidos))
        antes = json.loads(pedir(PREVIA, "/api/portfolio")[2])["revisao"]
        botao = quadro.locator('[data-acao="apagar-exemplos"]')
        if botao.count():
            botao.first.click()
            pagina.wait_for_timeout(2500)
            depois = json.loads(pedir(PREVIA, "/api/portfolio")[2])
            teste("alteração no resumo personalizado é gravada pelo painel", depois["revisao"] == antes + 1 and isinstance(depois["conteudo"].get("personalizado"), dict), (antes, depois["revisao"]))
        else:
            teste("botão 'Apagar exemplos' disponível para testar a gravação", False, quadro.locator(".acoes").inner_text())

        # conferência de novidades com ?desde=
        with pagina.expect_response(lambda r: "/api/portfolio?desde=" in r.url, timeout=15000) as resp:
            pagina.evaluate("() => buscarNovidadesPersonalizado()")
        corpo = resp.value.json()
        teste("conferência de novidades manda ?desde= e recebe só 'inalterado'", corpo.get("inalterado") is True and "conteudo" not in corpo and len(resp.value.body()) < 200, corpo)
        atual = json.loads(pedir(PREVIA, "/api/portfolio")[2])
        atual["conteudo"]["metas"] = {"2026-11-09": [{"id": "de-fora", "texto": "Salva por outra pessoa", "resp": "", "ref": "", "feita": False, "de": ""}]}
        s, h, corpo = pedir(PREVIA, "/api/portfolio", "PUT", cabecalhos={"Content-Type": "application/json", "X-Painel": "1"},
                            corpo=json.dumps({"revisao_base": atual["revisao"], "conteudo": atual["conteudo"]}))
        nova = pagina.evaluate("async () => { await buscarNovidadesPersonalizado(); return [port.revisao, JSON.stringify(port.conteudo.metas)]; }")
        teste("alteração de outra pessoa chega na conferência seguinte", s == 200 and nova[0] == atual["revisao"] + 1 and "Salva por outra pessoa" in nova[1], (s, nova))

        pagina.wait_for_timeout(500)
        erros = [e for e in erros if "falha de teste" not in e]  # o erro provocado de propósito no teste da fila
        teste("nenhum erro de JavaScript no navegador", not erros, erros[:5])
        teste("nenhum bloqueio pela Content-Security-Policy", not violacoes(pagina), violacoes(pagina)[:5])
        fora = sorted({u.split("/")[2] for u in pedidos if u.startswith("http") and not u.startswith(f"http://{local}/")})
        teste("nenhum pedido a outro site", not fora, fora)
        contexto.close()

        # celular
        erros, pedidos = [], []
        contexto, pagina = nova_pagina(navegador, erros, pedidos, largura=420)
        pagina.goto(f"http://{local}/#abertas")
        pagina.wait_for_selector(".kpi", timeout=60000)
        pagina.click('#cAgenda [data-agenda="imprimir"]')
        teste("agenda: com os valores escondidos, Imprimir pede para mostrar antes", esperar(pagina, "() => document.getElementById('avisoRapido').innerText.includes('olho')"),
              pagina.inner_text("#avisoRapido"))
        ir_pelo_menu(pagina, "obras")
        ir_pelo_menu(pagina, "portfolio")
        pagina.wait_for_selector("iframe.quadro-original, #pQuadro", timeout=30000)
        pagina.wait_for_timeout(1500)
        teste("celular: páginas abrem sem erro e sem bloqueio", not erros and not violacoes(pagina), (erros[:3], violacoes(pagina)[:3]))
        contexto.close()
        navegador.close()
finally:
    srv.terminate()
    srv.wait(timeout=10)

# ------------------------------------------------------------------ modo normal (com login)
print("MODO NORMAL (com login)")
sys.path.insert(0, str(copia))
os.environ.pop("API_USUARIO", None)
import servidor as modulo  # só para gerar o hash da senha de teste  # noqa: E402

senha = "senha-de-teste-1"
usuarios = {}
for nome in ("editor", "leitor"):
    sal = secrets.token_hex(16)
    usuarios[nome] = {"sal": sal, "hash": modulo.hash_senha(senha, sal)}
(copia / "acessos.json").write_text(json.dumps({"segredo": secrets.token_hex(32), "usuarios": usuarios}), encoding="utf-8")
srv = iniciar([], {"PORTA": str(LOGIN), "PORTFOLIO_EDITORES": "editor", "PAINEL_NOMES": "editor=Editor de Teste; leitor = Leitor Teste"})
try:
    esperar_porta(LOGIN)
    local = f"127.0.0.1:{LOGIN}"
    s, h, _ = pedir(LOGIN, "/")
    teste("sem login: página principal manda para /login", s == 303 and h.get("location") == "/login", (s, h.get("location")))
    s, h, _ = pedir(LOGIN, "/", host="painel-vd.tail1234.ts.net")
    teste("modo normal aceita o endereço do Tailscale (não barra pelo nome)", s == 303, s)
    for caminho, esperado in (("/app.js", 303), ("/portfolio-original.js", 303), ("/vendor/echarts.min.js", 303), ("/login", 200), ("/login.js", 200), ("/tema.js", 200), ("/estilo.css", 200)):
        s, h, _ = pedir(LOGIN, caminho)
        teste(f"sem login: {caminho} responde {esperado}", s == esperado, s)
    s, h, corpo = pedir(LOGIN, "/api/dados")
    teste("sem login: /api/dados responde 401", s == 401, s)
    s, h, corpo = pedir(LOGIN, "/api/portfolio?desde=0")
    teste("sem login: /api/portfolio responde 401", s == 401, s)
    s, h, corpo = pedir(LOGIN, "/api/perfil")
    s2, h2, corpo2 = pedir(LOGIN, "/api/perfil", "PUT", cabecalhos={"Content-Type": "application/json", "X-Painel": "1"}, corpo=json.dumps({"conteudo": {"apelido": "x", "foto": ""}}))
    teste("sem login: /api/perfil responde 401 (ler e gravar)", s == 401 and s2 == 401, (s, s2))

    def entrar(usuario, senha_digitada):
        t = time.time()
        s, h, _ = pedir(LOGIN, "/login", "POST", cabecalhos={"Content-Type": "application/x-www-form-urlencoded"},
                        corpo=f"usuario={usuario}&senha={senha_digitada}")
        return s, h, time.time() - t

    s, h, t_inexistente = entrar("ninguem", "errada")
    teste("usuário que não existe: erro", h.get("location") == "/login?erro=erro", h.get("location"))
    s, h, t_errada = entrar("leitor", "errada")
    teste("senha errada: erro", h.get("location") == "/login?erro=erro", h.get("location"))
    teste("mesmo tempo de resposta com ou sem o usuário existir", t_inexistente > 0.4 * t_errada and t_inexistente > 0.05, (round(t_inexistente, 3), round(t_errada, 3)))
    s, h, _ = entrar("leitor", senha)
    cookie_leitor = h.get("set-cookie", "").split(";")[0]
    teste("senha certa: entra e recebe o cookie", h.get("location") == "/" and cookie_leitor.startswith("painel_vd="), h)
    s, h, _ = entrar("editor", senha)
    cookie_editor = h.get("set-cookie", "").split(";")[0]
    s, h, corpo = pedir(LOGIN, "/api/portfolio", cabecalhos={"Cookie": cookie_leitor})
    teste("leitor vê o portfólio, sem poder editar", s == 200 and json.loads(corpo)["editor"] is False, corpo[:200])
    rev = json.loads(corpo)["revisao"]
    novo = json.dumps({"revisao_base": rev, "conteudo": {"projetos": []}})
    s, h, corpo = pedir(LOGIN, "/api/portfolio", "PUT", cabecalhos={"Cookie": cookie_leitor, "Content-Type": "application/json", "X-Painel": "1"}, corpo=novo)
    teste("leitor não grava (403)", s == 403, s)
    s, h, corpo = pedir(LOGIN, "/api/portfolio", "PUT", cabecalhos={"Cookie": cookie_editor, "Content-Type": "application/json", "X-Painel": "1"}, corpo=novo)
    teste("editor grava", s == 200 and json.loads(corpo)["salvo_por"] == "editor", corpo)
    perfil_leitor = json.loads(pedir(LOGIN, "/api/perfil", cabecalhos={"Cookie": cookie_leitor})[2])
    teste("perfil: nome inicial do .env (PAINEL_NOMES) e papel de quem só lê", perfil_leitor.get("nome") == "Leitor Teste" and perfil_leitor.get("editor") is False, perfil_leitor)
    s, h, corpo = pedir(LOGIN, "/api/perfil", "PUT", cabecalhos={"Cookie": cookie_leitor, "Content-Type": "application/json", "X-Painel": "1"},
                        corpo=json.dumps({"conteudo": {"apelido": "Apelido do leitor", "foto": ""}}))
    teste("perfil: quem só lê o portfólio grava o próprio apelido", s == 200, (s, corpo))
    perfil_editor = json.loads(pedir(LOGIN, "/api/perfil", cabecalhos={"Cookie": cookie_editor})[2])
    teste("perfil: cada login vê só o próprio perfil", perfil_editor.get("conteudo") is None and perfil_editor.get("nome") == "Editor de Teste" and perfil_editor.get("editor") is True, perfil_editor)
    for _ in range(5):
        entrar("alvo", "errada")
    s, h, _ = entrar("alvo", "errada")
    teste("5 senhas erradas travam o usuário", h.get("location") == "/login?erro=bloqueado", h.get("location"))

    with sync_playwright() as p:
        navegador = p.chromium.launch(channel="msedge", headless=True)
        erros, pedidos = [], []
        contexto, pagina = nova_pagina(navegador, erros, pedidos)
        pagina.goto(f"http://{local}/")
        teste("navegador sem login cai na tela de entrada", "/login" in pagina.url, pagina.url)
        pagina.fill('input[name="usuario"]', "leitor")
        pagina.fill('input[name="senha"]', "errada")
        pagina.click('button[type="submit"]')
        pagina.wait_for_selector("#erro:not([hidden])", timeout=10000)
        teste("tela de login mostra 'Usuário ou senha incorretos.' (login.js)", pagina.inner_text("#erro") == "Usuário ou senha incorretos.", pagina.inner_text("#erro"))
        pagina.fill('input[name="usuario"]', "leitor")
        pagina.fill('input[name="senha"]', senha)
        pagina.click('button[type="submit"]')
        pagina.wait_for_selector(".modo-portfolio, .kpi", timeout=60000)
        pagina.wait_for_selector("iframe.quadro-original", timeout=30000)
        quadro = pagina.frame_locator("iframe.quadro-original")
        quadro.locator("#resumo").wait_for(timeout=20000)
        pagina.wait_for_timeout(1000)
        teste("leitor: resumo personalizado sem os botões de alterar", quadro.locator('[data-acao="novo"]').count() == 0 or not quadro.locator('[data-acao="novo"]').first.is_visible())
        pagina.click('[data-modo="api"]')
        pagina.wait_for_selector("#pQuadro", timeout=20000)
        teste("leitor: resumo da API sem 'Novo projeto'", pagina.query_selector('[data-port="novo"]') is None)
        teste("login: nenhum erro nem bloqueio no navegador", not erros and not violacoes(pagina), (erros[:3], violacoes(pagina)[:3]))
        pagina.click("#btnPerfil")
        teste("leitor: caixa do perfil com o apelido dele e o papel 'sem editar'",
              esperar(pagina, "() => document.getElementById('perfilNome').textContent === 'Apelido do leitor'") and "sem editar" in pagina.inner_text("#perfilPapel"),
              (pagina.inner_text("#perfilNome"), pagina.inner_text("#perfilPapel")))
        pagina.click("#painelPerfil a.sair")
        pagina.wait_for_url("**/login", timeout=10000)
        s, h, _ = pedir(LOGIN, "/")
        teste("Sair volta para a tela de entrada", "/login" in pagina.url)
        contexto.close()
        navegador.close()
finally:
    srv.terminate()
    srv.wait(timeout=10)

falhas = [r for r in resultados if not r[1]]
print(f"\n{len(resultados) - len(falhas)} de {len(resultados)} testes passaram")
for nome, _, detalhe in falhas:
    print(f"FALHOU: {nome}\n   {str(detalhe)[:600]}")
sys.exit(1 if falhas else 0)
