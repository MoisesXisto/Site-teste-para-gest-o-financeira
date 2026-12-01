"""Servidor local do Painel Financeiro (API de Relatórios do Sistema de Gestão -> navegador).

- Busca os CSVs da API com HTTP Basic Auth e guarda uma cópia em cache/ (a API tem
  limite de requisições por plano, então só baixamos de novo depois do horário em que
  o Sistema de Gestão publica dados novos, ou quando o usuário clica em "Atualizar").
- Uma linha de fundo mantém o cache em dia mesmo com o painel fechado.
- Entrega os dados já normalizados (datas ISO, números float) em /api/dados.
- Sem API_USUARIO/API_SENHA no .env, lê a planilha "Modelo API - Excel" do Sistema de Gestão
  (pasta ../API ou MC_EXCEL). Sem planilha, roda com dados de demonstração.

- Todo acesso exige login (usuário e senha em acessos.json), porque o painel pode ser
  aberto de fora pela rede privada do rede privada.

Uso: python servidor.py [--abrir]   (depois abra http://127.0.0.1:8050)
     python servidor.py --acesso NOME | --remover-acesso NOME | --acessos
"""
import base64
import csv
import gzip
import hashlib
import hmac
import http.cookies
import io
import json
import math
import os
import random
import re
import secrets
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import xml.etree.ElementTree as ET
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RAIZ = Path(__file__).resolve().parent
PUBLICO = RAIZ / "public"
CACHE = RAIZ / "cache"


# chave usada no painel -> caminho do endpoint na API
TABELAS = {
    "obras": "obras",
    "lancamentos": "lancamentos",
    "pagamentos": "pagamentos",
    "faturamentos": "faturamentos",
    "recebimentos": "recebimentos",
    "orcamentos": "items-orcamentos",
    "medicoes": "medicoes",
    "cronogramas": "cronogramas",  # datas planejadas e realizadas das etapas (portfólio de obras)
}

# chave usada no painel -> nomes possíveis da aba na planilha modelo do Sistema de Gestão
ABAS_EXCEL = {
    "obras": ["obras"],
    "lancamentos": ["lancamentos"],
    "pagamentos": ["pagamentos"],
    "faturamentos": ["faturamentos"],
    "recebimentos": ["recebimentos"],
    "orcamentos": ["items-orcamentos", "itens-orcamentos"],
    "medicoes": ["medicao de obras", "medicoes", "medicoes_de_obras"],
    "cronogramas": ["cronogramas"],
}

ERROS_HTTP = {
    401: "usuário ou senha da API incorretos",
    422: "erro genérico da API (contate o suporte do Sistema de Gestão)",
    429: "limite de requisições do plano atingido",
}
INSTAVEL = {500, 502, 503, 504}  # falhas do lado do Sistema de Gestão, que costumam passar sozinhas
TENTATIVAS = 3


def carregar_env():
    arquivo = RAIZ / ".env"
    if not arquivo.exists():
        return
    for linha in arquivo.read_text(encoding="utf-8-sig").splitlines():
        linha = linha.strip()
        if not linha or linha.startswith("#") or "=" not in linha:
            continue
        chave, valor = linha.split("=", 1)
        os.environ.setdefault(chave.strip(), valor.strip().strip('"').strip("'"))


def ler_horario(texto):
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", texto.strip())
    return (int(m[1]), int(m[2])) if m else (3, 30)


carregar_env()
BASE_URL = os.environ.get("API_BASE_URL", "").strip().rstrip("/") + "/" if os.environ.get("API_BASE_URL", "").strip() else ""
USUARIO = os.environ.get("API_USUARIO", "")
SENHA = os.environ.get("API_SENHA", "")
# Plano da API (semanal, diario ou hora) e horário em que o painel busca os dados novos,
# um pouco depois de o Sistema de Gestão publicá-los (no semanal, aos domingos; no "hora", só os minutos valem).
PLANO = os.environ.get("API_PLANO", "diario").strip().lower().replace("á", "a")
HORARIO = ler_horario(os.environ.get("API_HORARIO", "03:30"))
ESPERA_FALHA = 30 * 60  # segundos: depois de uma falha, só tenta de novo sozinho após esse tempo
# Prévia (python servidor.py --previa, ou previa.bat): o painel sem login, para conferir mudanças neste
# computador antes de enviar ao GitHub. Usa outra porta, não baixa nada da API (só a cópia em cache/) e,
# como o servidor normal, só aceita conexões do próprio computador (127.0.0.1).
PREVIA = "--previa" in sys.argv
PORTA = int(os.environ.get("PORTA_PREVIA", "8051")) if PREVIA else int(os.environ.get("PORTA", "8050"))
EXCEL = os.environ.get("MC_EXCEL", "")
ESTADO = CACHE / "estado.json"
TRAVA = threading.RLock()       # protege os arquivos do cache e o estado.json (operações rápidas)
BAIXANDO = threading.Lock()     # um download da API por vez; quem só abre o painel não espera por ele


# ---------------------------------------------------------------- leitura do CSV

CAMPOS_NUMERICOS = {
    "id", "id_obra", "id_lancamento", "id_faturamento", "numero_parcela", "numero_medicao",
    "impostos", "qtde", "bdi_item", "desconto", "area_total", "calculo_reajuste_acumulado",
}


def eh_numerico(campo):
    return campo in CAMPOS_NUMERICOS or campo.startswith(("valor", "custo_", "preco_", "medicao_", "%_"))


def numero(texto):
    if not texto:
        return None
    try:
        valor = float(texto)  # caminho rápido: a API manda "1234.56", sem símbolo nem vírgula
    except ValueError:
        t = texto.replace("R$", "").replace("%", "").replace(" ", "")
        if not t:
            return None
        if "," in t and "." in t:
            # "1.234,56" (pt-BR) ou "1,234.56" (en)
            t = t.replace(".", "").replace(",", ".") if t.rfind(",") > t.rfind(".") else t.replace(",", "")
        elif "," in t:
            t = t.replace(",", ".")
        try:
            valor = float(t)
        except ValueError:
            return None
    if not math.isfinite(valor):  # "nan" ou "inf" virariam um JSON que o navegador não lê
        return None
    return int(valor) if valor.is_integer() else valor


def data_iso(texto):
    if not texto:
        return None
    # caminho rápido: a API manda dd/mm/aaaa (isdecimal aceita o mesmo que o \d das expressões abaixo)
    if (len(texto) == 10 and texto[2] == "/" and texto[5] == "/"
            and texto[:2].isdecimal() and texto[3:5].isdecimal() and texto[6:].isdecimal()):
        return f"{texto[6:]}-{texto[3:5]}-{texto[:2]}"
    m = re.match(r"(\d{2})/(\d{2})/(\d{4})", texto)
    if m:
        return f"{m[3]}-{m[2]}-{m[1]}"
    m = re.match(r"\d{4}-\d{2}-\d{2}", texto)
    if m:
        return m[0]
    if re.fullmatch(r"\d{4,6}(\.\d+)?", texto):  # data serial do Excel
        return (date(1899, 12, 30) + timedelta(days=int(float(texto)))).isoformat()
    return None


