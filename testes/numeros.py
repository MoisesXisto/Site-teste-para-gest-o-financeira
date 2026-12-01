"""Grava num arquivo os números que o painel mostra em todas as páginas, com os dados reais já baixados.

Serve para conferir que uma mudança no código não mexeu em nenhum valor:
  1. antes de mexer:   python numeros.py antes.json
  2. depois de mexer:  python numeros.py depois.json --comparar antes.json

Não toca no painel de verdade nem na API: copia o painel e a pasta cache/ para uma pasta temporária e abre a
cópia no modo prévia (sem login, sem baixar nada). Grave os arquivos .json fora da pasta do projeto: eles
têm os valores da empresa. Precisa do Playwright para Python e do Edge.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

RAIZ = Path(__file__).resolve().parent.parent
PORTA = 8072
PAGINAS = ["geral", "movimento", "custos", "obras", "abertas", "portfolio"]


def esperar_porta(porta, segundos=30):
    fim = time.time() + segundos
    while time.time() < fim:
        with socket.socket() as s:
            s.settimeout(0.5)
            if s.connect_ex(("127.0.0.1", porta)) == 0:
                return
        time.sleep(0.3)
    raise SystemExit(f"o servidor não abriu a porta {porta}")


def capturar(copia):
    # Usuário e senha de mentira só fazem o servidor escolher a fonte "API": na prévia ele usa o cache e não baixa nada.
    ambiente = {**os.environ, "API_USUARIO": "teste", "API_SENHA": "teste", "PORTA_PREVIA": str(PORTA), "PYTHONIOENCODING": "utf-8"}
    servidor = subprocess.Popen([sys.executable, "servidor.py", "--previa"], cwd=copia, env=ambiente,
                                stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    resultado = {"paginas": {}, "erros": []}
    try:
        esperar_porta(PORTA)
        with sync_playwright() as p:
            navegador = p.chromium.launch(channel="msedge", headless=True)
            pagina = navegador.new_page(viewport={"width": 1440, "height": 900})
            pagina.on("console", lambda m: resultado["erros"].append(f"console: {m.text}") if m.type == "error" else None)
            pagina.on("pageerror", lambda e: resultado["erros"].append(f"erro: {e}"))
            pagina.goto(f"http://127.0.0.1:{PORTA}/#geral")
            pagina.wait_for_selector(".kpi", timeout=90000)
            pagina.click("#btnOlho")  # mostra os valores
            pagina.wait_for_timeout(300)
            for nome in PAGINAS:
                if nome == "portfolio":
                    pagina.evaluate("() => { port.modo = 'api'; estado.pagina = 'portfolio'; render(); }")
                    pagina.wait_for_selector("#pQuadro", timeout=30000)
                else:
                    pagina.evaluate("(n) => { estado.pagina = n; render(); }", nome)
                pagina.wait_for_timeout(700)
                resultado["paginas"][nome] = pagina.evaluate("""() => {
                    const texto = e => e.innerText.replace(/\\s+/g, ' ').trim();
                    return {
                        titulo: document.getElementById('titulo').textContent,
                        indicadores: [...document.querySelectorAll('.kpi')].map(texto),
                        totais: [...document.querySelectorAll('tfoot')].map(texto),
                        contagens: [...document.querySelectorAll('.contagem')].map(e => e.textContent.trim()),
                        primeirasLinhas: [...document.querySelectorAll('tbody')].map(e => texto(e.querySelector('tr') || e)),
                        orcamento: [...document.querySelectorAll('.orc-texto')].map(texto),
                        notas: [...document.querySelectorAll('.nota-grafico, .cartao .sub')].map(texto),
                        graficos: document.querySelectorAll('.grafico canvas').length,
                        erroNaTela: document.querySelector('#conteudo .erro')?.innerText || '',
                    };
                }""")
            resultado["sino"] = pagina.evaluate("() => document.getElementById('painelAvisos').innerText.replace(/\\s+/g, ' ').trim()")
            navegador.close()
    finally:
        servidor.terminate()
        try:
            servidor.wait(timeout=10)
        except subprocess.TimeoutExpired:
            servidor.kill()
    return resultado


def comparar(antes, depois):
    diferencas = 0
    for nome in sorted(set(antes["paginas"]) | set(depois["paginas"])):
        a, d = antes["paginas"].get(nome, {}), depois["paginas"].get(nome, {})
        for campo in sorted(set(a) | set(d)):
            if a.get(campo) != d.get(campo):
                diferencas += 1
                print(f"DIFERENTE em {nome} ({campo}):\n   antes:  {str(a.get(campo))[:400]}\n   depois: {str(d.get(campo))[:400]}")
    if antes.get("sino") != depois.get("sino"):
        diferencas += 1
        print(f"DIFERENTE no sino:\n   antes:  {antes.get('sino')}\n   depois: {depois.get('sino')}")
    itens = sum(len(v) if isinstance(v, list) else 1 for p in depois["paginas"].values() for v in p.values())
    print(f"{itens} itens comparados em {len(depois['paginas'])} páginas, mais o sino: {diferencas} diferenças")
    return diferencas


def main():
    args = [a for a in sys.argv[1:] if a != "--comparar"]
    if not args or len(args) > 2:
        sys.exit(__doc__)
    saida = Path(args[0]).resolve()
    if not list((RAIZ / "cache").glob("*.csv")):
        sys.exit("Não há dados em cache/: abra o painel uma vez para baixar os dados.")
    temporaria = Path(tempfile.mkdtemp(prefix="painel-vd-numeros-"))
    try:
        copia = temporaria / "dashboard"
        copia.mkdir()
        for nome in ("public", "estatico"):
            shutil.copytree(RAIZ / nome, copia / nome)
        shutil.copy2(RAIZ / "servidor.py", copia / "servidor.py")
        (copia / "cache").mkdir()
        for arquivo in [*(RAIZ / "cache").glob("*.csv"), RAIZ / "cache" / "estado.json"]:
            if arquivo.exists():
                shutil.copy2(arquivo, copia / "cache" / arquivo.name)
        resultado = capturar(copia)
    finally:
        shutil.rmtree(temporaria, ignore_errors=True)  # a cópia tem os dados da empresa: não fica para trás
    saida.write_text(json.dumps(resultado, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{saida.name}: {len(resultado['paginas'])} páginas, {len(resultado['erros'])} erros no navegador")
    for erro in resultado["erros"][:10]:
        print("  ", erro[:300])
    falhou = bool(resultado["erros"]) or any(p["erroNaTela"] for p in resultado["paginas"].values())
    if "--comparar" in sys.argv and len(args) == 2:
        falhou = bool(comparar(json.loads(Path(args[1]).read_text(encoding="utf-8")), resultado)) or falhou
    sys.exit(1 if falhou else 0)


if __name__ == "__main__":
    main()
