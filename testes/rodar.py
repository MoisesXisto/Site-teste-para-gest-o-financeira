"""Roda todos os testes do painel, numa cópia temporária (nunca no painel de verdade).

Uso, na pasta dashboard:   python testes/rodar.py            (tudo)
                           python testes/rodar.py funcional  (só um grupo: funcional, site ou funcao)

Grupos:
- funcional: servidor local na prévia e com login, as 6 páginas, o resultado da empresa, o portfólio (dois
  resumos), exportações, o botão Voltar, o tema escuro, o perfil (apelido e foto), os cabeçalhos de segurança e a
  Content-Security-Policy (funcional.py);
- site: o site publicado gerado pelo gerar_site.py, com senha, criptografia, _headers, portfólio cifrado,
  troca de senha, site sem a função e cópia em arquivo único (site_publicado.py);
- funcao: as funções do Cloudflare (functions/api/portfolio.js e perfil.js), com banco e tokens de teste
  (funcao.test.mjs e perfil.test.mjs).

A cópia vai para uma pasta temporária, sem .env, acessos.json, cache/ nem dados/: os testes usam os dados de
demonstração, não gastam o limite da API do Sistema de Gestão e não gravam no portfólio de verdade.

Precisa de: Playwright para Python e o Edge (funcional e site); o pacote cryptography (site; se faltar, é
instalado numa pasta temporária); o Node (funcao; ele aparece no PowerShell, não no Git Bash).
Para conferir os valores com os dados reais antes e depois de uma mudança, use o numeros.py.
"""
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

AQUI = Path(__file__).resolve().parent
RAIZ = AQUI.parent
CRYPTOGRAPHY = "cryptography==50.0.2"  # a mesma versão do workflow de publicação


def copiar(destino):
    destino.mkdir(parents=True)
    for nome in ("public", "estatico", "functions"):
        shutil.copytree(RAIZ / nome, destino / nome)
    for nome in ("servidor.py", "gerar_site.py"):
        shutil.copy2(RAIZ / nome, destino / nome)
    return destino


def rodar(grupo, comando):
    print(f"\n=== {grupo}", flush=True)
    return subprocess.run([str(c) for c in comando]).returncode


def pasta_do_cryptography(temporaria):
    """'' se o pacote já está instalado; senão instala numa pasta temporária e devolve o caminho (None se não deu)."""
    if subprocess.run([sys.executable, "-c", "import cryptography"], capture_output=True).returncode == 0:
        return ""
    pasta = temporaria / "pacotes"
    instalou = subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--target", str(pasta), CRYPTOGRAPHY]).returncode == 0
    return str(pasta) if instalou else None


def achar_node():
    return shutil.which("node") or next((str(p) for p in [Path(r"C:\Program Files\nodejs\node.exe")] if p.exists()), None)


def main():
    pedidos = [a for a in sys.argv[1:] if not a.startswith("-")] or ["funcional", "site", "funcao"]
    desconhecidos = [p for p in pedidos if p not in ("funcional", "site", "funcao")]
    if desconhecidos:
        sys.exit(f"Grupo desconhecido: {', '.join(desconhecidos)}. Use funcional, site ou funcao.")
    temporaria = Path(tempfile.mkdtemp(prefix="painel-vd-testes-"))
    resultado = {}
    try:
        if "funcional" in pedidos:
            resultado["funcional"] = rodar("funcional", [sys.executable, AQUI / "funcional.py", copiar(temporaria / "funcional" / "dashboard")])
        if "site" in pedidos:
            pacotes = pasta_do_cryptography(temporaria)
            if pacotes is None:
                print("\n=== site: PULADO (não foi possível instalar o pacote cryptography; rode: pip install cryptography)")
                resultado["site"] = None
            else:
                resultado["site"] = rodar("site", [sys.executable, AQUI / "site_publicado.py", copiar(temporaria / "site" / "dashboard"), pacotes])
        if "funcao" in pedidos:
            node = achar_node()
            if not node:
                print("\n=== funcao: PULADO (o Node não foi encontrado; rode pelo PowerShell)")
                resultado["funcao"] = None
            else:
                codigos = [rodar("funcao", [node, "--no-warnings", AQUI / f"{teste}.test.mjs", RAIZ / "functions" / "api" / f"{funcao}.js"])
                           for teste, funcao in (("funcao", "portfolio"), ("perfil", "perfil"))]
                resultado["funcao"] = max(codigos)
    finally:
        shutil.rmtree(temporaria, ignore_errors=True)
    print("\n=== Resumo")
    for grupo, codigo in resultado.items():
        print(f"  {grupo:10s} {'pulado' if codigo is None else 'passou' if codigo == 0 else 'FALHOU'}")
    sys.exit(1 if any(codigo not in (0, None) for codigo in resultado.values()) else 0)


if __name__ == "__main__":
    main()