def conversor(campo):
    """Função que converte os valores de uma coluna (data, número) ou None, se a coluna é de texto."""
    if campo == "data" or campo.startswith("data_"):
        return data_iso
    return numero if eh_numerico(campo) else None


def normalizar(registro):
    item = {}
    for campo, valor in registro.items():
        if campo is None:
            continue
        campo, valor = campo.strip(), (valor or "").strip()
        converter = conversor(campo)
        item[campo] = converter(valor) if converter else valor
    return item


def separador(cabecalho):
    return ";" if cabecalho.count(";") > cabecalho.count(",") else ","


def ler_csv(texto):
    """Linhas do CSV já convertidas. O tipo de cada coluna é decidido uma vez, pelo cabeçalho, e não a cada
    célula: são cerca de 560 mil células, e a leitura ficou bem mais rápida, com o mesmo resultado."""
    texto = texto.lstrip("﻿")
    linhas = csv.reader(io.StringIO(texto), delimiter=separador(texto.split("\n", 1)[0]))
    try:
        cabecalho = next(linhas)
    except StopIteration:
        return []
    colunas = [(campo.strip(), conversor(campo.strip())) for campo in cabecalho]
    n = len(colunas)
    registros = []
    for linha in linhas:
        if not linha:  # linha em branco
            continue
        if len(linha) != n:  # linha curta: o que falta fica vazio; linha comprida: o que sobra é ignorado
            linha = (linha + [""] * n)[:n]
        registros.append({campo: (converter(valor.strip()) if converter else valor.strip())
                          for (campo, converter), valor in zip(colunas, linha)})
    return registros


def colunas_do_csv(texto):
    cabecalho = texto.lstrip("﻿").split("\n", 1)[0]
    return {c.strip() for c in next(csv.reader([cabecalho], delimiter=separador(cabecalho)), [])}


# ---------------------------------------------------------------- planilha Excel

NS_XLSX = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
NS_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
_cache_excel = {}


def localizar_excel():
    if EXCEL:
        caminho = Path(EXCEL)
        return caminho if caminho.is_absolute() else RAIZ / caminho
    candidatos = sorted((RAIZ.parent / "API").glob("*.xlsx"), key=lambda p: p.stat().st_mtime, reverse=True)
    return next((p for p in candidatos if not p.name.startswith("~$")), None)


def coluna(ref):
    n = 0
    for letra in re.match(r"[A-Z]+", ref)[0]:
        n = n * 26 + ord(letra) - 64
    return n - 1


def ler_aba(pacote, compartilhadas, arquivo):
    linhas = []
    for row in ET.fromstring(pacote.read(arquivo)).iter(f"{NS_XLSX}row"):
        valores = {}
        for c in row.findall(f"{NS_XLSX}c"):
            if c.get("t") == "inlineStr":
                valores[coluna(c.get("r"))] = "".join(t.text or "" for t in c.iter(f"{NS_XLSX}t"))
                continue
            v = c.find(f"{NS_XLSX}v")
            if v is not None:
                valores[coluna(c.get("r"))] = compartilhadas[int(v.text)] if c.get("t") == "s" else v.text
        if valores:
            linhas.append([valores.get(i, "") for i in range(max(valores) + 1)])
    if not linhas:
        return []
    cabecalho = linhas[0]
    return [normalizar(dict(zip(cabecalho, l))) for l in linhas[1:]]


def ler_excel(caminho):
    momento = caminho.stat().st_mtime
    if _cache_excel.get("chave") == (caminho, momento):
        return _cache_excel["tabelas"], []
    with zipfile.ZipFile(caminho) as pacote:
        compartilhadas = []
        if "xl/sharedStrings.xml" in pacote.namelist():
            for si in ET.fromstring(pacote.read("xl/sharedStrings.xml")).iter(f"{NS_XLSX}si"):
                compartilhadas.append("".join(t.text or "" for t in si.iter(f"{NS_XLSX}t")))
        destinos = {r.get("Id"): r.get("Target") for r in ET.fromstring(pacote.read("xl/_rels/workbook.xml.rels"))}
        abas = {}
        for aba in ET.fromstring(pacote.read("xl/workbook.xml")).iter(f"{NS_XLSX}sheet"):
            alvo = destinos[aba.get(NS_REL)].lstrip("/")
            abas[aba.get("name").strip().lower()] = alvo if alvo.startswith("xl/") else f"xl/{alvo}"
        tabelas, avisos = {}, []
        for chave, nomes in ABAS_EXCEL.items():
            arquivo = next((abas[n] for n in nomes if n in abas), None)
            if arquivo is None:
                avisos.append(f"{chave}: aba não encontrada na planilha")
            tabelas[chave] = ler_aba(pacote, compartilhadas, arquivo) if arquivo else []
    _cache_excel.update(chave=(caminho, momento), tabelas=tabelas)
    return tabelas, avisos


# ---------------------------------------------------------------- API + cache

def baixar(caminho):
    requisicao = urllib.request.Request(BASE_URL + caminho)
    token = base64.b64encode(f"{USUARIO}:{SENHA}".encode()).decode()
    requisicao.add_header("Authorization", f"Basic {token}")
    # Em 04/11/2026 a API respondeu 500 em 5 das 7 tabelas e, minutos depois, voltou ao normal:
    # vale tentar de novo algumas vezes antes de desistir.
    for tentativa in range(1, TENTATIVAS + 1):
        try:
            with urllib.request.urlopen(requisicao, timeout=120) as resposta:
                # A API manda UTF-8 sem declarar o charset; forçamos para não quebrar acentos.
                return resposta.read().decode("utf-8")
        except urllib.error.HTTPError as erro:
            if erro.code not in INSTAVEL or tentativa == TENTATIVAS:
                raise
        except (urllib.error.URLError, TimeoutError):
            if tentativa == TENTATIVAS:
                raise
        time.sleep(5 * tentativa)


# Colunas de que os cálculos do painel dependem. Se a API deixar de mandar alguma,
# o painel mostraria zeros sem avisar; por isso a cópia nova é recusada.
COLUNAS_ESSENCIAIS = {
    "obras": {"id", "nome", "status_obra"},
    "lancamentos": {"id_lancamento", "id_obra", "numero_parcela", "valor_parcela", "data_vencimento",
                    "indice_item_orcamento"},
    "pagamentos": {"id_lancamento", "id_obra", "numero_parcela", "data_pagamento", "valor_pago", "valor_desconto",
                   "valor_juros_e_multa", "quem_paga", "indice_item_orcamento"},
    "faturamentos": {"id_faturamento", "id_obra", "numero_parcela", "valor_parcela", "data_vencimento"},
    "recebimentos": {"id_faturamento", "id_obra", "numero_parcela", "data_recebimento", "valor_recebido",
                     "valor_desconto", "valor_juros_e_multa"},
    "orcamentos": {"id_obra", "indice", "custo_total_item", "preco_total_item"},
    "medicoes": {"id_obra", "numero_medicao", "indice_item", "medicao_valor"},
    "cronogramas": {"id_obra", "indice", "data_inicio_planejado", "data_fim_planejado",
                    "data_inicio_realizado", "data_fim_realizado"},
}


