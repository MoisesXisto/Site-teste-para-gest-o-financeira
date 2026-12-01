"""Gera a versão publicada do painel (pasta site/) para o Cloudflare Pages.

- O site publicado não tem servidor: os dados vão num único arquivo, dados.bin, criptografado
  com AES-256-GCM. A chave sai da senha do painel (PAINEL_SENHA) por PBKDF2, e o navegador só
  abre os dados depois que o sócio digita a senha (estatico/estatico.js).
- Quem pode abrir o endereço é controlado antes, pelo Cloudflare Access (lista de e-mails).
- Usa o mesmo caminho de dados do servidor local (API > planilha > demonstração).

Uso: python gerar_site.py [--exigir-api] [--arquivo-unico]   (com PAINEL_SENHA no ambiente ou no .env)
     --exigir-api: baixa tudo de novo da API e falha se algo der errado, para a publicação
     automática nunca trocar o site por dados de demonstração ou por uma cópia incompleta.
     --arquivo-unico: também gera um único .html com tudo dentro (dados criptografados), que
     abre com dois cliques, sem internet. Serve para mandar uma cópia fixa do dia a alguém.

Precisa do pacote cryptography (pip install cryptography); o servidor local não precisa.
"""
import base64
import gzip
import hashlib
import json
import os
import shutil
import struct
import sys
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import servidor

RAIZ = Path(__file__).resolve().parent
SITE = RAIZ / "site"
ESTATICO = RAIZ / "estatico"
MAGICO = b"VDP1"
ITERACOES = 600_000
# O mesmo sal em todas as publicações: a chave lembrada no aparelho continua valendo depois
# da atualização diária. Trocar a senha obriga todos a digitá-la de novo.
SAL = b"portfolio-demo-v1"


def criptografar(dados, senha):
    """Formato do dados.bin: VDP1 | iterações (4 bytes) | sal (16) | nonce (12) | dados cifrados."""
    comprimido = gzip.compress(json.dumps(dados, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0)
    chave = hashlib.pbkdf2_hmac("sha256", senha.encode(), SAL, ITERACOES)
    nonce = os.urandom(12)
    cabecalho = MAGICO + struct.pack(">I", ITERACOES) + SAL + nonce
    return cabecalho + AESGCM(chave).encrypt(nonce, comprimido, cabecalho)


def trocar(texto, antes, depois):
    if antes not in texto:
        sys.exit(f"Não encontrei {antes!r} no index.html: ajuste o gerar_site.py.")
    return texto.replace(antes, depois)


def embutir_script(codigo):
    if "</script" in codigo:
        sys.exit("Um dos scripts tem '</script': não dá para colocá-lo dentro do HTML.")
    return f"<script>{codigo}</script>"


def gerar_arquivo_unico(dados_bin, atualizado_em):
    """Junta página, estilos, scripts e dados num só .html, ao lado desta pasta."""
    html = (SITE / "index.html").read_text(encoding="utf-8")
    html = trocar(html, '<link rel="stylesheet" href="estilo.css">',
                  f"<style>{(SITE / 'estilo.css').read_text(encoding='utf-8')}</style>")
    html = trocar(html, 'href="/cdn-cgi/access/logout"', 'href="#"')
    dados = f'window.DADOS_EMBUTIDOS = "{base64.b64encode(dados_bin).decode()}";'
    for nome in ("tema.js", "vendor/echarts.min.js", "estatico.js", "app.js"):
        codigo = (SITE / nome).read_text(encoding="utf-8")
        if nome == "estatico.js":
            codigo = dados + "\n" + codigo
        html = trocar(html, f'<script src="{nome}"></script>', embutir_script(codigo))
    # Fontes e logotipo também vão dentro do arquivo, para abrir sem internet e sem a pasta do site.
    for arquivo in [*sorted((SITE / "vendor" / "fontes").glob("*.woff2")), SITE / "marca" / "assinatura-negativa.svg"]:
        caminho = arquivo.relative_to(SITE).as_posix()
        if caminho not in html:
            sys.exit(f"Não encontrei {caminho!r} no painel: ajuste o gerar_site.py.")
        tipo = "font/woff2" if arquivo.suffix == ".woff2" else "image/svg+xml"
        html = html.replace(caminho, f"data:{tipo};base64,{base64.b64encode(arquivo.read_bytes()).decode()}")
    dia = (atualizado_em or "")[:10].split("-")
    destino = RAIZ / f"Painel-Demo-{'-'.join(reversed(dia)) if len(dia) == 3 else 'copia'}.html"
    destino.write_text(html, encoding="utf-8")
    return destino


def avisar_github(publicar):
    """Diz ao GitHub Actions se a etapa seguinte deve publicar o site (fora do Actions, não faz nada)."""
    saida = os.environ.get("GITHUB_OUTPUT")
    if saida:
        with open(saida, "a", encoding="utf-8") as arquivo:
            arquivo.write(f"publicar={'true' if publicar else 'false'}\n")


def main():
    senha = os.environ.get("PAINEL_SENHA", "")
    if len(senha) < 10:
        sys.exit("Defina PAINEL_SENHA com pelo menos 10 caracteres.")
    exigir_api = "--exigir-api" in sys.argv
    dados = servidor.montar_dados(forcar=exigir_api)
    if exigir_api and (dados["modo"] != "api" or dados["avisos"]):
        erros = [a for a in dados["avisos"] if a.split(":", 1)[0] in servidor.TABELAS]  # "pagamentos: ..."
        if dados["modo"] == "api" and erros and all(servidor.ERROS_HTTP[429] in a for a in erros):
            # Os horários de reforço (06h, 12h, 17h) podem esbarrar no limite do plano. Não é erro:
            # o site só continua com a publicação anterior.
            print("::notice::Limite de requisições do plano atingido; o site continua com a publicação anterior.")
            return avisar_github(False)
        problemas = "; ".join(dados["avisos"]) or f"fonte de dados: {dados['modo']} (faltam API_USUARIO e API_SENHA?)"
        sys.exit(f"Os dados da API não vieram completos, então o site não foi gerado: {problemas}")

    if SITE.exists():
        shutil.rmtree(SITE)
    shutil.copytree(servidor.PUBLICO, SITE, ignore=shutil.ignore_patterns("login.html", "login.js"))
    for arquivo in ESTATICO.iterdir():
        shutil.copy2(arquivo, SITE / arquivo.name)
    pagina = SITE / "index.html"
    html = pagina.read_text(encoding="utf-8")
    html = trocar(html, '<script src="app.js">', '<script src="estatico.js"></script>\n  <script src="app.js">')
    # "Sair" também encerra a sessão do Cloudflare Access (o estatico.js esquece a chave salva).
    html = trocar(html, 'href="/sair"', 'href="/cdn-cgi/access/logout"')
    pagina.write_text(html, encoding="utf-8")
    dados_bin = criptografar(dados, senha)
    (SITE / "dados.bin").write_bytes(dados_bin)

    linhas = sum(len(t) for t in dados["tabelas"].values())
    print(f"Site gerado em {SITE} — fonte: {dados['modo']}, {linhas} linhas, dados.bin com {len(dados_bin) / 1e6:.1f} MB")
    avisar_github(True)
    if "--arquivo-unico" in sys.argv:
        destino = gerar_arquivo_unico(dados_bin, dados.get("atualizado_em"))
        print(f"Arquivo único em {destino} ({destino.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
