# Dashboard de Gestão Financeira

Aplicação demonstrativa para visualizar indicadores financeiros e operacionais, com interface web, gráficos, filtros e API local. Os nomes e exemplos foram generalizados. Nenhum dado real de empresa acompanha este repositório.

## Estrutura
- `servidor.py`: servidor local e camada de dados.
- `gerar_site.py`: geração dos arquivos estáticos.
- `public/`: interface web, estilos e bibliotecas de terceiros.
- `functions/api/`: endpoints serverless de perfil e portfólio.
- `testes/`: testes automatizados.

## Execução
Requer Python 3.11 ou superior. Copie `.env.example` para `.env`, configure o que for necessário e execute:

```bash
python servidor.py
```

A interface local será servida em `http://127.0.0.1:8050`.

## Segurança
Este repositório não contém `.env`, credenciais, tokens, planilhas, cache, logs, banco de dados, arquivos criptografados, histórico Git ou documentos internos. Configure segredos somente no ambiente local ou no gerenciador de segredos da plataforma.

Para habilitar a integração externa, configure `API_BASE_URL`, `API_USUARIO` e `API_SENHA`. Sem essas variáveis e sem uma planilha de dados, o painel utiliza dados demonstrativos.

Para implantação das funções serverless, configure `ACCESS_EQUIPE`, `ACCESS_AUD` e os bindings necessários descritos nos comentários dos arquivos em `functions/api/`.

> Versão sanitizada para demonstração técnica. Integrações externas e implantação em produção precisam ser configuradas e validadas separadamente.