def ultima_publicacao(agora):
    """Último horário, até agora, em que o Sistema de Gestão já tinha publicado dados novos, conforme o plano."""
    hora, minuto = HORARIO
    if PLANO == "hora":
        marco = agora.replace(minute=minuto, second=0, microsecond=0)
        return marco if marco <= agora else marco - timedelta(hours=1)
    marco = agora.replace(hour=hora, minute=minuto, second=0, microsecond=0)
    passo = timedelta(days=1)
    if PLANO == "semanal":
        marco -= timedelta(days=(agora.weekday() + 1) % 7)  # volta até o domingo
        passo = timedelta(days=7)
    return marco if marco <= agora else marco - passo


def ler_estado():
    try:
        return json.loads(ESTADO.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        # cache baixado antes deste controle existir: vale a data dos arquivos
        arquivos = [CACHE / f"{chave}.csv" for chave in TABELAS]
        return {"baixado_em": min(a.stat().st_mtime for a in arquivos)} if all(a.exists() for a in arquivos) else {}


def baixar_tudo():
    """Baixa todas as tabelas e só troca o cache se todas vierem certas, para o painel
    nunca cruzar tabelas de datas diferentes (ex.: pagamentos novos com lançamentos antigos)."""
    with ThreadPoolExecutor(3) as executor:  # as 7 de uma vez sobrecarregavam a API
        futuros = {chave: executor.submit(baixar, caminho) for chave, caminho in TABELAS.items()}
    textos, erros = {}, []
    for chave, futuro in futuros.items():
        try:
            texto = futuro.result()
        except urllib.error.HTTPError as erro:
            motivo = "instabilidade no servidor do Sistema de Gestão" if erro.code in INSTAVEL else "erro"
            erros.append(f"{chave}: {ERROS_HTTP.get(erro.code, f'{motivo} (HTTP {erro.code})')}")
        except (urllib.error.URLError, TimeoutError, OSError, UnicodeDecodeError) as erro:
            erros.append(f"{chave}: falha de conexão ({erro})")
        else:
            faltando = sorted(COLUNAS_ESSENCIAIS[chave] - colunas_do_csv(texto))
            anterior = CACHE / f"{chave}.csv"
            if faltando:
                erros.append(f"{chave}: a API não mandou as colunas {', '.join(faltando)}")
            elif not texto.strip().count("\n") and anterior.exists() and anterior.stat().st_size > 1000:
                erros.append(f"{chave}: a API mandou a tabela vazia")
            textos[chave] = texto
    if erros:
        return erros
    with TRAVA:  # o download fica fora da trava; só a troca dos arquivos bloqueia a leitura
        CACHE.mkdir(exist_ok=True)
        for chave, texto in textos.items():
            (CACHE / f"{chave}.tmp").write_text(texto, encoding="utf-8")
        for chave in textos:
            os.replace(CACHE / f"{chave}.tmp", CACHE / f"{chave}.csv")
    return []


def vencido(estado):
    return estado.get("baixado_em", 0) < ultima_publicacao(datetime.now()).timestamp()


def precisa_baixar(estado, forcar, pedido):
    if forcar:
        return estado.get("baixado_em", 0) < pedido  # outro pedido pode ter acabado de baixar
    return vencido(estado) and time.time() - estado.get("falha_em", 0) > ESPERA_FALHA


def sincronizar(forcar=False):
    """Baixa os dados de novo se o Sistema de Gestão já publicou uma versão mais nova que o cache.
    Devolve o estado do cache e os avisos para o painel.

    O botão Atualizar (forcar) espera o download terminar. Uma abertura comum do painel não espera
    o download que outro pedido ou a atualização automática já estiver fazendo: mostra a cópia atual."""
    pedido = time.time()
    with TRAVA:
        estado = ler_estado()
    if precisa_baixar(estado, forcar, pedido) and BAIXANDO.acquire(blocking=forcar):
        try:
            with TRAVA:
                estado = ler_estado()
            if precisa_baixar(estado, forcar, pedido):
                print(f"[{datetime.now():%H:%M:%S}] baixando os dados da API")
                agora = time.time()
                erros = baixar_tudo()
                estado = {**estado, "falha_em": agora, "erros": erros} if erros else {"baixado_em": agora}
                with TRAVA:
                    CACHE.mkdir(exist_ok=True)
                    ESTADO.write_text(json.dumps(estado, ensure_ascii=False), encoding="utf-8")
                print(f"[{datetime.now():%H:%M:%S}] " + ("; ".join(erros) if erros else "dados atualizados"))
        finally:
            BAIXANDO.release()
    if estado.get("falha_em", 0) <= estado.get("baixado_em", 0):
        return estado, []
    avisos = list(estado.get("erros", []))
    if "baixado_em" not in estado:
        return estado, avisos
    salva = f"{datetime.fromtimestamp(estado['baixado_em']):%d/%m/%Y às %H:%M}"
    if not vencido(estado):
        # Falhou só uma atualização a mais (botão Atualizar): a cópia salva já é a última publicada.
        avisos.insert(0, f"Não deu para baixar de novo agora, mas os dados na tela, de {salva}, "
                         "já são os mais recentes publicados pelo Sistema de Gestão.")
    else:
        avisos.insert(0, f"Não deu para baixar os dados novos. A tela mostra a cópia de {salva}; "
                         "o painel tenta de novo sozinho a cada 30 minutos.")
    return estado, avisos


def aquecer():
    """Deixa os dados lidos e o JSON pronto antes de alguém abrir o painel: assim o primeiro acesso
    (e o primeiro depois de um download novo) não espera a leitura dos CSVs."""
    try:
        corpo_json(montar_dados())
    except Exception as erro:  # uma falha aqui não pode derrubar o servidor
        print(f"[{datetime.now():%H:%M:%S}] falha ao preparar os dados: {erro}")


def atualizar_sozinho():
    """Mantém o cache em dia mesmo com o painel fechado, para ele abrir sempre com os dados mais novos.
    montar_dados confere se há download a fazer (sincronizar) e relê os CSVs só quando o cache muda."""
    while True:
        aquecer()
        time.sleep(300)


_lidas = {}  # tabelas já lidas do cache e a versão (baixado_em) a que correspondem


def montar_dados(forcar=False):
    if not USUARIO or not SENHA:
        planilha = localizar_excel()
        if planilha and planilha.exists():
            try:
                tabelas, avisos = ler_excel(planilha)
                return {"modo": "excel", "arquivo": planilha.name, "avisos": avisos, "tabelas": tabelas,
                        "atualizado_em": datetime.fromtimestamp(planilha.stat().st_mtime).isoformat(timespec="minutes")}
            except (OSError, zipfile.BadZipFile, ET.ParseError, KeyError) as erro:
                aviso = f"Não foi possível ler a planilha {planilha.name} ({erro}). Mostrando dados de demonstração."
                return {"modo": "demo", "atualizado_em": datetime.now().isoformat(timespec="minutes"),
                        "avisos": [aviso], "tabelas": gerar_demo()}
        return {"modo": "demo", "atualizado_em": datetime.now().isoformat(timespec="minutes"),
                "avisos": [], "tabelas": gerar_demo()}
    if PREVIA:  # a prévia não gasta o limite da API: mostra a cópia que já está em cache/
        with TRAVA:
            estado = ler_estado()
        avisos = []
    else:
        estado, avisos = sincronizar(forcar)
    # Ler os 7 CSVs leva alguns segundos: só relê quando o cache muda (novo download).
    # A leitura fica dentro da trava para não pegar o cache no meio de uma troca.
    with TRAVA:
        versao = ler_estado().get("baixado_em")
        if _lidas.get("versao") != versao or "tabelas" not in _lidas:
            tabelas = {}
            for chave in TABELAS:
                arquivo = CACHE / f"{chave}.csv"
                tabelas[chave] = ler_csv(arquivo.read_text(encoding="utf-8")) if arquivo.exists() else []
            _lidas.update(versao=versao, tabelas=tabelas)
        tabelas = _lidas["tabelas"]
    baixado = estado.get("baixado_em")
    return {
        "modo": "api",
        "atualizado_em": datetime.fromtimestamp(baixado).isoformat(timespec="minutes") if baixado else None,
        "avisos": avisos,
        "tabelas": tabelas,
    }


# ---------------------------------------------------------------- dados de demonstração

OBRAS_DEMO = [
    # inicio = mês relativo ao começo da série (0 = 17 meses atrás); admin = obra por administração
    dict(id=1, nome="Residencial Jardim das Acácias", cliente="Acácias Incorporações", tipo_obra="Residencial",
         inicio=0, meses=14, orcamento=2_400_000, desvio=1.08, admin=False),
    dict(id=2, nome="Clínica Vida Plena", cliente="Dr. Ricardo Menezes", tipo_obra="Comercial",
         inicio=3, meses=15, orcamento=1_650_000, desvio=0.97, admin=True),
    dict(id=3, nome="Galpão Logístico BR-101", cliente="TransNorte Logística", tipo_obra="Industrial",
         inicio=6, meses=16, orcamento=3_800_000, desvio=1.0, admin=False),
    dict(id=4, nome="Casa Alto do Lago", cliente="Família Andrade", tipo_obra="Residencial",
         inicio=9, meses=12, orcamento=950_000, desvio=1.12, admin=True),
    dict(id=5, nome="Reforma Escola Municipal", cliente="Prefeitura Municipal", tipo_obra="Reforma",
         inicio=12, meses=8, orcamento=1_200_000, desvio=0.94, admin=False),
]
CATEGORIAS_DEMO = {
    "Material": (0.38, ["Casa do Construtor", "Cimento Forte S.A.", "Aço Nordeste", "Madeireira Boa Vista", "Elétrica Central"]),
    "Mão de obra": (0.30, ["Folha de pagamento", "Empreiteira Silva & Filhos", "Equipe Hidráulica JR"]),
    "Serviços terceirizados": (0.14, ["Topografia Precisão", "Concreteira Mix", "Impermeabiliza Já"]),
    "Equipamentos": (0.08, ["Locadora Andaimes Sul", "MaqRent Equipamentos"]),
    "Impostos e taxas": (0.05, ["Prefeitura Municipal", "Receita Federal"]),
    "Despesas gerais": (0.05, ["Posto Avenida", "Papelaria Central", "Energia e Água"]),
}
ETAPAS_DEMO = [("Serviços preliminares", .04), ("Fundação", .12), ("Estrutura", .24), ("Alvenaria", .11),
               ("Instalações elétricas", .09), ("Instalações hidráulicas", .08), ("Revestimentos", .14),
               ("Esquadrias", .07), ("Pintura", .07), ("Limpeza e entrega", .04)]
FORMAS_DEMO = ["Boleto", "PIX", "Transferência", "Cartão"]
CONTAS_DEMO = ["Banco do Brasil - CC 1234", "Itaú - CC 5678", "Caixa - CC 9012"]


def somar_meses(dia, n):
    m = dia.month - 1 + n
    return date(dia.year + m // 12, m % 12 + 1, 1)


def gerar_demo():
    rnd = random.Random(7)
    hoje = date.today()
    inicio_serie = somar_meses(hoje.replace(day=1), -17)
    t = {chave: [] for chave in TABELAS}
    id_lanc, id_fat = 1000, 500

    def pago(vencimento, chance_atraso):
        atraso = (hoje - vencimento).days
        return atraso >= 0 and rnd.random() > (chance_atraso if atraso < 60 else 0.02)

    def lancar(obra, centro, categoria, fornecedor, valor, competencia, quem_paga):
        nonlocal id_lanc
        id_lanc += 1
        parcelas = 1 if valor < 15_000 else rnd.choice([1, 2, 3])
        for p in range(1, parcelas + 1):
            vencimento = competencia + timedelta(days=30 * p if parcelas > 1 else rnd.randint(5, 30))
            parcela = round(valor / parcelas, 2)
            comum = dict(id_lancamento=id_lanc, id_obra=obra, centro_de_custo=centro, fornecedor=fornecedor,
                         descricao=f"{categoria} - {fornecedor}", numero_documento=str(rnd.randint(10_000, 99_999)),
                         data_competencia=competencia.isoformat(), conta_bancaria=rnd.choice(CONTAS_DEMO),
                         categoria=categoria, condicao_pagamento="À vista" if parcelas == 1 else f"{parcelas}x",
                         numero_parcela=p, valor_parcela=parcela, data_vencimento=vencimento.isoformat())
            t["lancamentos"].append(comum | dict(valor_total_lancamento=valor, data_lancamento=competencia.isoformat()))
            if pago(vencimento, 0.15):
                dia_pago = min(hoje, vencimento + timedelta(days=rnd.choice([0, 0, 0, 1, 3, 8])))
                juros = round(parcela * 0.02, 2) if dia_pago > vencimento else 0.0
                t["pagamentos"].append(comum | dict(
                    data_pagamento=dia_pago.isoformat(), valor_pago=round(parcela + juros, 2), valor_desconto=0.0,
                    valor_juros_e_multa=juros, grupo="Custos de obra" if obra else "Despesas administrativas",
                    plano_de_conta=categoria, forma_pagamento=rnd.choice(FORMAS_DEMO), quem_paga=quem_paga))

    for ob in OBRAS_DEMO:
        inicio = somar_meses(inicio_serie, ob["inicio"])
        fim = somar_meses(inicio, ob["meses"])
        t["obras"].append(dict(
            id=ob["id"], nome=ob["nome"], status_obra="Finalizada" if fim <= hoje.replace(day=1) else "Em andamento",
            codigo_obra=100 + ob["id"], tipo_obra=ob["tipo_obra"], responsavel_obra="Eng. Ana Souza",
            responsavel_tecnico="Eng. Bruno Lima", area_total=rnd.randint(300, 4000), unidade_area_total="m²",
            cliente=ob["cliente"]))

        for i, (etapa, peso) in enumerate(ETAPAS_DEMO, start=1):
            custo = ob["orcamento"] * peso
            partes = dict(mao_de_obra=custo * .35, material=custo * .50, equipamento=custo * .08, outros=custo * .07)
            item = dict(id_obra=ob["id"], obra=ob["nome"], indice=str(i), etapa_item=etapa, codigo_item=f"E{i:02d}",
                        base="Própria", tipo="Etapa", descricao=etapa, unid="vb", qtde=1, bdi_item=25.0,
                        custo_total_item=round(custo, 2), preco_total_item=round(custo * 1.25, 2))
            for nome, valor in partes.items():
                item[f"custo_total_{nome}"] = round(valor, 2)
                item[f"preco_total_{nome}"] = round(valor * 1.25, 2)
            t["orcamentos"].append(item)

        # cronograma: etapas em sequência ao longo da obra; as que já terminaram têm data realizada
        dia_etapa = inicio
        duracao_total = (fim - inicio).days
        for i, (etapa, peso) in enumerate(ETAPAS_DEMO, start=1):
            fim_etapa = dia_etapa + timedelta(days=max(7, round(duracao_total * peso)))
            realizado = fim_etapa + timedelta(days=rnd.choice([-3, 0, 4, 9]))
            t["cronogramas"].append(dict(
                id_obra=ob["id"], obra=ob["nome"], indice=str(i), etapa_item="Etapa", descricao=etapa,
                data_inicio_planejado=dia_etapa.isoformat(), data_fim_planejado=fim_etapa.isoformat(),
                data_inicio_realizado=dia_etapa.isoformat() if dia_etapa <= hoje else None,
                data_fim_realizado=realizado.isoformat() if realizado < hoje else None))
            dia_etapa = fim_etapa + timedelta(days=1)

        mensal = ob["orcamento"] * ob["desvio"] / ob["meses"]
        for i in range(ob["meses"]):
            mes = somar_meses(inicio, i)
            if mes > hoje:
                break
            ultimo_dia = min(hoje, somar_meses(mes, 1) - timedelta(days=1))
            custo_mes = 0.0
            for categoria, (peso, fornecedores) in CATEGORIAS_DEMO.items():
                n = rnd.randint(1, 3)
                for _ in range(n):
                    valor = round(mensal * peso / n * rnd.uniform(0.6, 1.4), 2)
                    competencia = min(hoje, mes + timedelta(days=rnd.randint(0, 27)))
                    quem = "Cliente" if ob["admin"] and categoria in ("Material", "Mão de obra") and rnd.random() < 0.6 else "Empresa"
                    lancar(ob["id"], ob["nome"], categoria, rnd.choice(fornecedores), valor, competencia, quem)
                    custo_mes += valor

            # faturamento mensal pela medição (obras por administração faturam só a taxa + parte da empresa)
            valor_fat = round(custo_mes * (0.85 if ob["admin"] else 1.3) * rnd.uniform(0.9, 1.1), 2)
            id_fat += 1
            vencimento = ultimo_dia + timedelta(days=30)
            fat = dict(id_faturamento=id_fat, id_obra=ob["id"], centro_de_custo=ob["nome"], cliente=ob["cliente"],
                       descricao=f"Medição {i + 1} - {ob['nome']}", data_competencia=mes.isoformat(),
                       valor_bruto=valor_fat, impostos=round(valor_fat * 0.06, 2), valor_liquido=round(valor_fat * 0.94, 2),
                       numero_parcela=1, valor_parcela=valor_fat, data_vencimento=vencimento.isoformat(),
                       conta_bancaria=CONTAS_DEMO[0], natureza="Medição", condicao_recebimento="30 dias",
                       numero_documento=str(2000 + id_fat))
            t["faturamentos"].append(fat | dict(data_faturamento=ultimo_dia.isoformat(), tipo="Medição", valor=valor_fat))
            if pago(vencimento, 0.25):
                dia = min(hoje, vencimento + timedelta(days=rnd.choice([0, 0, 2, 5, 15])))
                t["recebimentos"].append(fat | dict(data_recebimento=dia.isoformat(), valor_recebido=valor_fat,
                                                    valor_desconto=0.0, valor_juros_e_multa=0.0,
                                                    forma_recebimento=rnd.choice(["Transferência", "PIX", "Boleto"])))
            t["medicoes"].append(dict(id_obra=ob["id"], obra=ob["nome"], data_medicao=ultimo_dia.isoformat(),
                                      numero_medicao=i + 1, status_medicao="Aprovada", indice_item=None,
                                      medicao_quantidade=None, medicao_valor=valor_fat,
                                      medicao_percentual=round(100 / ob["meses"], 2)))

    # despesas do escritório, sem obra vinculada
    for i in range(18):
        mes = somar_meses(inicio_serie, i)
        for categoria, fornecedor, valor in [("Despesas gerais", "Aluguel escritório", 8_500),
                                             ("Mão de obra", "Folha administrativa", 22_000),
                                             ("Despesas gerais", "Contabilidade Exata", 2_800)]:
            lancar(None, "Administração central", categoria, fornecedor,
                   round(valor * rnd.uniform(0.95, 1.05), 2), min(hoje, mes + timedelta(days=4)), "Empresa")
    return t


# ---------------------------------------------------------------- login

ACESSOS = RAIZ / "acessos.json"
COOKIE = "painel_vd"
VALIDADE_LOGIN = 30 * 24 * 3600  # o sócio fica conectado por 30 dias no mesmo aparelho
ITERACOES = 600_000
# A tela de login usa o estilo, as fontes, o logotipo, o script do tema e o da mensagem de erro, que não têm nada de sigiloso.
PUBLICOS = {"/login", "/login.html", "/login.js", "/tema.js", "/estilo.css", "/marca/assinatura-negativa.svg",
            "/vendor/fontes/clash-grotesk-300.woff2", "/vendor/fontes/clash-grotesk-400.woff2",
            "/vendor/fontes/clash-grotesk-500.woff2", "/vendor/fontes/public-sans-variavel.woff2"}
_falhas = {}  # usuário -> horários das tentativas erradas recentes
SAL_FALSO = secrets.token_hex(16)  # para gastar o mesmo tempo quando o usuário não existe


def ler_acessos():
    try:
        return json.loads(ACESSOS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"segredo": secrets.token_hex(32), "usuarios": {}}


def hash_senha(senha, sal):
    return hashlib.pbkdf2_hmac("sha256", senha.encode(), bytes.fromhex(sal), ITERACOES).hex()


def assinar(acessos, usuario, expira):
    # A assinatura inclui o hash da senha: trocar a senha desconecta os aparelhos antigos.
    dados = f"{usuario}|{expira}|{acessos['usuarios'][usuario]['hash']}"
    return hmac.new(bytes.fromhex(acessos["segredo"]), dados.encode(), hashlib.sha256).hexdigest()


def criar_cookie(usuario):
    expira = int(time.time()) + VALIDADE_LOGIN
    return f"{urllib.parse.quote(usuario)}.{expira}.{assinar(ler_acessos(), usuario, expira)}"


def usuario_do_cookie(cabecalho):
    if PREVIA:
        return "previa"
    cookies = http.cookies.SimpleCookie()
    try:
        cookies.load(cabecalho or "")
        nome, expira, assinatura = cookies[COOKIE].value.rsplit(".", 2)
        usuario, expira = urllib.parse.unquote(nome), int(expira)
    except (http.cookies.CookieError, KeyError, ValueError):
        return None
    acessos = ler_acessos()
    if usuario not in acessos["usuarios"] or expira < time.time():
        return None
    return usuario if hmac.compare_digest(assinatura, assinar(acessos, usuario, expira)) else None


def conferir_senha(usuario, senha):
    """Devolve "ok", "erro" ou "bloqueado" (5 erros em 15 minutos travam o usuário por 15 minutos)."""
    agora = time.time()
    for nome, horarios in list(_falhas.items()):  # esquece as tentativas antigas, para a lista não crescer sem fim
        if all(agora - t >= 15 * 60 for t in horarios):
            _falhas.pop(nome, None)
    recentes = [t for t in _falhas.get(usuario, []) if agora - t < 15 * 60]
    if len(recentes) >= 5:
        return "bloqueado"
    dados = ler_acessos()["usuarios"].get(usuario)
    # O hash é calculado mesmo sem o usuário existir: a resposta leva o mesmo tempo nos dois casos,
    # e quem tenta adivinhar não descobre pelo relógio quais nomes de usuário existem.
    calculado = hash_senha(senha, dados["sal"] if dados else SAL_FALSO)
    if dados and hmac.compare_digest(calculado, dados["hash"]):
        _falhas.pop(usuario, None)
        return "ok"
    _falhas[usuario] = recentes + [agora]
    return "erro"


def gerenciar_acessos(argumentos):
    """Linha de comando: --acesso NOME (cria ou troca a senha), --remover-acesso NOME, --acessos (lista)."""
    import getpass
    acessos = ler_acessos()
    if argumentos[0] == "--acessos":
        print("\n".join(sorted(acessos["usuarios"])) or "Nenhum acesso criado.")
        return
    if len(argumentos) < 2 or not argumentos[1].strip():
        sys.exit("Informe o nome do usuário.")
    usuario = argumentos[1].strip().lower()
    if argumentos[0] == "--remover-acesso":
        if acessos["usuarios"].pop(usuario, None) is None:
            sys.exit(f"Não existe acesso para {usuario}.")
        print(f"Acesso de {usuario} removido. Os aparelhos dele são desconectados na hora.")
    else:
        senha = getpass.getpass(f"Senha para {usuario} (mínimo 10 caracteres; não aparece ao digitar): ")
        if len(senha) < 10:
            sys.exit("Senha muito curta: use pelo menos 10 caracteres.")
        if getpass.getpass("Repita a senha: ") != senha:
            sys.exit("As senhas não conferem.")
        sal = secrets.token_hex(16)
        acessos["usuarios"][usuario] = {"sal": sal, "hash": hash_senha(senha, sal)}
        print(f"Acesso de {usuario} salvo. Não precisa reiniciar o painel.")
    ACESSOS.write_text(json.dumps(acessos, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------- portfólio de obras

# O portfólio é lançado pela própria página (não vem do Sistema de Gestão). Aqui fica em dados/portfolio.json;
# no site publicado, no banco D1 do Cloudflare (functions/api/portfolio.js). As duas cópias são separadas.
# Todos os logins leem; só os usuários de PORTFOLIO_EDITORES (no .env, separados por vírgula) alteram.
DADOS = RAIZ / "dados"
PORTFOLIO = DADOS / "portfolio.json"
COPIAS_PORTFOLIO = DADOS / "portfolio-copias"
MANTER_COPIAS = 60
LIMITE_PORTFOLIO = 5_000_000  # bytes
TRAVA_PORTFOLIO = threading.Lock()
EDITORES_PORTFOLIO = {e.lower() for e in re.split(r"[\s,;]+", os.environ.get("PORTFOLIO_EDITORES", "")) if e}


def ler_portfolio():
    for tentativa in range(10):
        try:
            return json.loads(PORTFOLIO.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {"revisao": 0, "conteudo": None, "salvo_em": None, "salvo_por": ""}
        except PermissionError:  # arquivo sendo trocado neste instante (Windows)
            if tentativa == 9:
                raise
            time.sleep(0.2)


def portfolio_para(usuario, desde=None):
    """Portfólio para quem pediu. Com "desde" (a revisão que o navegador já tem), responde só "inalterado"
    quando nada mudou: a página confere novidades a cada 30 segundos e não precisa receber tudo de novo."""
    atual = ler_portfolio()
    quem = {"usuario": usuario, "editor": PREVIA or usuario in EDITORES_PORTFOLIO}
    if desde is not None and atual.get("revisao", 0) == desde:
        return {"revisao": desde, "inalterado": True, **quem}
    return {**atual, **quem}


def gravar_portfolio(usuario, corpo):
    """Grava uma versão nova, se quem salva partiu da versão atual. Devolve (status HTTP, resposta)."""
    if not PREVIA and usuario not in EDITORES_PORTFOLIO:
        return 403, {"erro": "somente_leitura", "mensagem": "Só os editores do portfólio podem alterar."}
    base = corpo.get("revisao_base") if isinstance(corpo, dict) else None
    conteudo = corpo.get("conteudo") if isinstance(corpo, dict) else None
    if (not isinstance(base, int) or isinstance(base, bool) or base < 0
            or not isinstance(conteudo, dict) or not isinstance(conteudo.get("projetos"), list)):
        return 400, {"erro": "formato", "mensagem": "Pedido em formato inválido."}
    with TRAVA_PORTFOLIO:
        atual = ler_portfolio()
        if atual.get("revisao", 0) != base:
            return 409, {"erro": "conflito", "mensagem": "Outra pessoa salvou antes.", "revisao": atual.get("revisao", 0)}
        DADOS.mkdir(exist_ok=True)
        if PORTFOLIO.exists():  # guarda a versão anterior antes de trocar (as 60 mais recentes)
            COPIAS_PORTFOLIO.mkdir(exist_ok=True)
            shutil.copy2(PORTFOLIO, COPIAS_PORTFOLIO / f"portfolio-{atual.get('revisao', 0):06d}.json")
            for antiga in sorted(COPIAS_PORTFOLIO.glob("portfolio-*.json"))[:-MANTER_COPIAS]:
                antiga.unlink()
        novo = {"revisao": base + 1, "conteudo": conteudo, "salvo_por": usuario,
                "salvo_em": datetime.now().astimezone().isoformat(timespec="seconds")}
        trocar_arquivo(PORTFOLIO, json.dumps(novo, ensure_ascii=False))
    print(f"[{datetime.now():%H:%M:%S}] portfólio salvo por {usuario} (revisão {base + 1})")
    return 200, {k: novo[k] for k in ("revisao", "salvo_em", "salvo_por")}


def trocar_arquivo(destino, texto):
    """Grava num arquivo temporário e troca de uma vez: quem lê nunca pega o arquivo pela metade."""
    temporario = destino.with_suffix(".tmp")
    temporario.write_text(texto, encoding="utf-8")
    # No Windows, a troca falha por um instante se outro programa estiver com o arquivo aberto
    # (Google Drive, antivírus, uma leitura do próprio painel): tenta de novo antes de desistir.
    for tentativa in range(10):
        try:
            os.replace(temporario, destino)
            return
        except PermissionError:
            if tentativa == 9:
                raise
            time.sleep(0.2)


# ---------------------------------------------------------------- perfil de cada pessoa

# Apelido e foto de quem entra (o tema claro ou escuro fica em cada aparelho). Aqui ficam em dados/perfis.json,
# um por login; no site publicado, no banco D1 (functions/api/perfil.js). Cada um lê e grava só o próprio.
# O apelido inicial é o nome do login em PAINEL_NOMES (no .env), ex.: PAINEL_NOMES=usuario=Nome de Exemplo
PERFIS = DADOS / "perfis.json"
LIMITE_FOTO = 400_000  # caracteres; o navegador reduz a foto antes de mandar (fica perto de 30 KB)
TRAVA_PERFIS = threading.Lock()
NOMES = {usuario.strip().lower(): nome.strip()[:60]
         for usuario, _, nome in (par.partition("=") for par in re.split(r"[;\n]+", os.environ.get("PAINEL_NOMES", "")))
         if usuario.strip() and nome.strip()}


def ler_perfis():
    for tentativa in range(10):
        try:
            perfis = json.loads(PERFIS.read_text(encoding="utf-8"))
            return perfis if isinstance(perfis, dict) else {}
        except FileNotFoundError:
            return {}
        except PermissionError:  # arquivo sendo trocado neste instante (Windows)
            if tentativa == 9:
                raise
            time.sleep(0.2)


def perfil_para(usuario):
    salvo = ler_perfis().get(usuario) or {}
    return {"usuario": usuario, "editor": PREVIA or usuario in EDITORES_PORTFOLIO,
            "nome": "Prévia" if PREVIA else NOMES.get(usuario, ""),
            "conteudo": salvo.get("conteudo"), "salvo_em": salvo.get("salvo_em")}


def perfil_valido(conteudo):
    """Só apelido (texto curto) e foto (imagem em data:, já reduzida pelo navegador)."""
    if not isinstance(conteudo, dict) or set(conteudo) - {"apelido", "foto"}:
        return False
    apelido, foto = conteudo.get("apelido", ""), conteudo.get("foto", "")
    return (isinstance(apelido, str) and len(apelido) <= 40 and isinstance(foto, str) and len(foto) <= LIMITE_FOTO
            and (not foto or re.fullmatch(r"data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}", foto) is not None))


def gravar_perfil(usuario, corpo):
    conteudo = corpo.get("conteudo") if isinstance(corpo, dict) else None
    if not perfil_valido(conteudo):
        return 400, {"erro": "formato", "mensagem": "Pedido em formato inválido."}
    salvo_em = datetime.now().astimezone().isoformat(timespec="seconds")
    with TRAVA_PERFIS:
        perfis = ler_perfis()
        perfis[usuario] = {"conteudo": conteudo, "salvo_em": salvo_em}
        DADOS.mkdir(exist_ok=True)
        trocar_arquivo(PERFIS, json.dumps(perfis, ensure_ascii=False))
    return 200, {"salvo_em": salvo_em}


# ---------------------------------------------------------------- HTTP

_corpo = {}  # último JSON entregue, pronto e comprimido (são ~16 MB que viram ~1 MB)
TRAVA_CORPO = threading.Lock()  # dois pedidos ao mesmo tempo não montam os 16 MB duas vezes


def corpo_json(objeto):
    """JSON do painel, puro e em gzip. Reaproveita o anterior enquanto os dados forem os mesmos."""
    chave = (objeto.get("modo"), objeto.get("atualizado_em"), tuple(objeto.get("avisos", [])), id(objeto.get("tabelas")))
    guardado = _corpo.get("valor")
    if guardado and guardado[0] == chave:
        return guardado[1], guardado[2]
    with TRAVA_CORPO:
        guardado = _corpo.get("valor")  # outro pedido pode ter acabado de montar
        if guardado and guardado[0] == chave:
            return guardado[1], guardado[2]
        bruto = json.dumps(objeto, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        comprimido = gzip.compress(bruto, 6)
        _corpo["valor"] = (chave, bruto, comprimido)  # uma atribuição só: nunca fica pela metade entre threads
    return bruto, comprimido


def politica_do_site():
    """A Content-Security-Policy do site publicado, lida do próprio estatico/_headers: o painel local e a prévia
    rodam com a mesma regra do site, e o que ela bloquear aparece aqui antes de ser publicado.

    Com ela o navegador só aceita scripts, fontes, imagens e pedidos do próprio painel:
    - script-src 'self': nenhum script de outro site nem embutido na página (por isso os scripts ficam em
      arquivos .js; uma biblioteca nova tem de ser guardada em public/vendor/);
    - style-src com 'unsafe-inline': os gráficos e as barras usam estilos escritos na própria página;
    - frame-src e frame-ancestors 'self': o portfólio mostra uma página do painel num quadro, e outros sites
      não podem embutir o painel."""
    try:
        for linha in (RAIZ / "estatico" / "_headers").read_text(encoding="utf-8").splitlines():
            nome, _, valor = linha.strip().partition(":")
            if nome.strip().lower() == "content-security-policy" and valor.strip():
                return valor.strip()
    except OSError:
        pass
    return ""


POLITICA = politica_do_site()


class Painel(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".woff2": "font/woff2"}
    arquivo = False  # True quando a resposta é um arquivo da pasta public/ (página, script, estilo, fonte)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(PUBLICO), **kwargs)

    def end_headers(self):
        # Vale para toda resposta. O X-Frame-Options fica em SAMEORIGIN (e não DENY) porque o portfólio
        # mostra uma página do próprio painel dentro de um quadro.
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")
        if POLITICA:
            self.send_header("Content-Security-Policy", POLITICA)
        if self.arquivo:
            # O navegador confere a cada visita se o arquivo mudou (resposta 304 quando não mudou). Sem isto,
            # ele podia mostrar um app.js antigo logo depois de uma alteração, justamente na hora de conferir.
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def list_directory(self, path):  # pasta sem index.html: não mostra a lista de arquivos
        self.send_error(404)

    def endereco_estranho(self):
        """Na prévia não há login, então só vale o pedido feito pelo endereço deste computador. Isso barra uma
        página de outro site que aponte um domínio dela para 127.0.0.1 para ler o painel (DNS rebinding).
        No modo normal quem protege é o login, e o rede privada chega com outro nome de endereço."""
        if not PREVIA:
            return False
        return (self.headers.get("Host") or "").strip().lower() not in (f"127.0.0.1:{PORTA}", f"localhost:{PORTA}")

    def revisao_pedida(self):
        """Valor de ?desde= no endereço (a revisão do portfólio que o navegador já tem), ou None."""
        valor = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("desde", [""])[0]
        return int(valor) if valor.isascii() and valor.isdigit() and len(valor) <= 12 else None

    def do_GET(self):
        self.arquivo = False
        if self.endereco_estranho():
            return self.send_error(403)
        caminho = self.path.split("?")[0]
        if caminho == "/sair":
            return self.redirecionar("/login", f"{COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax")
        usuario = usuario_do_cookie(self.headers.get("Cookie"))
        if caminho not in PUBLICOS and not usuario:
            return self.negar(caminho)
        if caminho == "/login":
            self.path = "/login.html"
        if caminho == "/api/dados":
            return self.responder_json(montar_dados())
        if caminho == "/api/portfolio":
            return self.responder(200, portfolio_para(usuario, self.revisao_pedida()))
        if caminho == "/api/perfil":
            return self.responder(200, perfil_para(usuario))
        self.arquivo = True
        super().do_GET()

    def do_PUT(self):
        self.arquivo = False
        try:
            tamanho = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            tamanho = -1
        if not 0 < tamanho <= LIMITE_PORTFOLIO:
            self.close_connection = True
            return self.responder(413 if tamanho > 0 else 400, {"erro": "tamanho", "mensagem": "Pedido vazio ou grande demais."})
        # O corpo é lido antes de qualquer resposta: no Windows, responder deixando dados sem ler
        # pode cortar a conexão, e o navegador não recebe nem a resposta de erro.
        bruto = self.rfile.read(tamanho)
        if self.endereco_estranho():
            return self.send_error(403)
        caminho = self.path.split("?")[0]
        usuario = usuario_do_cookie(self.headers.get("Cookie"))
        if not usuario:
            return self.negar(caminho)
        if caminho not in ("/api/portfolio", "/api/perfil"):
            return self.send_error(404)
        # Cabeçalho próprio: um formulário de outro site não consegue enviá-lo (proteção contra CSRF).
        if self.headers.get("X-Painel") != "1":
            return self.responder(403, {"erro": "origem", "mensagem": "Pedido recusado."})
        try:
            corpo = json.loads(bruto.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return self.responder(400, {"erro": "formato", "mensagem": "Pedido em formato inválido."})
        o_que = "perfil" if caminho == "/api/perfil" else "portfólio"
        try:
            self.responder(*(gravar_perfil if o_que == "perfil" else gravar_portfolio)(usuario, corpo))
        except OSError as erro:  # disco cheio, arquivo travado por muito tempo...
            print(f"[{datetime.now():%H:%M:%S}] falha ao salvar o {o_que}: {erro}")
            self.responder(500, {"erro": "falha", "mensagem": f"Falha ao gravar o arquivo do {o_que}. Tente de novo."})

    def do_POST(self):
        self.arquivo = False
        if self.endereco_estranho():
            return self.send_error(403)
        caminho = self.path.split("?")[0]
        if caminho == "/login":
            return self.entrar()
        if not usuario_do_cookie(self.headers.get("Cookie")):
            return self.negar(caminho)
        if caminho == "/api/atualizar":
            return self.responder_json(montar_dados(forcar=True))
        self.send_error(404)

    def do_HEAD(self):  # a versão da classe base não passaria pelo login
        self.send_error(405)

    def entrar(self):
        try:
            tamanho = min(int(self.headers.get("Content-Length") or 0), 4096)
        except ValueError:
            tamanho = 0
        campos = urllib.parse.parse_qs(self.rfile.read(tamanho).decode("utf-8", "replace"))
        usuario = campos.get("usuario", [""])[0].strip().lower()[:80]
        resultado = conferir_senha(usuario, campos.get("senha", [""])[0])
        print(f"[{datetime.now():%d/%m %H:%M:%S}] login de {usuario!r}: {resultado}")
        if resultado == "ok":
            cookie = f"{COOKIE}={criar_cookie(usuario)}; Max-Age={VALIDADE_LOGIN}; Path=/; HttpOnly; SameSite=Lax"
            return self.redirecionar("/", cookie)
        self.redirecionar(f"/login?erro={resultado}")

    def negar(self, caminho):
        if caminho.startswith("/api/"):
            corpo = b'{"erro": "login"}'
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(corpo)))
            self.end_headers()
            return self.wfile.write(corpo)
        self.redirecionar("/login")

    def redirecionar(self, destino, cookie=None):
        self.send_response(303)
        self.send_header("Location", destino)
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def responder(self, status, objeto):
        """JSON pequeno, sem o cache do corpo_json (que é só para os dados do painel)."""
        corpo = json.dumps(objeto, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(corpo)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(corpo)

    def responder_json(self, objeto):
        bruto, comprimido = corpo_json(objeto)
        usar_gzip = "gzip" in self.headers.get("Accept-Encoding", "")
        corpo = comprimido if usar_gzip else bruto
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if usar_gzip:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(corpo)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(corpo)

    def log_message(self, formato, *args):
        if not self.path.startswith("/api/"):
            return
        print(f"[{datetime.now():%H:%M:%S}] {self.command} {self.path}")


class Servidor(ThreadingHTTPServer):
    # No Windows, reaproveitar o endereço deixaria dois servidores na mesma porta.
    allow_reuse_address = os.name != "nt"

    def handle_error(self, request, client_address):
        # O navegador fecha conexões no meio (ao trocar de página ou recarregar): não é erro do painel
        # e só encheria a tela e o servidor.log. Os outros erros continuam aparecendo.
        if not isinstance(sys.exc_info()[1], ConnectionError):
            super().handle_error(request, client_address)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] in ("--acesso", "--remover-acesso", "--acessos"):
        gerenciar_acessos(sys.argv[1:])
        sys.exit(0)
    if sys.stdout is None:  # pythonw (início automático com o Windows): sem janela, registra num arquivo
        CACHE.mkdir(exist_ok=True)
        sys.stdout = sys.stderr = open(CACHE / "servidor.log", "a", encoding="utf-8", buffering=1)
    endereco = f"http://127.0.0.1:{PORTA}"
    try:
        # 127.0.0.1: de fora, só pelo rede privada (tailscale serve), nunca direto pela rede.
        servidor = Servidor(("127.0.0.1", PORTA), Painel)
    except OSError:
        print(f"A porta {PORTA} já está em uso: o painel provavelmente já está rodando em {endereco}.")
        if "--abrir" in sys.argv:
            webbrowser.open(endereco)
        sys.exit(0)
    planilha = localizar_excel()
    if PREVIA:
        modo = "PRÉVIA sem login (dados da última cópia em cache/, sem baixar da API)"
        threading.Thread(target=aquecer, daemon=True).start()
    elif USUARIO and SENHA:
        modo = f"API do Sistema de Gestão (plano {PLANO}, busca às {HORARIO[0]:02d}:{HORARIO[1]:02d})"
        threading.Thread(target=atualizar_sozinho, daemon=True).start()
    elif planilha and planilha.exists():
        modo = f"planilha Excel ({planilha.name})"
        threading.Thread(target=aquecer, daemon=True).start()
    else:
        modo = "DEMONSTRAÇÃO (configure o .env para usar dados reais)"
    print(f"[{datetime.now():%d/%m/%Y %H:%M:%S}] Painel financeiro em {endereco}  —  modo: {modo}")
    if not PREVIA and not ler_acessos()["usuarios"]:
        print("ATENÇÃO: nenhum acesso criado. Rode criar-acesso.bat para poder entrar no painel.")
    print("Para encerrar, feche esta janela ou pressione Ctrl+C.")
    if "--abrir" in sys.argv:
        threading.Timer(1, webbrowser.open, [endereco]).start()
    servidor.serve_forever()
