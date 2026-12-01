'use strict';

// ------------------------------------------------------------ formatação e utilitários

const fmtMoeda = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const fmtCompacto = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
const fmtNumero = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 });
const fmtPct = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

const $ = id => document.getElementById(id);
// Botão do olho: os valores em R$ começam sempre escondidos; clicar no olho mostra. Ao recarregar a página
// ou entrar de novo, voltam a ficar escondidos (a escolha não é lembrada, de propósito).
// Todo valor passa por moeda/moedaCurta, então esconder aqui cobre indicadores, tabelas e gráficos.
// Percentuais e quantidades continuam visíveis. A exportação CSV sai sempre com os valores.
let valoresOcultos = true;
const moeda = v => (valoresOcultos ? 'R$ ••••••' : fmtMoeda.format(v || 0));
const moedaCurta = v => (valoresOcultos ? 'R$ •••' : `${v < 0 ? '-' : ''}R$ ${fmtCompacto.format(Math.abs(v || 0))}`); // -R$ igual a moeda()
const dataBR = iso => (iso ? iso.split('-').reverse().join('/') : '');
const mesDe = iso => (iso ? iso.slice(0, 7) : null); // 'aaaa-mm'
const rotuloMes = m => `${MESES[+m.slice(5) - 1]}/${m.slice(2, 4)}`;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const soma = (linhas, campo) => linhas.reduce((t, r) => t + (r[campo] || 0), 0);
const isoLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
let HOJE = isoLocal(new Date()); // muda sozinho na virada do dia (ver iniciar)
const diasEntre = (de, ate) => Math.round((Date.parse(ate) - Date.parse(de)) / 86400000);

function somarMes(mes, n) {
  const [a, m] = mes.split('-').map(Number);
  const total = a * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

function listaMeses(de, ate) {
  const meses = [];
  for (let m = de.slice(0, 7); m <= ate.slice(0, 7); m = somarMes(m, 1)) meses.push(m);
  return meses;
}

function agrupar(linhas, chave, campo) {
  const mapa = new Map();
  for (const r of linhas) {
    const k = typeof chave === 'function' ? chave(r) : (r[chave] || 'Não informado');
    mapa.set(k, (mapa.get(k) || 0) + (r[campo] || 0));
  }
  return mapa;
}

// Maiores N itens; o restante vira "Outros" (com a quantidade de itens como 3º elemento).
function topN(mapa, n = 10) {
  const itens = [...mapa].filter(([, v]) => v).sort((a, b) => b[1] - a[1]);
  if (itens.length <= n) return itens;
  const resto = itens.slice(n).reduce((t, [, v]) => t + v, 0);
  return [...itens.slice(0, n), ['Outros', resto, itens.length - n]];
}

// ------------------------------------------------------------ estado e preparação dos dados

// Cores da marca (manual de identidade visual): verde 01 #AEB0A7, verde 04 #51534A, chumbo #333333,
// cinza #CCCCCC. Entradas no tom do neon escurecido (o neon puro some sobre o branco), saídas em tijolo.
// A paleta categórica foi conferida para daltonismo (protan/deutan) na ordem abaixo: não reordenar.
const COR = {
  entrada: '#7E9A12', saida: '#B5523A', saldo: '#333333', empresa: '#51534A', cliente: '#BA820C',
  orcado: '#AEB0A7', realizado: '#51534A', recebido: '#7E9A12', neutro: '#CCCCCC', juros: '#BA820C',
};
const PALETA = ['#5E7A10', '#2F6FBF', '#BA820C', '#A0468A', '#8E8B1E', '#6A5BC4', '#13917C', '#C04E2E'];

// Filtro "Status das obras". Os nomes do Sistema de Gestão são Em Andamento, Paralisada, Finalizada, A Iniciar e
// Em Orçamento; "Abandonada" e "Concluída" (se aparecerem) contam como Paralisado e Finalizado.
// O padrão deixa de fora o que ainda não começou (A Iniciar e Em Orçamento).
const STATUS = [
  { id: 'andamento', rotulo: 'Em Andamento', teste: /andamento/i },
  { id: 'paralisado', rotulo: 'Paralisado', teste: /paralisad|abandonad/i },
  { id: 'finalizado', rotulo: 'Finalizado', teste: /finalizad|conclu/i },
  { id: 'iniciar', rotulo: 'A Iniciar', teste: /iniciar/i },
  { id: 'orcamento', rotulo: 'Em Orçamento', teste: /or[cç]amento/i },
];
const STATUS_PADRAO = ['andamento', 'paralisado', 'finalizado'];
const grupoStatus = texto => STATUS.find(s => s.teste.test(texto || ''))?.id;
// As obras-modelo do Sistema de Gestão (orçamentos SINAPI de exemplo) nunca entram no painel.
const ehModelo = o => /modelo/i.test(o.tipo_obra || '') || /^\[obra modelo\]/i.test(o.nome || '');
const mesmoConjunto = (a, b) => a.length === b.length && a.every(x => b.includes(x));

const estado = { tabelas: null, D: null, pagina: 'portfolio', periodoManual: false, limites: null, f: { de: '', ate: '', obra: '', status: [...STATUS_PADRAO] } };
const graficos = [];

// Tira de todas as tabelas as obras fora dos status marcados. Movimentos sem obra (escritório) ficam.
function filtrarSituacao(t) {
  const marcados = new Set(estado.f.status);
  const fora = new Set((t.obras || []).filter(o => ehModelo(o) || !marcados.has(grupoStatus(o.status_obra))).map(o => o.id));
  return Object.fromEntries(Object.entries(t).map(([chave, linhas]) => [
    chave,
    (linhas || []).filter(r => !fora.has(chave === 'obras' ? r.id : r.id_obra)),
  ]));
}

function normalizarQuem(valor) {
  const s = (valor || '').trim();
  if (!s) return 'Não informado';
  if (/^cliente$/i.test(s)) return 'Cliente';
  if (/^empresa$/i.test(s)) return 'Empresa';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Orçamento e medições vêm em árvore (1, 1.1, 1.1.1): a etapa já traz a soma dos itens.
// Somamos só as folhas, dentro de cada grupo (obra, ou obra + nº da medição), para não contar em dobro.
function folhas(itens, campoIndice, grupo) {
  const pais = new Set();
  for (const r of itens) {
    const partes = String(r[campoIndice] ?? '').split('.');
    for (let i = 1; i < partes.length; i++) pais.add(`${grupo(r)}|${partes.slice(0, i).join('.')}`);
  }
  return itens.filter(r => !pais.has(`${grupo(r)}|${r[campoIndice] ?? ''}`));
}

// Mesma regra do modelo oficial "Sistema de Gestão - Modelo API - Excel":
// valor pago da parcela = pago − juros/multa + desconto, somado por id + nº da parcela + obra (+ item de orçamento);
// em aberto = parcela − valor pago (nunca negativo). Lançamento sem obra cruza sem olhar a obra.
// parcelasComBaixa devolve todas as parcelas (as pagas também), com o valor baixado e a data do último pagamento;
// emAberto fica só com as que ainda têm saldo.
function parcelasComBaixa(parcelas, baixas, campoId, campoValor, campoIndice, campoData) {
  const chave = (r, comObra) => [r[campoId], r.numero_parcela, comObra ? (r.id_obra ?? '') : '*', campoIndice ? String(r[campoIndice] ?? '') : ''].join('|');
  const baixado = new Map(), ultima = new Map();
  for (const b of baixas) {
    const liquido = (b[campoValor] || 0) - (b.valor_juros_e_multa || 0) + (b.valor_desconto || 0);
    for (const k of [chave(b, true), chave(b, false)]) {
      baixado.set(k, (baixado.get(k) || 0) + liquido);
      if (b[campoData] && !(ultima.get(k) >= b[campoData])) ultima.set(k, b[campoData]);
    }
  }
  return parcelas.map(r => {
    const k = chave(r, r.id_obra != null);
    const pago = baixado.get(k) || 0;
    return {
      ...r,
      valor_baixado: pago,
      valor_aberto: Math.max(0, (r.valor_parcela || 0) - pago),
      data_baixa: ultima.get(k) || '',
      dias: r.data_vencimento ? diasEntre(r.data_vencimento, HOJE) : null,
    };
  });
}
const emAberto = parcelas => parcelas.filter(r => r.valor_aberto > 0.004);

function preparar(t) {
  const obras = t.obras || [];
  const nomeObra = new Map(obras.map(o => [o.id, o.nome]));
  const comObra = r => ({
    ...r,
    obra_nome: r.id_obra == null ? 'Sem obra' : (nomeObra.get(r.id_obra) || r.obra || `Obra ${r.id_obra}`),
  });
  const pagamentos = (t.pagamentos || []).map(r => ({ ...comObra(r), quem: normalizarQuem(r.quem_paga) }));
  const recebimentos = (t.recebimentos || []).map(comObra);
  const lancamentos = (t.lancamentos || []).map(comObra);
  const faturamentos = (t.faturamentos || []).map(comObra);
  const contasPagar = parcelasComBaixa(lancamentos, pagamentos, 'id_lancamento', 'valor_pago', 'indice_item_orcamento', 'data_pagamento');
  const contasReceber = parcelasComBaixa(faturamentos, recebimentos, 'id_faturamento', 'valor_recebido', null, 'data_recebimento');

  return {
    obras, pagamentos, recebimentos, lancamentos, faturamentos,
    contasPagar, contasReceber,
    abertoPagar: emAberto(contasPagar),
    abertoReceber: emAberto(contasReceber),
    orcamentos: folhas(t.orcamentos || [], 'indice', r => r.id_obra),
    medicoes: folhas(t.medicoes || [], 'indice_item', r => `${r.id_obra}|${r.numero_medicao}`),
  };
}

// Primeira e última data com movimento de caixa, para o período padrão acompanhar os dados.
function limitesDosDados(D) {
  const datas = [...D.pagamentos.map(r => r.data_pagamento), ...D.recebimentos.map(r => r.data_recebimento)].filter(Boolean).sort();
  return datas.length ? { min: datas[0], max: datas.at(-1) } : null;
}

function daObra(r) {
  const o = estado.f.obra;
  if (!o) return true;
  return o === 'sem' ? r.id_obra == null : String(r.id_obra) === o;
}

const noPeriodo = iso => !!iso && iso >= estado.f.de && iso <= estado.f.ate;

// ------------------------------------------------------------ gráficos

const FONTE = '"Public Sans", "Segoe UI", system-ui, sans-serif';
// Cores dos gráficos em cada tema (claro ou escuro, ver tema.js). Os gráficos desenham em canvas e não leem o
// CSS: ao trocar o tema, montarTintas() refaz estas peças e a página é desenhada de novo.
const TINTAS = {
  light: { texto: '#333333', suave: '#696B60', grade: '#E7E8E2', eixo: '#CCCCCC', fundoDica: '#333333', textoDica: '#FFFFFF', sombra: 'rgba(81,83,74,.08)', fundo: '#FFFFFF' },
  dark: { texto: '#E6E7E1', suave: '#A4A69C', grade: '#34362F', eixo: '#4A4C43', fundoDica: '#F1F1EE', textoDica: '#21221E', sombra: 'rgba(255,255,255,.06)', fundo: '#21221E' },
};
// No escuro, o que era chumbo ou verde escuro fica claro, e o par orçado × realizado inverte (o orçado fica apagado).
const CORES_DO_TEMA = {
  light: { entrada: '#7E9A12', saida: '#B5523A', saldo: '#333333', empresa: '#51534A', orcado: '#AEB0A7', realizado: '#51534A', recebido: '#7E9A12' },
  dark: { entrada: '#97B526', saida: '#D86A50', saldo: '#E6E7E1', empresa: '#C9CBC1', orcado: '#5E6057', realizado: '#D6D7D0', recebido: '#97B526' },
};
const TINTA = {};
let BASE, estiloDica, eixoValor, legenda, dicaEixo;
function montarTintas() {
  const tema = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  Object.assign(TINTA, TINTAS[tema]);
  Object.assign(COR, CORES_DO_TEMA[tema]);
  BASE = { color: PALETA, textStyle: { fontFamily: FONTE, color: TINTA.texto }, animationDuration: 400 };
  estiloDica = {
    backgroundColor: TINTA.fundoDica, borderWidth: 0, padding: [8, 12],
    textStyle: { color: TINTA.textoDica, fontFamily: FONTE, fontSize: 12 }, extraCssText: 'border-radius:4px;box-shadow:none;',
  };
  eixoValor = { type: 'value', axisLabel: { formatter: moedaCurta, color: TINTA.suave }, splitLine: { lineStyle: { color: TINTA.grade } } };
  legenda = { top: 0, icon: 'rect', itemWidth: 10, itemHeight: 10, textStyle: { color: TINTA.texto } };
  dicaEixo = { ...estiloDica, trigger: 'axis', axisPointer: { type: 'shadow', shadowStyle: { color: TINTA.sombra } }, valueFormatter: moeda };
}
montarTintas();
const eixoCategoria = dados => ({ type: 'category', data: dados, axisLabel: { color: TINTA.suave }, axisTick: { show: false }, axisLine: { lineStyle: { color: TINTA.eixo } } });
const grade = { left: 8, right: 28, top: 34, bottom: 4, containLabel: true };

function grafico(id, opcao) {
  const g = echarts.init($(id));
  g.setOption({ ...BASE, ...opcao });
  graficos.push(g);
  return g;
}

function vazio(id, texto = 'Sem dados para os filtros selecionados') {
  $(id).innerHTML = `<div class="vazio">${texto}</div>`;
}

// O "Outros" do topN fica fora das barras (achataria as outras) e vai numa linha de texto embaixo.
function barrasH(id, pares, cor) {
  if (!pares.length) return vazio(id);
  const outros = pares.at(-1)?.length === 3 ? pares.at(-1) : null;
  if (outros) {
    pares = pares.slice(0, -1);
    $(id).insertAdjacentHTML('afterend', `<p class="nota-grafico">Mais ${outros[2]} ${outros[2] === 1 ? 'item' : 'itens'} menores somam ${moeda(outros[1])}, fora do gráfico.</p>`);
  }
  const dados = [...pares].reverse();
  grafico(id, {
    grid: { ...grade, top: 4, right: 64 },
    tooltip: dicaEixo,
    xAxis: { ...eixoValor, axisLabel: { show: false } },
    yAxis: { ...eixoCategoria(dados.map(d => d[0])), axisLabel: { color: TINTA.texto, width: 160, overflow: 'truncate' } },
    series: [{
      type: 'bar', data: dados.map(d => d[1]), barMaxWidth: 18, itemStyle: { color: cor, borderRadius: [0, 3, 3, 0] },
      label: { show: true, position: 'right', formatter: p => moedaCurta(p.value), fontSize: 11, color: TINTA.suave },
    }],
  });
}

function barrasEmpilhadasH(id, rotulos, series) {
  if (!rotulos.length) return vazio(id);
  grafico(id, {
    legend: legenda, grid: grade, tooltip: dicaEixo,
    xAxis: eixoValor,
    yAxis: { ...eixoCategoria([...rotulos].reverse()), axisLabel: { color: TINTA.texto, width: 150, overflow: 'truncate' } },
    series: series.map(s => ({
      name: s.nome, type: 'bar', stack: s.pilha ?? 'total', data: [...s.dados].reverse(), barMaxWidth: 22,
      itemStyle: { color: s.cor },
    })),
  });
}

function rosca(id, pares, cores = {}) {
  if (!pares.length || !pares.some(([, v]) => v)) return vazio(id);
  grafico(id, {
    tooltip: { ...estiloDica, trigger: 'item', formatter: p => `${esc(p.name)}<br><b>${moeda(p.value)}</b> (${fmtPct.format(p.percent / 100)})` },
    legend: { bottom: 0, type: 'scroll', icon: 'rect', itemWidth: 10, itemHeight: 10, textStyle: { color: TINTA.texto } },
    series: [{
      type: 'pie', radius: ['48%', '72%'], center: ['50%', '45%'], itemStyle: { borderColor: TINTA.fundo, borderWidth: 2 },
      label: { formatter: p => fmtPct.format(p.percent / 100), color: TINTA.texto },
      data: pares.map(([name, value]) => ({ name, value, itemStyle: cores[name] ? { color: cores[name] } : undefined })),
    }],
  });
}

// ------------------------------------------------------------ tabelas

const NUMERICOS = ['moeda', 'num', 'pct', 'dias'];

function formatar(tipo, v) {
  if (v == null || v === '') return '';
  switch (tipo) {
    case 'moeda': return moeda(v);
    case 'data': return dataBR(v);
    case 'num': case 'dias': return fmtNumero.format(v);
    case 'pct': return fmtPct.format(v);
    default: return String(v);
  }
}

/**
 * Tabela com busca, ordenação por coluna, paginação, linha de total e exportação CSV.
 * colunas: [{ campo, titulo, tipo?, total?: true | (linhas) => valor, valor?: r => v, html?: (v, r) => string, longo?,
 *             esquerda? (coluna numérica alinhada à esquerda), exportar?: r => texto (CSV e busca, no lugar do valor),
 *             celular?: false (some no celular) }]
 * cartoesNoCelular (padrão true): no celular, cada linha vira um bloco com rótulo e valor, sem rolar para o lado.
 * ordenavel (padrão true): false mantém a ordem recebida (clicar no título da coluna não reordena).
 * filtros: [{ rotulo, opcoes: [[valor, texto]], padrao?, teste: (linha, valor) => bool }] viram listas na barra da tabela.
 * aoClicar: r => void torna as linhas clicáveis; acoes: [{ rotulo, aoClicar }] são botões na barra da tabela.
 */
function tabela(el, { titulo, colunas, linhas, ordem = null, porPagina = 15, classeLinha, aoClicar, acoes = [], vazio = 'Nenhum registro', comBusca = true, cartoesNoCelular = true, ordenavel = true, filtros = [] }) {
  let busca = '';
  let pagina = 0;
  const escolhas = filtros.map(f => f.padrao ?? f.opcoes[0][0]);
  let visiveis = [];
  let textoBusca = null; // texto de cada linha já formatado, montado na primeira busca
  const valor = (c, r) => (c.valor ? c.valor(r) : r[c.campo]);
  const numerica = c => NUMERICOS.includes(c.tipo);
  const normal = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const classe = c => [numerica(c) && !c.esquerda && 'num', c.longo && 'texto-longo', c.celular === false && 'fora-celular'].filter(Boolean).join(' ');
  const texto = (c, r) => (c.exportar ? c.exportar(r) : formatar(c.tipo, valor(c, r)));

  el.innerHTML = `
    <div class="tabela-barra">
      <h2>${esc(titulo)}</h2><span class="contagem"></span>
      ${filtros.map((f, i) => `<select class="filtro-tabela" data-filtro="${i}" aria-label="${esc(f.rotulo)}">${f.opcoes.map(([v, t]) =>
        `<option value="${esc(v)}"${v === escolhas[i] ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`).join('')}
      ${comBusca ? '<input type="search" placeholder="Buscar…">' : ''}
      ${acoes.map((a, i) => `<button type="button" class="botao-acao" data-acao="${i}">${esc(a.rotulo)}</button>`).join('')}
      <button type="button" class="exportar">Exportar CSV</button>
    </div>
    <div class="rolagem"><table${cartoesNoCelular ? ' class="cartoes-celular"' : ''}><thead></thead><tbody></tbody><tfoot></tfoot></table></div>
    <div class="paginacao"></div>`;
  const [thead, tbody, tfoot] = ['thead', 'tbody', 'tfoot'].map(s => el.querySelector(s));
  const paginacao = el.querySelector('.paginacao');

  function filtradas() {
    let ls = filtros.length ? linhas.filter(r => filtros.every((f, i) => f.teste(r, escolhas[i]))) : linhas;
    if (busca) {
      textoBusca ??= new Map(linhas.map(r => [r, colunas.map(c => normal(String(texto(c, r) ?? ''))).join('\u0001')]));
      const b = normal(busca);
      ls = ls.filter(r => textoBusca.get(r).includes(b));
    }
    if (ordem) {
      const c = colunas.find(x => x.campo === ordem.campo);
      const sinal = ordem.dir === 'asc' ? 1 : -1;
      ls = [...ls].sort((a, b) => {
        const va = valor(c, a), vb = valor(c, b);
        const vazioA = va == null || va === '', vazioB = vb == null || vb === '';
        if (vazioA || vazioB) return vazioA - vazioB; // vazios sempre no fim
        return (numerica(c) ? va - vb : String(va).localeCompare(String(vb), 'pt-BR')) * sinal;
      });
    }
    return ls;
  }

  function desenhar() {
    const ls = filtradas();
    const paginas = Math.max(1, Math.ceil(ls.length / porPagina));
    pagina = Math.min(pagina, paginas - 1);
    thead.innerHTML = '<tr>' + colunas.map(c => {
      const seta = ordem?.campo === c.campo ? (ordem.dir === 'asc' ? '▲' : '▼') : '';
      return `<th data-campo="${esc(c.campo)}" class="${classe(c)}${ordenavel ? '' : ' sem-ordem'}">${esc(c.titulo)}<span class="seta">${seta}</span></th>`;
    }).join('') + '</tr>';
    visiveis = ls.slice(pagina * porPagina, (pagina + 1) * porPagina);
    const clicavel = aoClicar ? ' clicavel' : '';
    tbody.innerHTML = visiveis.map((r, i) =>
      `<tr class="${classeLinha ? classeLinha(r) : ''}${clicavel}" data-i="${i}"${aoClicar ? ' tabindex="0"' : ''}>` + colunas.map(c => {
        const v = valor(c, r);
        return `<td class="${classe(c)}" data-rotulo="${esc(c.titulo)}">${c.html ? c.html(v, r) : esc(formatar(c.tipo, v))}</td>`;
      }).join('') + '</tr>').join('') || `<tr><td colspan="${colunas.length}" class="vazio-linha">${esc(vazio)}</td></tr>`;
    tfoot.innerHTML = ls.length && colunas.some(c => c.total) ? '<tr>' + colunas.map((c, i) => {
      if (!c.total) return `<td>${i === 0 ? 'Total' : ''}</td>`;
      const total = c.total === true ? ls.reduce((t, r) => t + (valor(c, r) || 0), 0) : c.total(ls);
      return `<td class="${classe(c)}" data-rotulo="${esc(c.titulo)}">${esc(formatar(c.tipo, total))}</td>`;
    }).join('') + '</tr>' : '';
    el.querySelector('.contagem').textContent = `${ls.length.toLocaleString('pt-BR')} registros`;
    paginacao.innerHTML = paginas > 1
      ? `<button data-passo="-1" ${pagina === 0 ? 'disabled' : ''}>‹</button> Página ${pagina + 1} de ${paginas}
         <button data-passo="1" ${pagina >= paginas - 1 ? 'disabled' : ''}>›</button>`
      : '';
  }

  thead.addEventListener('click', e => {
    const th = e.target.closest('th');
    if (!th || !ordenavel) return;
    const campo = th.dataset.campo;
    const c = colunas.find(x => x.campo === campo);
    ordem = ordem?.campo === campo
      ? { campo, dir: ordem.dir === 'asc' ? 'desc' : 'asc' }
      : { campo, dir: numerica(c) ? 'desc' : 'asc' };
    desenhar();
  });
  paginacao.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (b) { pagina += Number(b.dataset.passo); desenhar(); }
  });
  el.querySelectorAll('select.filtro-tabela').forEach(sel => sel.addEventListener('change', () => {
    escolhas[sel.dataset.filtro] = sel.value;
    pagina = 0;
    desenhar();
  }));
  let espera;
  el.querySelector('input[type="search"]')?.addEventListener('input', e => {
    clearTimeout(espera);
    espera = setTimeout(() => { busca = e.target.value.trim(); pagina = 0; desenhar(); }, 150);
  });
  el.querySelector('.exportar').addEventListener('click', () => exportarCSV(titulo, colunas, filtradas(), valor));
  el.querySelectorAll('.botao-acao').forEach(b => b.addEventListener('click', () => acoes[b.dataset.acao].aoClicar()));
  if (aoClicar) {
    const linhaClicada = e => visiveis[e.target.closest('tr[data-i]')?.dataset.i];
    tbody.addEventListener('click', e => { const r = linhaClicada(e); if (r) aoClicar(r); });
    tbody.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const r = linhaClicada(e);
      if (r) { e.preventDefault(); aoClicar(r); }
    });
  }
  desenhar();
}

// CSV no padrão do Excel em português: ";" como separador e vírgula decimal.
function exportarCSV(nome, colunas, linhas, valor) {
  const celula = (c, r) => {
    const v = c.exportar ? c.exportar(r) : valor(c, r);
    if (v == null || v === '') return '';
    if (typeof v === 'number') {
      // valores em centavos exatos (as somas podem sair como 1234,5600000001)
      const n = c.tipo === 'pct' ? +(v * 100).toFixed(2) : c.tipo === 'moeda' ? +v.toFixed(2) : v;
      return String(n).replace('.', ',');
    }
    let texto = String(c.tipo === 'data' ? dataBR(v) : v);
    // Um texto começando com = + - ou @ seria lido pelo Excel como fórmula (e daria erro, ou coisa pior,
    // se viesse de um lançamento mal-intencionado). O apóstrofo faz o Excel tratar como texto.
    if (/^[=+\-@\t\r]/.test(texto)) texto = `'${texto}`;
    return `"${texto.replace(/"/g, '""')}"`;
  };
  const csv = [
    colunas.map(c => `"${c.titulo}"`).join(';'),
    ...linhas.map(r => colunas.map(c => celula(c, r)).join(';')),
  ].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `${nome} - ${HOJE}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------ peças das páginas

const kpi = (rotulo, valor, { cor = 'var(--destaque)', sub = '', classe = '' } = {}) =>
  `<div class="kpi" style="--cor:${cor}"><span>${rotulo}</span><strong class="${classe}">${valor}</strong>${sub ? `<small>${sub}</small>` : ''}</div>`;

const cartao = (id, titulo, { sub = '', largo = false, alto = false } = {}) =>
  `<div class="cartao${largo ? ' largo' : ''}"><h2>${titulo}</h2>${sub ? `<p class="sub">${sub}</p>` : ''}<div class="grafico${alto ? ' alto' : ''}" id="${id}"></div></div>`;

const cartaoTabela = id => `<div class="cartao largo" id="${id}"></div>`;

const sinalClasse = v => (v >= 0 ? 'positivo' : 'negativo');
const moedaColorida = v => `<span class="${sinalClasse(v)}">${moeda(v)}</span>`;
const pagamentosFiltrados = () => estado.D.pagamentos.filter(r => daObra(r) && noPeriodo(r.data_pagamento));
const recebimentosFiltrados = () => estado.D.recebimentos.filter(r => daObra(r) && noPeriodo(r.data_recebimento));
const vencido = ls => soma(ls.filter(r => r.dias > 0), 'valor_aberto');

// ------------------------------------------------------------ leituras e previsões simples
// Estatística simples e explicável, sem modelo "caixa-preta": com ~3 anos de dados e ~50 obras, uma média
// dos meses recentes e o avanço medido de cada obra dizem tanto quanto um modelo complexo, e dá para explicar.

const pagoPeloCliente = r => r.quem === 'Cliente'; // o cliente pagou direto ao fornecedor: não passou pelo caixa da V&D
const nomeObraCurto = nome => String(nome || '').split(' - ').slice(0, 2).join(' - ');
const MESES_RITMO = 6;

// Ritmo de caixa: média e desvio dos últimos 6 meses completos (o mês do último movimento costuma estar pela
// metade, então fica de fora). Saídas só do caixa da V&D. Respeita obra e status; ignora o período escolhido.
function ritmoDeCaixa() {
  const D = estado.D;
  const ultimo = estado.limites && estado.limites.max < HOJE ? estado.limites.max : HOJE;
  const fim = somarMes(mesDe(ultimo), -1);
  const meses = Array.from({ length: MESES_RITMO }, (_, i) => somarMes(fim, i - MESES_RITMO + 1));
  const ent = agrupar(D.recebimentos.filter(daObra), r => mesDe(r.data_recebimento), 'valor_recebido');
  const sai = agrupar(D.pagamentos.filter(r => daObra(r) && !pagoPeloCliente(r)), r => mesDe(r.data_pagamento), 'valor_pago');
  const estat = mapa => {
    const v = meses.map(m => mapa.get(m) || 0);
    const media = v.reduce((a, b) => a + b, 0) / v.length;
    const dp = Math.sqrt(v.reduce((a, b) => a + (b - media) ** 2, 0) / v.length);
    return { valores: v, media, min: Math.max(0, media - dp), max: media + dp };
  };
  return { meses, entradas: estat(ent), saidas: estat(sai) };
}

// Números de cada obra (acumulados desde o início) e a leitura do orçamento:
// avanço = medido ÷ orçamento de venda; custo final estimado = pago ÷ avanço (só com 10% ou mais medido).
function numerosPorObra(obras) {
  const D = estado.D;
  const porObra = (ls, campo) => agrupar(ls, r => r.id_obra, campo);
  const mapas = {
    orc_custo: porObra(D.orcamentos, 'custo_total_item'),
    orc_preco: porObra(D.orcamentos, 'preco_total_item'),
    pago: porObra(D.pagamentos, 'valor_pago'),
    comprometido: porObra(D.lancamentos, 'valor_parcela'),
    faturado: porObra(D.faturamentos, 'valor_parcela'),
    recebido: porObra(D.recebimentos, 'valor_recebido'),
    medido: porObra(D.medicoes, 'medicao_valor'),
  };
  return obras.map(o => {
    const r = { ...o };
    for (const [campo, mapa] of Object.entries(mapas)) r[campo] = mapa.get(o.id) || 0;
    r.consumo = r.orc_custo ? r.pago / r.orc_custo : null;
    r.resultado = r.recebido - r.pago;
    r.avanco = r.orc_preco && r.medido ? r.medido / r.orc_preco : null;
    r.estimativa = r.avanco >= 0.1 ? Math.max(r.pago, r.pago / Math.min(r.avanco, 1)) : null;
    r.leitura = !r.orc_custo ? 'sem' : r.consumo > 1 ? 'acima' : r.estimativa > r.orc_custo * 1.05 ? 'risco' : 'ok';
    return r;
  });
}

const LEITURAS = {
  acima: { ordem: 0, rotulo: 'Acima do orçamento', icone: '!' },
  risco: { ordem: 1, rotulo: 'Deve passar do orçamento', icone: '↗' },
  ok: { ordem: 2, rotulo: 'Dentro do orçamento', icone: '✓' },
  sem: { ordem: 3, rotulo: 'Sem orçamento lançado', icone: '–' },
};
const emAndamento = o => ['andamento', 'paralisado'].includes(grupoStatus(o.status_obra));

// Avisos do sino, calculados sozinhos a partir dos dados do Sistema de Gestão (nada é escrito à mão).
// Curtos: um título e uma linha de detalhe; um aviso por assunto e, no orçamento, um por obra.
// Cada item: { tom: alerta | atencao | info, titulo, detalhe, pagina } (pagina = para onde o clique leva).
function pontosDeAtencao(pg, rc, ap, ar, ritmo) {
  const itens = [];
  const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;

  const vencidas = ap.filter(r => r.dias > 0);
  if (vencidas.length) itens.push({
    tom: 'alerta', pagina: 'abertas', titulo: `${moedaCurta(soma(vencidas, 'valor_aberto'))} a pagar vencidos`,
    detalhe: `${plural(vencidas.length, 'parcela', 'parcelas')}; a mais antiga há ${Math.max(...vencidas.map(r => r.dias))} dias`,
  });
  const aReceber = ar.filter(r => r.dias > 0);
  if (aReceber.length) itens.push({
    tom: 'alerta', pagina: 'abertas', titulo: `${moedaCurta(soma(aReceber, 'valor_aberto'))} a receber vencidos`,
    detalhe: `${plural(aReceber.length, 'parcela', 'parcelas')}; a mais antiga há ${Math.max(...aReceber.map(r => r.dias))} dias`,
  });

  const obras = numerosPorObra(estado.D.obras.filter(o => daObra({ id_obra: o.id }) && emAndamento(o)));
  for (const r of obras.filter(o => o.leitura === 'acima').sort((a, b) => b.consumo - a.consumo)) itens.push({
    tom: 'alerta', pagina: 'obras', titulo: `${esc(nomeObraCurto(r.nome))}: acima do orçamento`,
    detalhe: `Gastou ${fmtPct.format(r.consumo)} do orçado`,
  });
  for (const r of obras.filter(o => o.leitura === 'risco').sort((a, b) => b.estimativa / b.orc_custo - a.estimativa / a.orc_custo)) itens.push({
    tom: 'atencao', pagina: 'obras', titulo: `${esc(nomeObraCurto(r.nome))}: deve passar do orçamento`,
    detalhe: `Gastou ${fmtPct.format(r.consumo)} do orçado com ${fmtPct.format(Math.min(r.avanco, 1))} da obra medida`,
  });

  const resultado = soma(rc, 'valor_recebido') - soma(pg, 'valor_pago');
  const direto = soma(pg.filter(pagoPeloCliente), 'valor_pago');
  if (resultado < 0) itens.push({
    tom: 'atencao', pagina: 'custos', titulo: `Caixa do período: ${moedaCurta(resultado)}`,
    detalhe: direto > 0 ? `${moedaCurta(resultado + direto)} sem o que o cliente pagou direto` : 'Saiu mais do que entrou',
  });

  const diferenca = ritmo.entradas.media - ritmo.saidas.media;
  if (ritmo.entradas.media || ritmo.saidas.media) itens.push({
    tom: diferenca < 0 ? 'atencao' : 'info', pagina: 'geral',
    titulo: `Previsão: ${diferenca < 0 ? 'faltam' : 'sobram'} ${moedaCurta(Math.abs(diferenca))} por mês`,
    detalhe: `Média dos últimos ${MESES_RITMO} meses do caixa da V&amp;D`,
  });
  return itens;
}

const ICONES_TOM = {
  alerta: '<svg viewBox="0 0 24 24"><path d="M12 3 2 21h20L12 3z"/><path d="M12 10v5M12 18v.5"/></svg>',
  atencao: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.5"/></svg>',
  ok: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 3 3 5-6"/></svg>',
  info: '<svg viewBox="0 0 24 24"><path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/></svg>',
};
const ROTULO_TOM = { alerta: 'Alerta', atencao: 'Atenção', ok: 'Tudo certo', info: 'Tendência' };
const ORDEM_TOM = { alerta: 0, atencao: 1, info: 2, ok: 3 };

// ------------------------------------------------------------ sino de avisos
// Os avisos ficam no sino da barra de cima (não ocupam a tela): o número mostra quantos pedem atenção,
// clicar abre a caixinha, e clicar num aviso leva à página que explica o número. Seguem os filtros atuais.
// Os avisos da API (falha ao baixar, por exemplo) também entram aqui.

function atualizarSino() {
  if (!estado.D) return;
  const pg = pagamentosFiltrados(), rc = recebimentosFiltrados();
  const ap = estado.D.abertoPagar.filter(daObra), ar = estado.D.abertoReceber.filter(daObra);
  const itens = [
    // da API (falha ao baixar, por exemplo): o primeiro resume, os demais (um por tabela) vão no detalhe
    ...(estado.avisosApi?.length ? [{
      tom: 'atencao', titulo: esc(estado.avisosApi[0]), detalhe: estado.avisosApi.slice(1).map(esc).join('<br>'),
    }] : []),
    ...pontosDeAtencao(pg, rc, ap, ar, ritmoDeCaixa()),
  ].sort((a, b) => ORDEM_TOM[a.tom] - ORDEM_TOM[b.tom]);
  const importantes = itens.filter(i => i.tom === 'alerta' || i.tom === 'atencao').length;
  const contador = $('contadorAvisos');
  contador.hidden = !importantes;
  contador.textContent = importantes;
  const rotulo = importantes ? `Avisos: ${importantes} pedem atenção` : 'Avisos';
  $('btnAvisos').title = rotulo;
  $('btnAvisos').setAttribute('aria-label', rotulo);
  const ultimo = estado.limites ? ` Dados até ${dataBR(estado.limites.max)}.` : '';
  $('painelAvisos').innerHTML = `
    <h2>Avisos</h2>
    <p class="avisos-nota">Calculados dos dados, conforme os filtros.${ultimo} Clique para ver os detalhes.</p>
    ${itens.length ? `<ul>${itens.map(i => {
      const corpo = `<span class="aviso-icone" role="img" aria-label="${ROTULO_TOM[i.tom]}">${ICONES_TOM[i.tom]}</span>
        <span class="aviso-texto"><strong>${i.titulo}</strong>${i.detalhe ? `<small>${i.detalhe}</small>` : ''}</span>`;
      return `<li class="tom-${i.tom}">${i.pagina ? `<button type="button" data-ir="${i.pagina}">${corpo}</button>` : `<div>${corpo}</div>`}</li>`;
    }).join('')}</ul>` : '<p class="avisos-vazio">Nada pedindo atenção agora.</p>'}`;
}

function abrirAvisos(abrir) {
  $('painelAvisos').hidden = !abrir;
  $('btnAvisos').setAttribute('aria-expanded', abrir);
  if (abrir) {
    abrirFiltros(false);
    abrirPerfil(false);
    $('painelAvisos').querySelector('button')?.focus();
  }
}

// Avisos clicáveis (no sino): levam à página que explica o número (ligado uma vez, em iniciar).
function ligarAtalhos(el) {
  el.addEventListener('click', e => {
    const botao = e.target.closest('button[data-ir]');
    if (!botao || !(botao.dataset.ir in PAGINAS)) return;
    abrirAvisos(false);
    irPara(botao.dataset.ir);
    $('btnAvisos').focus();
  });
}

// Últimos meses reais e os 3 próximos pela média (barras claras), com o que já está lançado a pagar.
function previsaoDeCaixa(id, ap, ritmo) {
  const proximos = [0, 1, 2].map(i => somarMes(ritmo.meses.at(-1), i + 1));
  const meses = [...ritmo.meses, ...proximos];
  const passado = ritmo.meses.length;
  if (!ritmo.entradas.media && !ritmo.saidas.media) return vazio(id, 'Sem movimento nos últimos meses para estimar');
  const lancado = agrupar(ap.filter(r => r.data_vencimento && !(r.dias > 0)), r => mesDe(r.data_vencimento), 'valor_aberto');
  const real = (est, i) => (i < passado ? est.valores[i] : null);
  const prev = (est, i) => (i >= passado ? est.media : null);
  const claro = (cor, nome) => ({
    name: nome, type: 'bar', barMaxWidth: 30,
    itemStyle: { color: `rgba(${[1, 3, 5].map(i => parseInt(cor.slice(i, i + 2), 16)).join(',')},.3)`, borderColor: cor, borderWidth: 1.5, borderType: 'dashed', borderRadius: [3, 3, 0, 0] },
  });
  grafico(id, {
    legend: { ...legenda, data: ['Entradas', 'Saídas da V&D', 'Já lançado a pagar'] },
    grid: grade, yAxis: eixoValor,
    xAxis: eixoCategoria(meses.map((m, i) => (i >= passado ? `${rotuloMes(m)}\n(previsão)` : rotuloMes(m)))),
    tooltip: {
      ...dicaEixo,
      formatter: ps => {
        const i = ps[0].dataIndex;
        if (i < passado) return `<b>${rotuloMes(meses[i])}</b><br>Entrou ${moeda(ritmo.entradas.valores[i])}<br>Saiu ${moeda(ritmo.saidas.valores[i])}`;
        const faixa = e => `${moeda(e.media)}<br><small>normalmente entre ${moeda(e.min)} e ${moeda(e.max)}</small>`;
        return `<b>${rotuloMes(meses[i])} (previsão)</b><br>Deve entrar ${faixa(ritmo.entradas)}<br>Deve sair ${faixa(ritmo.saidas)}`
          + `<br>Já lançado a pagar: ${moeda(lancado.get(meses[i]) || 0)}`;
      },
    },
    series: [
      { name: 'Entradas', type: 'bar', stack: 'e', barMaxWidth: 30, itemStyle: { color: COR.entrada, borderRadius: [3, 3, 0, 0] }, data: meses.map((_, i) => real(ritmo.entradas, i)) },
      { ...claro(COR.entrada, 'Entradas'), stack: 'e', data: meses.map((_, i) => prev(ritmo.entradas, i)) },
      { name: 'Saídas da V&D', type: 'bar', stack: 's', barMaxWidth: 30, itemStyle: { color: COR.saida, borderRadius: [3, 3, 0, 0] }, data: meses.map((_, i) => real(ritmo.saidas, i)) },
      { ...claro(COR.saida, 'Saídas da V&D'), stack: 's', data: meses.map((_, i) => prev(ritmo.saidas, i)) },
      {
        name: 'Já lançado a pagar', type: 'line', symbol: 'rect', symbolSize: 9, itemStyle: { color: COR.saldo }, lineStyle: { type: 'dotted', width: 2 },
        data: meses.map((m, i) => (i >= passado ? lancado.get(m) || 0 : null)),
      },
    ],
  });
}

// ------------------------------------------------------------ resultado da empresa (Visão geral)
// O "Resultado do período" mistura o que é da empresa com o dinheiro que só passa por ela. Aqui ele se divide em
// quatro partes, que somam o mesmo valor: as entradas pela natureza do recebimento; as saídas por quem paga e
// pelo plano de contas (os dois campos vêm do Sistema de Gestão, preenchidos em todos os lançamentos).
const PARTES_RESULTADO = [
  { id: 'empresa', titulo: 'Operação da empresa', texto: 'Receita própria (taxa de administração, obras, projetos, aluguel) menos o que a empresa pagou.', entrada: 'Receita própria', saida: 'Gastos pagos pela empresa' },
  { id: 'cliente', titulo: 'Dinheiro de cliente', texto: 'Reembolsos recebidos e gastos que o cliente devolve ou pagou direto ao fornecedor.', entrada: 'Reembolsos recebidos', saida: 'Gastos com reembolso' },
  { id: 'financeiro', titulo: 'Financeiro', texto: 'Empréstimos e aportes recebidos, parcelas de empréstimo e despesas financeiras pagas.', entrada: 'Empréstimos e aportes', saida: 'Parcelas e despesas financeiras' },
  { id: 'outros', titulo: 'Outros movimentos', texto: 'Estornos e entradas sem natureza; devoluções de compras.', entrada: 'Estornos e sem natureza', saida: 'Devoluções de compras' },
];
function parteDaEntrada(r) {
  const n = normalTexto(r.natureza);
  if (n.includes('reembolso')) return 'cliente';
  if (/emprestimo|aporte/.test(n)) return 'financeiro';
  if (!n || n.includes('estorno')) return 'outros';
  return 'empresa';
}
function parteDaSaida(r) {
  if (/^cliente/i.test(r.quem)) return 'cliente'; // "Cliente c/ reembolso" e "Cliente" (pagou direto)
  const plano = normalTexto(r.plano_de_conta);
  if (/emprestimo|despesas financeiras/.test(plano)) return 'financeiro';
  if (plano.includes('devolucao')) return 'outros';
  return 'empresa';
}

function cartaoResultadoEmpresa(pg, rc, resultado) {
  const cores = { empresa: COR.empresa, cliente: COR.cliente, financeiro: PALETA[1], outros: COR.neutro };
  const linhas = PARTES_RESULTADO.map(p => {
    const entra = soma(rc.filter(r => parteDaEntrada(r) === p.id), 'valor_recebido');
    const saidas = pg.filter(r => parteDaSaida(r) === p.id);
    const direto = p.id === 'cliente' ? soma(saidas.filter(pagoPeloCliente), 'valor_pago') : 0;
    const sai = soma(saidas, 'valor_pago') - direto;
    const itens = [[p.entrada, entra], [p.saida, sai ? -sai : 0], ...(direto ? [['Pago direto pelo cliente', -direto]] : [])];
    return `<section class="parte" style="--cor:${cores[p.id]}">
      <h3>${p.titulo}</h3><p>${p.texto}</p>
      <dl>${itens.map(([rotulo, v]) => `<div><dt>${rotulo}</dt><dd>${moeda(v)}</dd></div>`).join('')}
        <div class="total"><dt>Saldo</dt><dd class="${sinalClasse(entra - sai - direto)}">${moeda(entra - sai - direto)}</dd></div></dl>
    </section>`;
  });
  const naturezas = [...agrupar(rc.filter(r => parteDaEntrada(r) === 'empresa'), 'natureza', 'valor_recebido')]
    .sort((a, b) => b[1] - a[1]).map(([n]) => esc(n));
  return `<section class="cartao">
    <h2>Resultado da empresa</h2>
    <p class="sub">O resultado do período separado em quatro partes: o que é da empresa, o dinheiro de cliente que só passa por ela, o financeiro e o resto.</p>
    <div class="partes-resultado">${linhas.join('')}</div>
    <p class="soma-resultado">As quatro partes somam <strong>${moeda(resultado)}</strong>, o Resultado do período.
      ${naturezas.length ? `Receita própria neste período: ${naturezas.join(', ')}.` : ''}</p>
  </section>`;
}

// ------------------------------------------------------------ página: visão geral

function paginaGeral(el) {
  const pg = pagamentosFiltrados(), rc = recebimentosFiltrados();
  const entradas = soma(rc, 'valor_recebido'), saidas = soma(pg, 'valor_pago'), resultado = entradas - saidas;
  const ap = estado.D.abertoPagar.filter(daObra), ar = estado.D.abertoReceber.filter(daObra);
  const direto = soma(pg.filter(pagoPeloCliente), 'valor_pago');
  const ritmo = ritmoDeCaixa();

  el.innerHTML = `
    <section class="kpis">
      ${kpi('Entradas', moeda(entradas), { cor: COR.entrada, sub: `${rc.length} recebimentos` })}
      ${kpi('Saídas', moeda(saidas), { cor: COR.saida, sub: direto ? `${moeda(direto)} pagos direto pelo cliente` : `${pg.length} pagamentos` })}
      ${kpi('Resultado do período', moeda(resultado), { cor: COR.saldo, classe: sinalClasse(resultado), sub: entradas ? `Margem de caixa ${fmtPct.format(resultado / entradas)}` : '' })}
      ${kpi('A receber em aberto', moeda(soma(ar, 'valor_aberto')), { cor: COR.entrada, sub: `Vencido: ${moeda(vencido(ar))}` })}
      ${kpi('A pagar em aberto', moeda(soma(ap, 'valor_aberto')), { cor: COR.saida, sub: `Vencido: ${moeda(vencido(ap))}` })}
    </section>
    ${cartaoResultadoEmpresa(pg, rc, resultado)}
    <section class="grade">
      ${cartao('gFluxo', 'Fluxo de caixa mensal', { sub: 'Entradas e saídas realizadas, com saldo acumulado no período', largo: true, alto: true })}
      ${cartao('gPrevisao', 'Previsão de caixa para os próximos 3 meses', { sub: `Os últimos ${MESES_RITMO} meses como aconteceram e os próximos 3 pela média deles (barras claras). Saídas só do caixa da V&amp;D, sem o que o cliente pagou direto. É uma estimativa, não uma garantia; não depende do período escolhido.`, largo: true })}
      ${cartao('gCategorias', 'Saídas por categoria')}
      ${cartao('gClientes', 'Entradas por cliente')}
      ${cartao('gNaturezas', 'Entradas por natureza', { sub: 'Como o Sistema de Gestão classifica cada recebimento' })}
      ${cartao('gGastosEmpresa', 'Gastos pagos pela empresa, por plano de contas', { sub: 'Sem o que é do cliente, sem empréstimos, despesas financeiras e devoluções' })}
    </section>`;

  const meses = listaMeses(estado.f.de, estado.f.ate);
  const ent = agrupar(rc, r => mesDe(r.data_recebimento), 'valor_recebido');
  const sai = agrupar(pg, r => mesDe(r.data_pagamento), 'valor_pago');
  let acumulado = 0;
  grafico('gFluxo', {
    legend: legenda, grid: grade, tooltip: dicaEixo,
    xAxis: eixoCategoria(meses.map(rotuloMes)), yAxis: eixoValor,
    series: [
      { name: 'Entradas', type: 'bar', data: meses.map(m => ent.get(m) || 0), barMaxWidth: 26, itemStyle: { color: COR.entrada, borderRadius: [3, 3, 0, 0] } },
      { name: 'Saídas', type: 'bar', data: meses.map(m => sai.get(m) || 0), barMaxWidth: 26, itemStyle: { color: COR.saida, borderRadius: [3, 3, 0, 0] } },
      {
        name: 'Saldo acumulado', type: 'line', symbolSize: 6, itemStyle: { color: COR.saldo }, lineStyle: { width: 2.5 },
        data: meses.map(m => (acumulado += (ent.get(m) || 0) - (sai.get(m) || 0))),
      },
    ],
  });

  previsaoDeCaixa('gPrevisao', ap, ritmo);

  barrasH('gCategorias', topN(agrupar(pg, 'categoria', 'valor_pago')), COR.saida);
  barrasH('gClientes', topN(agrupar(rc, 'cliente', 'valor_recebido')), COR.entrada);
  barrasH('gNaturezas', topN(agrupar(rc, 'natureza', 'valor_recebido')), COR.entrada);
  barrasH('gGastosEmpresa', topN(agrupar(pg.filter(r => parteDaSaida(r) === 'empresa'), 'plano_de_conta', 'valor_pago')), COR.empresa);
}

// ------------------------------------------------------------ página: entradas e saídas

function paginaMovimento(el) {
  const pg = pagamentosFiltrados(), rc = recebimentosFiltrados();
  el.innerHTML = `
    <section class="kpis">
      ${kpi('Entradas', moeda(soma(rc, 'valor_recebido')), { cor: COR.entrada, sub: `${rc.length} recebimentos` })}
      ${kpi('Saídas', moeda(soma(pg, 'valor_pago')), { cor: COR.saida, sub: `${pg.length} pagamentos` })}
      ${kpi('Juros e multas pagos', moeda(soma(pg, 'valor_juros_e_multa')), { cor: COR.juros, sub: 'Pagamentos feitos após o vencimento' })}
      ${kpi('Descontos obtidos', moeda(soma(pg, 'valor_desconto')), { cor: COR.empresa })}
    </section>
    <section class="grade">
      ${cartao('gFornecedores', 'Saídas por fornecedor', { sub: 'Os 10 maiores' })}
      ${cartao('gCentros', 'Saídas por centro de custo', { sub: 'Os 10 maiores' })}
      ${cartao('gEntradasObra', 'Entradas por obra', { sub: 'As 10 maiores', largo: true })}
      ${cartaoTabela('tPagamentos')}
      ${cartaoTabela('tRecebimentos')}
    </section>`;

  barrasH('gFornecedores', topN(agrupar(pg, 'fornecedor', 'valor_pago')), COR.saida);
  barrasH('gCentros', topN(agrupar(pg, 'centro_de_custo', 'valor_pago')), COR.saida);
  barrasH('gEntradasObra', topN(agrupar(rc, 'obra_nome', 'valor_recebido')), COR.entrada);

  tabela($('tPagamentos'), {
    titulo: 'Pagamentos realizados', linhas: pg, ordem: { campo: 'data_pagamento', dir: 'desc' },
    colunas: [
      { campo: 'data_pagamento', titulo: 'Pagamento', tipo: 'data' },
      { campo: 'obra_nome', titulo: 'Obra' },
      { campo: 'valor_pago', titulo: 'Valor pago', tipo: 'moeda', total: true },
      { campo: 'fornecedor', titulo: 'Fornecedor' },
      { campo: 'descricao', titulo: 'Descrição', longo: true },
      { campo: 'categoria', titulo: 'Categoria' },
      { campo: 'quem', titulo: 'Quem paga' },
      { campo: 'forma_pagamento', titulo: 'Forma', celular: false },
      { campo: 'numero_parcela', titulo: 'Parcela', tipo: 'num', celular: false },
    ],
  });
  tabela($('tRecebimentos'), {
    titulo: 'Recebimentos realizados', linhas: rc, ordem: { campo: 'data_recebimento', dir: 'desc' },
    colunas: [
      { campo: 'data_recebimento', titulo: 'Recebimento', tipo: 'data' },
      { campo: 'obra_nome', titulo: 'Obra' },
      { campo: 'valor_recebido', titulo: 'Valor recebido', tipo: 'moeda', total: true },
      { campo: 'cliente', titulo: 'Cliente' },
      { campo: 'descricao', titulo: 'Descrição', longo: true },
      { campo: 'forma_recebimento', titulo: 'Forma', celular: false },
      { campo: 'conta_bancaria', titulo: 'Conta', celular: false },
    ],
  });
}

// ------------------------------------------------------------ página: custo empresa x cliente

function paginaCustos(el) {
  const pg = pagamentosFiltrados();
  const ordemQuem = q => ({ Empresa: 0, Cliente: 1, 'Não informado': 9 }[q] ?? 5);
  const grupos = [...new Set(pg.map(r => r.quem))].sort((a, b) => ordemQuem(a) - ordemQuem(b) || a.localeCompare(b));
  const corQuem = (q, i) => {
    if (q === 'Empresa') return COR.empresa;
    if (q === 'Cliente') return COR.cliente;
    if (q === 'Não informado') return COR.neutro;
    if (/^cliente/i.test(q)) return '#E3B95C'; // ex.: "Cliente c/ reembolso"
    return PALETA[(i + 3) % PALETA.length];
  };
  const coresQuem = Object.fromEntries(grupos.map((q, i) => [q, corQuem(q, i)]));
  const totalQuem = agrupar(pg, 'quem', 'valor_pago');
  const total = soma(pg, 'valor_pago');
  const cartoesQuem = [...new Set(['Empresa', 'Cliente', ...grupos])].map(q => {
    const v = totalQuem.get(q) || 0;
    return kpi(`Custo ${esc(q.toLowerCase())}`, moeda(v), { cor: coresQuem[q] || COR.neutro, sub: total ? `${fmtPct.format(v / total)} do total` : '' });
  });

  el.innerHTML = `
    <section class="kpis">
      ${cartoesQuem.join('')}
      ${kpi('Custo total', moeda(total), { cor: COR.saldo, sub: `${pg.length} pagamentos` })}
    </section>
    <section class="grade">
      ${cartao('gQuemMes', 'Custo empresa × cliente por mês', { sub: 'Pagamentos realizados, separados pelo campo "Quem paga" do Sistema de Gestão', largo: true, alto: true })}
      ${cartao('gQuemParte', 'Participação no custo')}
      ${cartao('gQuemCategoria', 'Por categoria')}
      ${cartao('gQuemObra', 'Por obra', { largo: true })}
      ${cartaoTabela('tQuemObra')}
    </section>`;

  const meses = listaMeses(estado.f.de, estado.f.ate);
  const serieMensal = q => {
    const mapa = agrupar(pg.filter(r => r.quem === q), r => mesDe(r.data_pagamento), 'valor_pago');
    return meses.map(m => mapa.get(m) || 0);
  };
  if (!pg.length) vazio('gQuemMes');
  else grafico('gQuemMes', {
    legend: legenda, grid: grade, tooltip: dicaEixo,
    xAxis: eixoCategoria(meses.map(rotuloMes)), yAxis: eixoValor,
    series: grupos.map(q => ({ name: q, type: 'bar', stack: 'custo', barMaxWidth: 30, data: serieMensal(q), itemStyle: { color: coresQuem[q] } })),
  });

  rosca('gQuemParte', grupos.map(q => [q, totalQuem.get(q) || 0]), coresQuem);

  const empilharPor = (id, campo) => {
    const rotulos = topN(agrupar(pg, campo, 'valor_pago'), 10).map(([k]) => k).filter(k => k !== 'Outros');
    barrasEmpilhadasH(id, rotulos, grupos.map(q => {
      const mapa = agrupar(pg.filter(r => r.quem === q), campo, 'valor_pago');
      return { nome: q, cor: coresQuem[q], dados: rotulos.map(k => mapa.get(k) || 0) };
    }));
  };
  empilharPor('gQuemCategoria', 'categoria');
  empilharPor('gQuemObra', 'obra_nome');

  const porObra = new Map();
  for (const r of pg) {
    const linha = porObra.get(r.obra_nome) || { obra_nome: r.obra_nome, total: 0 };
    linha[r.quem] = (linha[r.quem] || 0) + (r.valor_pago || 0);
    linha.total += r.valor_pago || 0;
    porObra.set(r.obra_nome, linha);
  }
  tabela($('tQuemObra'), {
    titulo: 'Custo por obra', linhas: [...porObra.values()], ordem: { campo: 'total', dir: 'desc' },
    colunas: [
      { campo: 'obra_nome', titulo: 'Obra' },
      ...grupos.map(q => ({ campo: q, titulo: `Custo ${q.toLowerCase()}`, tipo: 'moeda', total: true })),
      { campo: 'total', titulo: 'Total', tipo: 'moeda', total: true },
      {
        campo: 'pct_cliente', titulo: '% cliente', tipo: 'pct', valor: r => (r.total ? (r.Cliente || 0) / r.total : null),
        total: ls => { const t = soma(ls, 'total'); return t ? soma(ls, 'Cliente') / t : null; },
      },
    ],
  });
}

// ------------------------------------------------------------ página: obras

// Uma linha por obra ativa (em andamento ou paralisada): barra do quanto já foi gasto do orçamento (custo),
// traço do quanto já foi medido e a estimativa de custo final. Primeiro as que pedem atenção.
function listaOrcamento(linhas) {
  if (!linhas.length) return '';
  const ordenadas = [...linhas].sort((a, b) => LEITURAS[a.leitura].ordem - LEITURAS[b.leitura].ordem || (b.consumo || 0) - (a.consumo || 0) || b.pago - a.pago);
  const escala = Math.min(2, Math.max(1, ...linhas.map(r => r.consumo || 0), ...linhas.map(r => (r.estimativa && r.orc_custo ? r.estimativa / r.orc_custo : 0))));
  const pos = v => `${(Math.min(v, escala) / escala) * 100}%`;
  const item = r => {
    const l = LEITURAS[r.leitura];
    const cab = `<div class="orc-cab"><strong>${esc(r.nome)}</strong><span class="chip-leitura"><i aria-hidden="true">${l.icone}</i>${l.rotulo}</span></div>`;
    if (r.leitura === 'sem') return `<li class="leitura-sem">${cab}<p class="orc-texto">Gastou ${moeda(r.pago)}. Sem orçamento no Sistema de Gestão.</p></li>`;
    const partes = [`Gastou ${moeda(r.pago)} de ${moeda(r.orc_custo)} (${fmtPct.format(r.consumo)}).`];
    if (r.avanco != null) partes.push(`Medido: ${fmtPct.format(Math.min(r.avanco, 1))} da obra.`);
    else partes.push('Sem medição lançada.');
    if (r.estimativa) partes.push(`No ritmo atual, deve fechar perto de ${moeda(r.estimativa)}.`);
    if (r.avanco != null && r.avanco < 0.3 && r.consumo > r.avanco * 2) partes.push('Confira se as medições estão em dia.');
    return `<li class="leitura-${r.leitura}">${cab}
      <div class="orc-barra" style="--orc:${pos(1)}">
        <i class="orc-gasto" style="width:${pos(r.consumo)}"></i>
        ${r.avanco != null ? `<b class="orc-medido" style="left:${pos(Math.min(r.avanco, 1))}" title="Medido: ${fmtPct.format(Math.min(r.avanco, 1))}"></b>` : ''}
      </div>
      <p class="orc-texto">${partes.join(' ')}</p>
    </li>`;
  };
  return `<div class="cartao largo">
    <h2>Orçamento das obras ativas</h2>
    <p class="sub">Obras em andamento e paralisadas, primeiro as que pedem atenção. A barra mostra quanto do orçamento de custo já foi gasto, e a linha vertical marca o fim dele. O traço escuro marca quanto da obra já foi medido: se a barra passa do traço, o gasto está na frente da obra. A estimativa divide o gasto pelo avanço medido.</p>
    <ul class="lista-orcamento">${ordenadas.map(item).join('')}</ul>
  </div>`;
}

// ------------------------------------------------------------ etapas de uma obra (página Obras)
// Etapa = 1º nível do orçamento (1, 2, 3...); subetapa = 2º nível (1.1, 1.2...: subetapas ou itens soltos).
// Para cada uma: orçado, gasto, medido e prazo do cronograma.
// - orçado: soma das folhas do orçamento abaixo dela;
// - gasto: pagamentos cujo item do orçamento está abaixo dela. Pagamento que só aponta a etapa vira, dentro dela,
//   "Pago na etapa, sem subetapa"; pagamento sem item nenhum vira "Sem etapa informada" (assim os totais batem);
// - medido: soma das medições abaixo dela ÷ orçamento de venda dela;
// - prazo: datas dela no cronograma (quando foram lançadas no Sistema de Gestão).
const partesIndice = indice => String(indice ?? '').split('.').map(x => x.trim()).filter(Boolean);
const prefixoIndice = (indice, n) => { const p = partesIndice(indice); return p.length >= n ? p.slice(0, n).join('.') : ''; };
const etapaDe = indice => prefixoIndice(indice, 1);
const compararIndice = (a, b) => a.localeCompare(b, 'pt-BR', { numeric: true });

// Soma, num nível do orçamento (1 = etapas, 2 = subetapas), o orçado, o medido, o gasto e o prazo de cada índice.
function agregarNivel(idObra, n) {
  const D = estado.D;
  const daObraId = r => r.id_obra === idObra;
  const grupos = new Map();
  const grupo = chave => {
    if (!grupos.has(chave)) grupos.set(chave, { seg: chave, nome: '', orc_custo: 0, orc_preco: 0, pago: 0, medido: 0, ini: '', fim: '', iniReal: '', fimReal: '' });
    return grupos.get(chave);
  };
  for (const r of (estado.tabelas?.orcamentos || []).filter(daObraId)) {
    if (partesIndice(r.indice).length === n) grupo(partesIndice(r.indice).join('.')).nome = String(r.descricao || '').replace(/\s+/g, ' ').trim();
  }
  for (const r of D.orcamentos.filter(daObraId)) {
    const k = prefixoIndice(r.indice, n);
    if (!k) continue;
    grupo(k).orc_custo += r.custo_total_item || 0;
    grupo(k).orc_preco += r.preco_total_item || 0;
  }
  for (const r of D.medicoes.filter(daObraId)) {
    const k = prefixoIndice(r.indice_item, n);
    if (k) grupo(k).medido += r.medicao_valor || 0;
  }
  const semNivel = new Map(); // pagamento que não chega a este nível, pelo nível de cima ('' = sem item nenhum)
  for (const r of D.pagamentos.filter(daObraId)) {
    const k = prefixoIndice(r.indice_item_orcamento, n);
    if (k) grupo(k).pago += r.valor_pago || 0;
    else {
      const acima = n > 1 ? prefixoIndice(r.indice_item_orcamento, n - 1) : '';
      semNivel.set(acima, (semNivel.get(acima) || 0) + (r.valor_pago || 0));
    }
  }
  for (const r of (estado.tabelas?.cronogramas || []).filter(daObraId)) {
    const k = partesIndice(r.indice).join('.');
    if (partesIndice(r.indice).length !== n || !grupos.has(k)) continue;
    Object.assign(grupos.get(k), {
      ini: r.data_inicio_planejado || '', fim: r.data_fim_planejado || '',
      iniReal: r.data_inicio_realizado || '', fimReal: r.data_fim_realizado || '',
    });
  }
  return { grupos, semNivel };
}

function completarEtapa(e, rotuloVazio) {
  return {
    ...e,
    etapa: `${e.seg}${e.seg.includes('.') ? '' : '.'} ${e.nome || (e.orc_custo ? rotuloVazio : 'Fora do orçamento')}`,
    consumo: e.orc_custo ? e.pago / e.orc_custo : null,
    avanco: e.orc_preco ? Math.min(e.medido / e.orc_preco, 1) : null,
    prazo: e.ini && e.fim ? `${dataBR(e.ini)} a ${dataBR(e.fim)}` : '',
    // concluída: com data de término no cronograma ou 100% medida (muita etapa termina sem a data lançada)
    situacaoPrazo: e.fimReal || (e.orc_preco && e.medido >= e.orc_preco * 0.999) ? 'Concluída'
      : e.fim && e.fim < HOJE ? 'Atrasada' : e.iniReal || e.medido ? 'Em andamento' : e.fim ? 'A iniciar' : '',
  };
}

const linhaSo = (etapa, pago, extra) => ({ etapa, pago, orc_custo: 0, consumo: null, avanco: null, prazo: '', situacaoPrazo: '', ...extra });
const temNumero = e => e.orc_custo || e.pago || e.medido;

// Etapas da obra, cada uma com as subetapas em `filhos`.
function numerosPorEtapa(idObra) {
  const n1 = agregarNivel(idObra, 1), n2 = agregarNivel(idObra, 2);
  const subs = [...n2.grupos.values()].filter(temNumero).sort((a, b) => compararIndice(a.seg, b.seg));
  const linhas = [...n1.grupos.values()].filter(temNumero).sort((a, b) => compararIndice(a.seg, b.seg)).map(e => {
    const filhos = subs.filter(f => f.seg.startsWith(`${e.seg}.`)).map(f => ({ ...completarEtapa(f, 'Subetapa sem nome'), sub: true }));
    const naEtapa = n2.semNivel.get(e.seg) || 0;
    if (filhos.length && naEtapa > 0.004) filhos.push(linhaSo('Pago na etapa, sem subetapa', naEtapa, { sub: true, semEtapa: true }));
    return { ...completarEtapa(e, 'Etapa sem nome'), filhos };
  });
  const semEtapa = n1.semNivel.get('') || 0;
  if (semEtapa > 0.004) linhas.push(linhaSo('Sem etapa informada', semEtapa, { semEtapa: true, filhos: [] }));
  return linhas;
}

// Obra escolhida no cartão de etapas e etapas abertas (só durante a visita; o filtro "Obra", quando usado, manda).
let etapaObraEscolhida = '';
const etapasAbertas = new Set();

function cartaoEtapas(el, linhasObras) {
  const comOrcamento = linhasObras.filter(r => r.orc_custo > 0);
  if (!comOrcamento.length) { el.remove(); return; }
  const prioridade = [...comOrcamento].sort((a, b) =>
    (emAndamento(b) - emAndamento(a)) || (LEITURAS[a.leitura].ordem - LEITURAS[b.leitura].ordem) || (b.pago - a.pago));
  const doFiltro = estado.f.obra && comOrcamento.find(r => String(r.id) === estado.f.obra);
  const escolhida = doFiltro || comOrcamento.find(r => String(r.id) === etapaObraEscolhida) || prioridade[0];
  const etapas = numerosPorEtapa(escolhida.id);
  const todas = etapas.flatMap(e => [e, ...e.filhos]);
  const totalPago = soma(etapas, 'pago');
  const comEtapa = totalPago - soma(etapas.filter(e => e.semEtapa), 'pago');
  const temPrazo = todas.some(e => e.prazo);
  const temMedicao = todas.some(e => e.medido);
  const comSubs = etapas.some(e => e.filhos.length);
  const porNome = (a, b) => String(a.nome).localeCompare(String(b.nome), 'pt-BR');
  const grupo = (rotulo, ls) => (ls.length ? `<optgroup label="${rotulo}">${ls.sort(porNome).map(r =>
    `<option value="${r.id}"${r.id === escolhida.id ? ' selected' : ''}>${esc(r.nome)}</option>`).join('')}</optgroup>` : '');

  el.innerHTML = `
    <div class="etapas-cab">
      <div>
        <h2>Etapas da obra</h2>
        <p class="sub">${etapas.filter(e => !e.semEtapa).length} etapas no orçamento.${comSubs ? ' Clique numa etapa para ver as subetapas.' : ''}${totalPago ? ` ${fmtPct.format(comEtapa / totalPago)} do gasto da obra tem a etapa informada no Sistema de Gestão.` : ''}${temMedicao ? '' : ' Sem medição lançada.'}${temPrazo ? '' : ' Sem prazos no cronograma.'}</p>
      </div>
      ${doFiltro ? '' : `<label class="etapas-obra">Obra
        <select id="fEtapaObra">${grupo('Em andamento e paralisadas', comOrcamento.filter(emAndamento))}${grupo('Outras', comOrcamento.filter(r => !emAndamento(r)))}</select>
      </label>`}
    </div>
    <div id="tEtapas"></div>`;
  $('fEtapaObra')?.addEventListener('change', e => { etapaObraEscolhida = e.target.value; cartaoEtapas(el, linhasObras); });

  const chave = e => `${escolhida.id}|${e.seg}`;
  const aberta = e => etapasAbertas.has(chave(e));
  const pctGasto = v => (v == null ? '<span class="apagado">—</span>'
    : `<span class="barra-pct"><i class="${v > 1 ? 'estouro' : ''}" style="width:${Math.min(v, 1) * 100}%"></i></span><span class="${v > 1 ? 'negativo' : ''}">${fmtPct.format(v)}</span>`);
  const nomeEtapa = (v, r) => {
    if (r.sub) return `<span class="nome-sub${r.semEtapa ? ' apagado' : ''}">${esc(v)}</span>`;
    if (r.semEtapa) return `<span class="apagado">${esc(v)}</span>`;
    if (!r.filhos.length) return `<span class="nome-etapa">${esc(v)}</span>`;
    return `<span class="nome-etapa"><span class="seta-etapa" aria-hidden="true">${aberta(r) ? '▾' : '▸'}</span>${esc(v)}</span>`;
  };
  const soEtapas = campo => ls => soma(ls.filter(r => !r.sub), campo);

  function desenhar(focar) {
    const linhas = etapas.flatMap(e => (aberta(e) ? [e, ...e.filhos] : [e]));
    tabela($('tEtapas'), {
      titulo: escolhida.nome, linhas, porPagina: 500, comBusca: false, ordenavel: false,
      classeLinha: r => (r.sub ? 'linha-sub' : r.filhos?.length ? `linha-etapa${aberta(r) ? ' aberta' : ''}` : ''),
      aoClicar: r => {
        if (r.sub || !r.filhos?.length) return;
        if (aberta(r)) etapasAbertas.delete(chave(r)); else etapasAbertas.add(chave(r));
        desenhar(r);
      },
      colunas: [
        { campo: 'etapa', titulo: 'Etapa', longo: true, html: nomeEtapa },
        { campo: 'orc_custo', titulo: 'Orçado (custo)', tipo: 'moeda', total: soEtapas('orc_custo') },
        { campo: 'pago', titulo: 'Gasto (pago)', tipo: 'moeda', total: soEtapas('pago') },
        {
          campo: 'consumo', titulo: '% gasto', tipo: 'pct', html: pctGasto,
          total: ls => { const o = soEtapas('orc_custo')(ls); return o ? soEtapas('pago')(ls) / o : null; },
        },
        ...(temMedicao ? [{ campo: 'avanco', titulo: 'Medido', tipo: 'pct' }] : []),
        ...(temPrazo ? [
          { campo: 'ini', titulo: 'Prazo planejado', html: (v, r) => esc(r.prazo), exportar: r => r.prazo },
          { campo: 'situacaoPrazo', titulo: 'Situação', html: v => (v === 'Atrasada' ? `<span class="negativo">${v}</span>` : esc(v || '')) },
        ] : []),
      ],
    });
    // linhas que abrem: leitores de tela sabem que expandem; o foco volta para a etapa clicada
    $('tEtapas').querySelectorAll('tr.linha-etapa').forEach(tr => tr.setAttribute('aria-expanded', tr.classList.contains('aberta')));
    $('tEtapas').querySelectorAll('tr.linha-sub, tbody tr:not(.linha-etapa)').forEach(tr => tr.removeAttribute('tabindex'));
    if (focar) $('tEtapas').querySelector(`tr[data-i="${linhas.indexOf(focar)}"]`)?.focus();
  }
  desenhar();
}

function paginaObras(el) {
  const D = estado.D;
  const obras = D.obras.filter(o => !estado.f.obra || String(o.id) === estado.f.obra);
  const linhas = numerosPorObra(obras);
  const totais = campo => soma(linhas, campo);
  const andamento = obras.filter(o => /andamento/i.test(o.status_obra || '')).length;

  el.innerHTML = `
    <section class="kpis">
      ${kpi('Obras', String(obras.length), { cor: COR.saldo, sub: `${andamento} em andamento` })}
      ${kpi('Orçamento (custo)', moeda(totais('orc_custo')), { cor: COR.orcado, sub: `Preço de venda: ${moeda(totais('orc_preco'))}` })}
      ${kpi('Realizado (pago)', moeda(totais('pago')), { cor: COR.realizado, sub: totais('orc_custo') ? `${fmtPct.format(totais('pago') / totais('orc_custo'))} do orçamento` : '' })}
      ${kpi('Recebido', moeda(totais('recebido')), { cor: COR.recebido, sub: `Faturado: ${moeda(totais('faturado'))}` })}
      ${kpi('Resultado de caixa', moeda(totais('resultado')), { cor: COR.saldo, classe: sinalClasse(totais('resultado')), sub: 'Recebido − pago' })}
    </section>
    <section class="grade">
      ${listaOrcamento(linhas.filter(emAndamento))}
      <div class="cartao largo" id="cEtapas"></div>
      ${cartao('gRealCategoria', 'Realizado por categoria', { sub: 'As 10 maiores', largo: true })}
      ${cartaoTabela('tObras')}
    </section>`;

  barrasH('gRealCategoria', topN(agrupar(D.pagamentos.filter(daObra), 'categoria', 'valor_pago')), COR.realizado);

  const totalConsumo = ls => { const o = soma(ls, 'orc_custo'); return o ? soma(ls, 'pago') / o : null; };
  cartaoEtapas($('cEtapas'), linhas);

  tabela($('tObras'), {
    titulo: 'Resumo por obra', linhas, ordem: { campo: 'pago', dir: 'desc' }, porPagina: 25,
    colunas: [
      { campo: 'codigo_obra', titulo: 'Código', celular: false },
      { campo: 'nome', titulo: 'Obra' },
      { campo: 'status_obra', titulo: 'Status' },
      { campo: 'orc_custo', titulo: 'Orçamento (custo)', tipo: 'moeda', total: true },
      { campo: 'pago', titulo: 'Realizado (pago)', tipo: 'moeda', total: true },
      {
        campo: 'consumo', titulo: '% do orçamento', tipo: 'pct', total: totalConsumo,
        html: v => (v == null ? '—' : `<span class="barra-pct"><i class="${v > 1 ? 'estouro' : ''}" style="width:${Math.min(v, 1) * 100}%"></i></span>${fmtPct.format(v)}`),
      },
      { campo: 'recebido', titulo: 'Recebido', tipo: 'moeda', total: true },
      { campo: 'resultado', titulo: 'Resultado de caixa', tipo: 'moeda', total: true, html: moedaColorida },
      { campo: 'cliente', titulo: 'Cliente', celular: false },
      { campo: 'orc_preco', titulo: 'Orçamento (venda)', tipo: 'moeda', total: true, celular: false },
      { campo: 'comprometido', titulo: 'Comprometido', tipo: 'moeda', total: true, celular: false },
      { campo: 'faturado', titulo: 'Faturado', tipo: 'moeda', total: true, celular: false },
      { campo: 'medido', titulo: 'Medido', tipo: 'moeda', total: true, celular: false },
    ],
  });
}

// ------------------------------------------------------------ página: contas em aberto

const FAIXAS = ['Vencido +90d', 'Vencido 61–90d', 'Vencido 31–60d', 'Vencido 1–30d', 'Vence 0–30d', 'Vence 31–60d', 'Vence 61–90d', 'Vence +90d'];

function faixaAtraso(d) {
  if (d > 90) return 0;
  if (d > 60) return 1;
  if (d > 30) return 2;
  if (d > 0) return 3;
  if (d >= -30) return 4;
  if (d >= -60) return 5;
  if (d >= -90) return 6;
  return 7;
}

const textoDias = d => {
  if (d == null) return '';
  if (d > 0) return `<span class="negativo">${d} dia${d > 1 ? 's' : ''} em atraso</span>`;
  if (d === 0) return 'Vence hoje';
  return `em ${-d} dia${d < -1 ? 's' : ''}`;
};

// ------------------------------------------------------------ agenda de pagamentos (Contas a pagar e a receber)
// O que vence em cada dia da semana (segunda a domingo), para quem paga as contas: as parcelas a pagar que ainda
// têm saldo, com fornecedor, obra e valor em aberto. As setas mudam de semana. Segue o filtro de obra e de status.
const DIAS_SEMANA = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado', 'Domingo'];
let semanaAgenda = null; // segunda-feira da semana mostrada (começa na semana de hoje)

function linhasDaAgenda(segunda) {
  const domingo = somarDias(segunda, 6);
  return estado.D.abertoPagar
    .filter(r => daObra(r) && r.data_vencimento && r.data_vencimento >= segunda && r.data_vencimento <= domingo)
    .sort((a, b) => a.data_vencimento.localeCompare(b.data_vencimento) || b.valor_aberto - a.valor_aberto);
}

function nomeDaSemana(segunda) {
  const atual = segundaDe(HOJE);
  if (segunda === atual) return 'Esta semana';
  if (segunda === somarDias(atual, 7)) return 'Semana que vem';
  if (segunda === somarDias(atual, -7)) return 'Semana passada';
  return `Semana ${semanaISO(segunda)}`;
}

function cartaoAgenda() {
  semanaAgenda ||= segundaDe(HOJE);
  const segunda = semanaAgenda, domingo = somarDias(segunda, 6);
  const linhas = linhasDaAgenda(segunda);
  const vencidas = estado.D.abertoPagar.filter(r => daObra(r) && r.dias > 0);
  const dias = DIAS_SEMANA.map((nome, i) => {
    const dia = somarDias(segunda, i);
    const doDia = linhas.filter(r => r.data_vencimento === dia);
    const classes = ['dia-agenda', dia === HOJE && 'hoje', !doDia.length && 'livre'].filter(Boolean).join(' ');
    return `<li class="${classes}">
      <div class="dia-cab"><strong>${nome}, ${diaMes(dia)}${dia === HOJE ? ' · hoje' : ''}</strong>
        <span>${doDia.length ? `${plural(doDia.length, 'parcela', 'parcelas')} · <b>${moeda(soma(doDia, 'valor_aberto'))}</b>` : 'nada vence'}</span></div>
      ${doDia.length ? `<ul>${doDia.map(r => `<li${dia < HOJE ? ' class="vencida"' : ''}>
        <span class="ag-quem">${esc(r.fornecedor || 'Fornecedor não informado')}<small>${esc(r.obra_nome)}${r.descricao ? ` · ${esc(r.descricao)}` : ''}${r.valor_baixado > 0.004 ? ' · paga em parte' : ''}</small></span>
        <span class="ag-valor">${moeda(r.valor_aberto)}</span></li>`).join('')}</ul>` : ''}
    </li>`;
  }).join('');
  return `<section class="cartao agenda" id="cAgenda">
    <div class="cartao-cab">
      <h2>Agenda de pagamentos</h2>
      <div class="semana-nav"><button type="button" data-semana="-7" aria-label="Semana anterior">‹</button><span>${nomeDaSemana(segunda)}, ${diaMes(segunda)} a ${diaMes(domingo)}</span><button type="button" data-semana="7" aria-label="Semana seguinte">›</button></div>
    </div>
    <p class="sub">O que vence em cada dia e ainda não foi pago, com o valor em aberto de cada parcela.</p>
    <div class="agenda-resumo">
      <span>${linhas.length ? `<b>${moeda(soma(linhas, 'valor_aberto'))}</b> em ${plural(linhas.length, 'parcela', 'parcelas')} nesta semana` : 'Nada a pagar nesta semana'}</span>
      ${vencidas.length ? `<span class="negativo">Já vencidas: ${plural(vencidas.length, 'parcela', 'parcelas')}, ${moeda(soma(vencidas, 'valor_aberto'))} (na tabela Contas a pagar)</span>` : ''}
      <span class="agenda-acoes">
        <button type="button" data-agenda="hoje"${segunda === segundaDe(HOJE) ? ' hidden' : ''}>Voltar para esta semana</button>
        <button type="button" data-agenda="csv"${linhas.length ? '' : ' disabled'}>Exportar CSV</button>
        <button type="button" data-agenda="imprimir">Imprimir</button>
      </span>
    </div>
    <ol class="dias-agenda">${dias}</ol>
  </section>`;
}

function ligarAgenda() {
  const cartaoAtual = $('cAgenda');
  cartaoAtual.addEventListener('click', e => {
    const botao = e.target.closest('button');
    if (!botao) return;
    if (botao.dataset.semana || botao.dataset.agenda === 'hoje') {
      semanaAgenda = botao.dataset.semana ? somarDias(semanaAgenda, +botao.dataset.semana) : segundaDe(HOJE);
      cartaoAtual.outerHTML = cartaoAgenda();
      ligarAgenda();
      $('cAgenda').querySelector(botao.dataset.semana ? `[data-semana="${botao.dataset.semana}"]` : '.semana-nav button')?.focus();
    } else if (botao.dataset.agenda === 'csv') {
      const linhas = linhasDaAgenda(semanaAgenda).map(r => ({ ...r, dia: DIAS_SEMANA[(new Date(Date.parse(r.data_vencimento)).getUTCDay() + 6) % 7] }));
      exportarCSV(`Agenda de pagamentos ${dataBR(semanaAgenda).replace(/\//g, '-')}`, [
        { campo: 'data_vencimento', titulo: 'Vencimento', tipo: 'data' }, { campo: 'dia', titulo: 'Dia' },
        { campo: 'fornecedor', titulo: 'Fornecedor' }, { campo: 'obra_nome', titulo: 'Obra' }, { campo: 'descricao', titulo: 'Descrição' },
        { campo: 'categoria', titulo: 'Categoria' }, { campo: 'numero_parcela', titulo: 'Parcela', tipo: 'num' },
        { campo: 'valor_parcela', titulo: 'Valor da parcela', tipo: 'moeda' }, { campo: 'valor_aberto', titulo: 'Em aberto', tipo: 'moeda' },
      ], linhas, (c, r) => r[c.campo]);
    } else if (botao.dataset.agenda === 'imprimir') {
      if (valoresOcultos) return avisar('Os valores estão escondidos: clique no olho, na barra de cima, antes de imprimir.');
      // Só a agenda vai para o papel, sempre no tema claro (ver "impressão da agenda" no estilo.css).
      document.documentElement.classList.add('imprimir-agenda');
      window.addEventListener('afterprint', () => document.documentElement.classList.remove('imprimir-agenda'), { once: true });
      window.print();
    }
  });
}

function paginaAbertas(el) {
  const ap = estado.D.abertoPagar.filter(daObra), ar = estado.D.abertoReceber.filter(daObra);
  const aVencer = ls => soma(ls.filter(r => !(r.dias > 0)), 'valor_aberto');
  const qtdVencidas = ls => ls.filter(r => r.dias > 0).length;
  const depois90 = ls => soma(ls.filter(r => r.dias != null && faixaAtraso(r.dias) === FAIXAS.length - 1), 'valor_aberto');

  el.innerHTML = `
    <section class="kpis">
      ${kpi('A receber vencido', moeda(vencido(ar)), { cor: COR.entrada, classe: vencido(ar) ? 'negativo' : '', sub: `${qtdVencidas(ar)} parcelas` })}
      ${kpi('A receber a vencer', moeda(aVencer(ar)), { cor: COR.entrada, sub: `${ar.length - qtdVencidas(ar)} parcelas` })}
      ${kpi('A pagar vencido', moeda(vencido(ap)), { cor: COR.saida, classe: vencido(ap) ? 'negativo' : '', sub: `${qtdVencidas(ap)} parcelas` })}
      ${kpi('A pagar a vencer', moeda(aVencer(ap)), { cor: COR.saida, sub: `${ap.length - qtdVencidas(ap)} parcelas` })}
    </section>
    ${cartaoAgenda()}
    <section class="grade">
      ${cartao('gAging', 'Parcelas em aberto por prazo', { sub: `Quanto está vencido e quanto vence nos próximos 90 dias. Depois disso vencem mais ${moeda(depois90(ap))} a pagar e ${moeda(depois90(ar))} a receber, fora do gráfico para não achatar as outras barras.`, largo: true })}
      ${cartaoTabela('tPagar')}
      ${cartaoTabela('tReceber')}
    </section>`;

  ligarAgenda();

  const porFaixa = ls => {
    const valores = FAIXAS.map(() => 0);
    for (const r of ls) if (r.dias != null) valores[faixaAtraso(r.dias)] += r.valor_aberto;
    return valores.slice(0, -1); // sem "Vence +90d" (vai no texto do cartão)
  };
  if (!ap.length && !ar.length) vazio('gAging', 'Nenhuma parcela em aberto');
  else grafico('gAging', {
    legend: legenda, grid: grade, tooltip: dicaEixo, yAxis: eixoValor,
    // Tela estreita (celular): rótulos inclinados, senão ficam um em cima do outro.
    xAxis: { ...eixoCategoria(FAIXAS.slice(0, -1)), axisLabel: { color: TINTA.suave, interval: 0, rotate: $('gAging').clientWidth < 640 ? 45 : 0 } },
    series: [
      { name: 'A receber', type: 'bar', barMaxWidth: 28, data: porFaixa(ar), itemStyle: { color: COR.entrada, borderRadius: [3, 3, 0, 0] } },
      { name: 'A pagar', type: 'bar', barMaxWidth: 28, data: porFaixa(ap), itemStyle: { color: COR.saida, borderRadius: [3, 3, 0, 0] } },
    ],
  });

  // Situação de cada parcela e uma ordem que põe primeiro as vencidas (mais antigas antes), depois as a vencer
  // (mais próximas antes) e por último as pagas (mais recentes antes).
  const situacao = r => {
    if (r.valor_aberto <= 0.004) return { tipo: 'paga', ordem: 2e6 + (r.data_baixa ? diasEntre(r.data_baixa, HOJE) : 9e5), texto: r.data_baixa ? `Paga em ${dataBR(r.data_baixa)}` : 'Paga' };
    const parcial = r.valor_baixado > 0.004 ? ' (paga em parte)' : '';
    if (r.dias > 0) return { tipo: r.dias > 90 ? 'vencida90' : 'vencida', ordem: -r.dias, texto: `Vencida há ${r.dias} dia${r.dias > 1 ? 's' : ''}${parcial}` };
    if (r.dias == null) return { tipo: 'avencer', ordem: 1.9e6, texto: `Sem vencimento${parcial}` };
    return { tipo: 'avencer', ordem: 1e6 - r.dias, texto: (r.dias === 0 ? 'Vence hoje' : `Vence em ${-r.dias} dia${r.dias < -1 ? 's' : ''}`) + parcial };
  };
  const comSituacao = ls => ls.map(r => { const sit = situacao(r); return { ...r, sit: sit.tipo, ordemSit: sit.ordem, textoSit: sit.texto }; });
  const filtroSituacao = (pagas) => ({
    rotulo: 'Situação',
    opcoes: [['todas', 'Todas'], ['aberto', 'Em aberto (vencidas e a vencer)'], ['vencida', 'Vencidas'], ['vencida90', 'Vencidas há mais de 90 dias'], ['avencer', 'A vencer'], ['paga', pagas]],
    teste: (r, v) => v === 'todas' || (v === 'aberto' ? r.sit !== 'paga' : v === 'vencida' ? r.sit === 'vencida' || r.sit === 'vencida90' : r.sit === v),
  });
  const colunaSituacao = {
    campo: 'ordemSit', titulo: 'Situação', tipo: 'num', esquerda: true, exportar: r => r.textoSit,
    html: (v, r) => (r.sit === 'paga' ? `<span class="situacao-paga">✓ ${esc(r.textoSit)}</span>`
      : r.sit.startsWith('vencida') ? `<span class="negativo">${esc(r.textoSit)}</span>` : esc(r.textoSit)),
  };
  const linhaVencida = r => (r.sit?.startsWith('vencida') ? 'vencido' : r.sit === 'paga' ? 'paga' : '');
  const pagar = comSituacao(estado.D.contasPagar.filter(daObra));
  const receber = comSituacao(estado.D.contasReceber.filter(daObra));
  tabela($('tPagar'), {
    titulo: 'Contas a pagar', linhas: pagar, ordem: { campo: 'ordemSit', dir: 'asc' }, classeLinha: linhaVencida,
    filtros: [filtroSituacao('Pagas')],
    colunas: [
      { campo: 'data_vencimento', titulo: 'Vencimento', tipo: 'data' },
      colunaSituacao,
      { campo: 'valor_parcela', titulo: 'Valor da parcela', tipo: 'moeda', total: true },
      { campo: 'valor_aberto', titulo: 'Em aberto', tipo: 'moeda', total: true },
      { campo: 'obra_nome', titulo: 'Obra' },
      { campo: 'fornecedor', titulo: 'Fornecedor' },
      { campo: 'descricao', titulo: 'Descrição', longo: true },
      { campo: 'categoria', titulo: 'Categoria' },
      { campo: 'numero_parcela', titulo: 'Parcela', tipo: 'num', celular: false },
      { campo: 'valor_baixado', titulo: 'Já pago', tipo: 'moeda', total: true, celular: false },
    ],
  });
  tabela($('tReceber'), {
    titulo: 'Contas a receber', linhas: receber, ordem: { campo: 'ordemSit', dir: 'asc' }, classeLinha: linhaVencida,
    filtros: [filtroSituacao('Recebidas')],
    colunas: [
      { campo: 'data_vencimento', titulo: 'Vencimento', tipo: 'data' },
      { ...colunaSituacao, html: (v, r) => colunaSituacao.html(v, { ...r, textoSit: r.textoSit.replace(/^Paga/, 'Recebida').replace('paga em parte', 'recebida em parte') }),
        exportar: r => r.textoSit.replace(/^Paga/, 'Recebida').replace('paga em parte', 'recebida em parte') },
      { campo: 'valor_parcela', titulo: 'Valor da parcela', tipo: 'moeda', total: true },
      { campo: 'valor_aberto', titulo: 'Em aberto', tipo: 'moeda', total: true },
      { campo: 'obra_nome', titulo: 'Obra' },
      { campo: 'cliente', titulo: 'Cliente' },
      { campo: 'descricao', titulo: 'Descrição', longo: true },
      { campo: 'numero_parcela', titulo: 'Parcela', tipo: 'num', celular: false },
      { campo: 'valor_baixado', titulo: 'Já recebido', tipo: 'moeda', total: true, celular: false },
    ],
  });
}

// ------------------------------------------------------------ página: portfólio de obras

// Acompanha as obras e os projetos ainda em estudo: fase do ciclo de vida, prazo de cada fase, decisão de
// portfólio (GO = seguir, HOLD = segurar, KILL = encerrar) e metas da semana. Junta duas fontes:
// - do Sistema de Gestão, sozinho: as obras, com status, responsável, orçado × realizado e datas do cronograma;
// - lançado aqui pelos editores, guardado à parte em /api/portfolio: no servidor local, em dados/portfolio.json;
//   no site publicado, no banco D1 do Cloudflare (functions/api/portfolio.js), cifrado com a senha do painel.
// Todos veem; só os editores alteram (o servidor confere, não só a tela).

const FASES_PADRAO = ['Prospecção', 'Viabilidade', 'Projeto', 'Legalização', 'Comercialização', 'Obra', 'Entrega e pós-obra']
  .map((nome, i) => ({ id: `f${i + 1}`, nome }));
let FASES = FASES_PADRAO; // as fases podem ser renomeadas e reordenadas em Configurações (os ids não mudam)
const TIPOS_PADRAO = ['Administração', 'Preço fechado', 'Incorporação'];
const DECISOES = ['GO', 'HOLD', 'KILL'];
let DIAS_ATENCAO = 15; // a fase entra em "atenção" quando faltam até N dias para o fim previsto (Configurações)
const SITUACOES = {
  atrasado: { ordem: 0, cor: '#A3412B', rotulo: 'Atrasado' },
  atencao: { ordem: 1, cor: '#BA820C', rotulo: 'Atenção' },
  no_prazo: { ordem: 2, cor: '#5B7000', rotulo: 'No prazo' },
  sem_prazo: { ordem: 3, cor: '#AEB0A7', rotulo: 'Sem prazo' },
  concluido: { ordem: 4, cor: '#51534A', rotulo: 'Concluído' },
  encerrado: { ordem: 5, cor: '#7A7C70', rotulo: 'Encerrado' },
};
// Ícones com formas diferentes (não só cor): exclamação, relógio, visto, tracejado, visto cheio, riscado.
const ICONE_SITUACAO = {
  atrasado: c => `<circle cx="8" cy="8" r="7" fill="${c}"/><path d="M8 4.3v4.4" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/><circle cx="8" cy="11.4" r="1.05" fill="#fff"/>`,
  atencao: c => `<circle cx="8" cy="8" r="7" fill="${c}"/><path d="M8 4.4V8.2l2.5 1.6" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  no_prazo: c => `<circle cx="8" cy="8" r="7" fill="${c}"/><path d="M4.8 8.2l2.2 2.2 4.2-4.4" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`,
  sem_prazo: c => `<circle cx="8" cy="8" r="6.2" stroke="${c}" stroke-width="1.6" stroke-dasharray="2.6 2.1"/>`,
  concluido: c => `<circle cx="8" cy="8" r="7" fill="${c}"/><path d="M4.8 8.2l2.2 2.2 4.2-4.4" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`,
  encerrado: c => `<circle cx="8" cy="8" r="6.3" stroke="${c}" stroke-width="1.5"/><path d="M4 12L12 4" stroke="${c}" stroke-width="1.5"/>`,
};
const iconeSituacao = s => `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true">${ICONE_SITUACAO[s](SITUACOES[s].cor)}</svg>`;

const port = {
  carregado: false, erro: null, conteudo: null, revisao: 0, editor: false, usuario: '',
  salvoEm: null, salvoPor: '', cifradoAntigo: null,
  // escolhas da tela (não são gravadas)
  filtro: 'ativos', vista: 'tabela', busca: '', fTipo: '', fResp: '', fDecisao: '', semana: '', cronoRolado: false,
  comOrcamento: false, // obras "Em Orçamento" do Sistema de Gestão ficam escondidas até marcar "Mostrar obras em orçamento"
};

// ---------- datas e textos
const somarDias = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;
const nomeCurto = quem => String(quem || '').split('@')[0];
const nomeFase = id => FASES.find(f => f.id === id)?.nome || '—';
const segundaDe = iso => somarDias(iso, -((new Date(Date.parse(iso)).getUTCDay() + 6) % 7));
function semanaISO(iso) {
  const t = new Date(Date.parse(iso));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 3); // quinta-feira da semana
  const q = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((t - q) / 864e5 - 3 + ((q.getUTCDay() + 6) % 7)) / 7);
}
const diaMes = iso => `${+iso.slice(8)} ${MESES[+iso.slice(5, 7) - 1]}`;
const normalTexto = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const novoId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
// "Bruno Almeida Costa" vira "Rodrigo Reis" (o nome inteiro aparece ao passar o mouse).
const nomeAbreviado = nome => { const p = String(nome || '').trim().split(/\s+/); return p.length > 2 ? `${p[0]} ${p.at(-1)}` : p.join(' '); };

// Fase de uma obra enquanto o editor não escolhe outra: tirada do status do Sistema de Gestão, só quando é clara.
const FASE_DO_STATUS = { andamento: 'f6', paralisado: 'f6', finalizado: 'f7' };
const ORDEM_STATUS = { andamento: 0, paralisado: 1, iniciar: 2, orcamento: 3, finalizado: 4 };
const CAMPOS_PRAZO = ['ini', 'fim', 'iniReal', 'fimReal'];
const FASES_FIXAS = ['f6', 'f7']; // usadas pela fase automática: podem ser renomeadas, não removidas

// ---------- dados gravados
function normalizarConfig(c) {
  let fases = Array.isArray(c?.fases)
    ? c.fases.filter(f => f && typeof f.id === 'string' && String(f.nome || '').trim()).map(f => ({ id: f.id, nome: String(f.nome).trim() }))
    : [];
  if (!fases.length) fases = FASES_PADRAO.map(f => ({ ...f }));
  for (const id of FASES_FIXAS) if (!fases.some(f => f.id === id)) fases.push({ ...FASES_PADRAO.find(f => f.id === id) });
  const lista = (v, padrao) => (Array.isArray(v) ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : padrao);
  const dias = Number.parseInt(c?.diasAtencao, 10);
  return {
    fases,
    diasAtencao: dias >= 1 && dias <= 120 ? dias : 15,
    tipos: lista(c?.tipos, [...TIPOS_PADRAO]),
    responsaveis: lista(c?.responsaveis, []),
  };
}

function normalizarPortfolio(c) {
  const config = normalizarConfig(c?.config);
  const projetos = Array.isArray(c?.projetos) ? c.projetos : [];
  const metas = {};
  for (const [semana, lista] of Object.entries(c?.metas && typeof c.metas === 'object' ? c.metas : {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(semana) || !Array.isArray(lista)) continue;
    const validas = lista.filter(m => m && m.id && String(m.texto || '').trim())
      .map(m => ({ id: m.id, texto: String(m.texto), resp: m.resp || '', ref: m.ref || '', feita: m.feita === true, de: m.de || '' }));
    if (validas.length) metas[semana] = validas;
  }
  return {
    versao: 1,
    config,
    metas,
    // Estado do "Resumo personalizado" (o arquivo original do portfólio), guardado como ele o monta.
    personalizado: c?.personalizado && typeof c.personalizado === 'object' && Array.isArray(c.personalizado.projetos) ? c.personalizado : null,
    projetos: projetos.filter(p => p && typeof p === 'object' && p.id).map(p => ({
      ...p,
      faseId: config.fases.some(f => f.id === p.faseId) ? p.faseId : '', // '' = automática (pelo status da obra)
      decisao: DECISOES.includes(p.decisao) ? p.decisao : '',
      prazos: p.prazos && typeof p.prazos === 'object' ? p.prazos : {},
      historico: Array.isArray(p.historico) ? p.historico : [],
      idObra: Number.isFinite(p.idObra) ? p.idObra : null,
    })),
  };
}

function aplicarConfig() {
  FASES = port.conteudo.config.fases;
  DIAS_ATENCAO = port.conteudo.config.diasAtencao;
}

// ---------- obras do Sistema de Gestão
// Datas da obra pelo cronograma do Sistema de Gestão (tabela "cronogramas"): o primeiro início e o último fim
// planejados; o fim realizado só quando todas as etapas com prazo terminaram. Vira a fase "Obra" do portfólio.
let cronogramaCache = { tabelas: null, mapa: new Map() };
function cronogramaObra(id) {
  if (cronogramaCache.tabelas !== estado.tabelas) {
    const mapa = new Map();
    for (const r of estado.tabelas?.cronogramas || []) {
      const c = mapa.get(r.id_obra) || { ini: '', fim: '', iniReal: '', fimReal: '', comPrazo: 0, concluidas: 0 };
      if (r.data_inicio_planejado && (!c.ini || r.data_inicio_planejado < c.ini)) c.ini = r.data_inicio_planejado;
      if (r.data_fim_planejado) {
        c.comPrazo++;
        if (r.data_fim_planejado > c.fim) c.fim = r.data_fim_planejado;
        if (r.data_fim_realizado) c.concluidas++;
      }
      if (r.data_inicio_realizado && (!c.iniReal || r.data_inicio_realizado < c.iniReal)) c.iniReal = r.data_inicio_realizado;
      if (r.data_fim_realizado && r.data_fim_realizado > c.fimReal) c.fimReal = r.data_fim_realizado;
      mapa.set(r.id_obra, c);
    }
    for (const c of mapa.values()) if (!c.comPrazo || c.concluidas < c.comPrazo) c.fimReal = '';
    cronogramaCache = { tabelas: estado.tabelas, mapa };
  }
  const c = cronogramaCache.mapa.get(id);
  const datas = c ? Object.fromEntries(CAMPOS_PRAZO.filter(k => c[k]).map(k => [k, c[k]])) : {};
  return Object.keys(datas).length ? datas : null;
}

// Obras do Sistema de Gestão (sem as obras-modelo) e o orçado × realizado de cada uma.
// Usa as tabelas inteiras: o filtro de status das outras páginas não muda o portfólio.
const obrasDoMaisControle = () => (estado.tabelas?.obras || []).filter(o => !ehModelo(o));
let financeiroCache = { tabelas: null };
function financeiroObra(id) {
  if (id == null || !estado.tabelas) return null;
  if (financeiroCache.tabelas !== estado.tabelas) {
    const t = estado.tabelas;
    financeiroCache = {
      tabelas: t,
      orcado: agrupar(folhas(t.orcamentos || [], 'indice', r => r.id_obra), r => r.id_obra, 'custo_total_item'),
      pago: agrupar(t.pagamentos || [], r => r.id_obra, 'valor_pago'),
    };
  }
  return { orcado: financeiroCache.orcado.get(id) || 0, pago: financeiroCache.pago.get(id) || 0 };
}

// ---------- linhas do portfólio
// Uma linha: a obra do Sistema de Gestão (se houver) com o que foi lançado no painel por cima.
// No projeto gravado ficam só os campos mudados aqui; o resto acompanha o Sistema de Gestão a cada atualização.
function itemPortfolio(p, o) {
  const cron = o ? cronogramaObra(o.id) : null;
  const prazos = structuredClone(p?.prazos || {});
  if (cron) prazos.f6 = { ...cron, ...(prazos.f6 || {}) };
  const faseAuto = o ? FASE_DO_STATUS[grupoStatus(o.status_obra)] || '' : '';
  return {
    chave: p ? p.id : `obra-${o.id}`, ref: o ? `obra:${o.id}` : `proj:${p.id}`, p, o, cron, faseAuto, prazos,
    nome: p?.nome || o?.nome || '',
    codigo: p?.codigo || (o?.codigo_obra != null ? String(o.codigo_obra) : ''),
    faseId: p?.faseId || faseAuto,
    decisao: p?.decisao || '',
    tipo: p?.tipo || '',
    responsavel: p?.responsavel || o?.responsavel_obra || '',
    termino: p?.termino || cron?.fim || '',
    statusMC: o?.status_obra || '',
    finalizada: !!o && grupoStatus(o.status_obra) === 'finalizado',
  };
}

// Todas as obras do Sistema de Gestão (menos as obras-modelo) + os projetos lançados só no painel.
function itensPortfolio() {
  const obras = obrasDoMaisControle();
  const ids = new Set(obras.map(o => o.id));
  const lancados = port.conteudo.projetos;
  const daObra = new Map(lancados.filter(p => ids.has(p.idObra)).map(p => [p.idObra, p]));
  const ordem = o => ORDEM_STATUS[grupoStatus(o.status_obra)] ?? 9;
  const obrasEmOrdem = [...obras].sort((a, b) => ordem(a) - ordem(b) || String(a.nome).localeCompare(String(b.nome), 'pt-BR'));
  return [
    ...lancados.filter(p => !ids.has(p.idObra)).map(p => itemPortfolio(p, null)),
    ...obrasEmOrdem.map(o => itemPortfolio(daObra.get(o.id) || null, o)),
  ];
}

// Situação do prazo da fase atual (mesma regra do arquivo original do portfólio).
function situacaoProjeto(v) {
  const idx = FASES.findIndex(f => f.id === v.faseId);
  const z = v.prazos[v.faseId] || {};
  const r = { idx, prazo: z, status: 'sem_prazo', dias: null, atraso: 0, pct: null, terminoProj: v.termino || '' };
  if (v.decisao === 'KILL') return { ...r, status: 'encerrado' };
  if (v.finalizada || (idx === FASES.length - 1 && z.fimReal)) return { ...r, status: 'concluido' };
  if (z.fim) {
    r.dias = diasEntre(z.fim, HOJE); // positivo: dias de atraso; negativo: dias que faltam
    if (r.dias > 0) { r.status = 'atrasado'; r.atraso = r.dias; }
    else r.status = -r.dias <= DIAS_ATENCAO ? 'atencao' : 'no_prazo';
    const ini = z.iniReal || z.ini; // tempo decorrido da fase, para a barrinha do Kanban
    if (ini) { const total = diasEntre(ini, z.fim) + 1; r.pct = total > 0 ? Math.min(1, Math.max(0, (diasEntre(ini, HOJE) + 1) / total)) : 1; }
  }
  // O atraso da fase empurra o término do projeto, quando ele é depois do fim da fase. (Se o término é o
  // próprio fim da fase, como nas obras em que ele vem do cronograma, fica a data planejada, em vermelho.)
  if (v.termino && r.atraso && v.termino > z.fim) r.terminoProj = somarDias(v.termino, r.atraso);
  return r;
}

function textoSituacao(c) {
  switch (c.status) {
    case 'atrasado': return `${plural(c.atraso, 'dia', 'dias')} de atraso`;
    case 'atencao': return c.dias === 0 ? 'vence hoje' : `vence em ${plural(-c.dias, 'dia', 'dias')}`;
    case 'no_prazo': return `faltam ${plural(-c.dias, 'dia', 'dias')}`;
    case 'sem_prazo': return c.idx < 0 ? 'sem fase definida' : 'sem prazo na fase';
    case 'concluido': return 'concluído';
    default: return 'encerrado';
  }
}

// Texto da fila de atenção, com o nome da fase: "Obra vencida há 12 dias".
function textoFila(v, c) {
  const f = nomeFase(v.faseId);
  if (c.status === 'atrasado') return `${f} vencida há ${plural(c.atraso, 'dia', 'dias')}`;
  return c.dias === 0 ? `${f} vence hoje` : `${f} vence em ${plural(-c.dias, 'dia', 'dias')}`;
}

// Ordem da fila: GO e sem decisão antes de HOLD; atrasados, depois os que vencem; mais urgente primeiro.
function prioridade(v, c) {
  const urgencia = c.status === 'atrasado' ? -c.atraso : c.dias != null ? -c.dias : 0;
  return (v.decisao === 'HOLD' ? 1e9 : 0) + SITUACOES[c.status].ordem * 1e7 + urgencia;
}

const chipDecisao = d => (d ? `<span class="decisao decisao-${d}">${d}</span>` : '<span class="decisao decisao-vazia">sem decisão</span>');
const fechada = c => c.status === 'concluido' || c.status === 'encerrado';

function filtrosSituacao() {
  return [
    { id: 'ativos', rotulo: 'Projetos ativos', cor: COR.saldo, teste: (v, c) => !fechada(c) },
    { id: 'atrasado', rotulo: 'Atrasados', cor: SITUACOES.atrasado.cor, teste: (v, c) => c.status === 'atrasado', sub: 'Fase com o prazo vencido' },
    { id: 'atencao', rotulo: `Vencem em até ${DIAS_ATENCAO} dias`, cor: SITUACOES.atencao.cor, teste: (v, c) => c.status === 'atencao', sub: 'Fim previsto da fase atual' },
    { id: 'no_prazo', rotulo: 'No prazo', cor: SITUACOES.no_prazo.cor, teste: (v, c) => c.status === 'no_prazo', sub: `Faltam mais de ${DIAS_ATENCAO} dias` },
    { id: 'sem_prazo', rotulo: 'Sem prazo definido', cor: SITUACOES.sem_prazo.cor, teste: (v, c) => c.status === 'sem_prazo', sub: 'Fase atual sem fim previsto' },
    { id: 'fechados', rotulo: 'Concluídos ou KILL', cor: SITUACOES.encerrado.cor, teste: (v, c) => fechada(c), sub: 'Obras finalizadas e projetos encerrados' },
  ];
}

// Indicador escolhido + busca + tipo, responsável e decisão.
function filtrarItens(todos) {
  const f = filtrosSituacao().find(x => x.id === port.filtro) || filtrosSituacao()[0];
  const busca = normalTexto(port.busca);
  return todos.filter(({ v, c }) => {
    if (!f.teste(v, c)) return false;
    if (busca && !normalTexto(`${v.codigo} ${v.nome} ${v.responsavel} ${v.statusMC}`).includes(busca)) return false;
    if (port.fTipo && v.tipo !== port.fTipo) return false;
    if (port.fResp && v.responsavel !== port.fResp) return false;
    if (port.fDecisao && (port.fDecisao === '_sem' ? v.decisao !== '' : v.decisao !== port.fDecisao)) return false;
    return true;
  });
}

const responsaveisConhecidos = todos => [...new Set([...port.conteudo.config.responsaveis, ...todos.map(({ v }) => v.responsavel)].filter(Boolean))]
  .sort((a, b) => a.localeCompare(b, 'pt-BR'));

// ---------- página
let listaPortfolio = []; // última lista calculada (para redesenhar só a vista ao buscar)

// Ponte do "Resumo personalizado": o arquivo original (dentro da página, mesma origem) lê e grava por aqui,
// no mesmo documento do portfólio. O servidor só aceita gravações dos editores.
let filaPersonalizado = Promise.resolve();
window.portfolioPersonalizado = {
  get editor() { return port.editor; },
  get usuario() { return port.usuario; },
  estado: () => (port.conteudo?.personalizado ? structuredClone(port.conteudo.personalizado) : null),
  // Janela aberta no quadro: a página escurece por inteiro (no mesmo tom do fundo da janela) e não rola.
  janela(aberta) { document.documentElement.classList.toggle('janela-quadro', !!aberta); },
  salvar(estadoNovo) {
    const copia = JSON.parse(JSON.stringify(estadoNovo));
    filaPersonalizado = filaPersonalizado.catch(() => {}).then(async () => {
      try {
        await salvarPortfolio(normalizarPortfolio({ ...port.conteudo, personalizado: copia }));
        return 'ok';
      } catch (falha) {
        if (falha instanceof ErroConflito) { enviarPersonalizado(); return 'conflito'; }
        throw falha;
      }
    });
    return filaPersonalizado;
  },
};
// Manda ao arquivo original os dados mais novos (quando outra pessoa salvou).
function enviarPersonalizado() {
  const quadro = document.querySelector('iframe.quadro-original');
  try { if (port.conteudo?.personalizado) quadro?.contentWindow?.receberEstado?.(structuredClone(port.conteudo.personalizado)); } catch { /* ainda carregando */ }
}
async function buscarNovidadesPersonalizado() {
  if (port.modo !== 'personalizado' || !port.carregado || estado.pagina !== 'portfolio' || document.hidden) return;
  const antes = port.revisao;
  await carregarPortfolio({ seMudou: true });
  if (port.revisao !== antes) enviarPersonalizado();
}

// Dois resumos na mesma página, escolhidos pelo botão do alto:
// - "Resumo da API": obras do Sistema de Gestão + o que os editores lançam (guardado em /api/portfolio);
// - "Resumo personalizado": o arquivo original do portfólio (public/portfolio-original.html) dentro de um
//   quadro. Os dados dele ficam no mesmo documento do /api/portfolio (campo "personalizado"), pela ponte acima:
//   todos veem, só os editores alteram.
const MODOS_PORTFOLIO = [['api', 'Resumo da API'], ['personalizado', 'Resumo personalizado']];
port.modo = 'personalizado'; // o resumo personalizado é o que abre primeiro

const barraModo = () => `<div class="modo-portfolio" role="group" aria-label="Tipo de resumo">${MODOS_PORTFOLIO.map(([id, rotulo]) =>
  `<button type="button" data-modo="${id}" aria-pressed="${port.modo === id}">${rotulo}</button>`).join('')}</div>`;

function ligarModo(el) {
  el.querySelectorAll('[data-modo]').forEach(b => b.addEventListener('click', () => {
    if (port.modo === b.dataset.modo) return;
    port.modo = b.dataset.modo;
    render();
  }));
}

// O quadro do resumo personalizado acompanha a altura do conteúdo dele: assim só existe a rolagem da página.
function ajustarAltura(quadro) {
  quadro.addEventListener('load', () => {
    const doc = quadro.contentDocument;
    if (!doc?.body) return;
    doc.documentElement.dataset.theme = document.documentElement.dataset.theme; // o tema do painel (ver aplicarTema)
    const medir =() => { quadro.style.height = `${Math.ceil(doc.body.getBoundingClientRect().height)}px`; };
    medir();
    new quadro.contentWindow.ResizeObserver(medir).observe(doc.body);
  });
}

function paginaPortfolio(el) {
  if (port.modo === 'personalizado' && port.carregado) {
    el.innerHTML = `<div class="portfolio">${barraModo()}
      <iframe class="quadro-original" src="portfolio-original.html" scrolling="no" title="Portfólio de obras: resumo personalizado"></iframe></div>`;
    ligarModo(el);
    ajustarAltura(el.querySelector('iframe.quadro-original'));
    return;
  }
  if (!port.carregado) {
    el.innerHTML = `<div class="portfolio">${barraModo()}${port.erro ? avisoPortfolio() : '<div class="carregando">Carregando o portfólio…</div>'}</div>`;
    ligarModo(el);
    ligarAvisoPortfolio(el);
    return;
  }
  port.semana ||= segundaDe(HOJE);
  // Obras "Em Orçamento" no Sistema de Gestão (sem fase nem prazo) ficam fora de tudo, até marcar para mostrar.
  const emOrcamentoMC = v => !!v.o && /or[cç]amento/i.test(v.statusMC || '');
  const completa = itensPortfolio().map(v => ({ v, c: situacaoProjeto(v) }));
  port.qtdOrcamento = completa.filter(({ v }) => emOrcamentoMC(v)).length;
  listaPortfolio = port.comOrcamento ? completa : completa.filter(({ v }) => !emOrcamentoMC(v));
  const todos = listaPortfolio;
  const filtros = filtrosSituacao();
  const contar = f => todos.filter(({ v, c }) => f.teste(v, c)).length;
  const ativos = todos.filter(({ c }) => !fechada(c));
  const porDecisao = d => ativos.filter(({ v }) => v.decisao === d).length;

  el.innerHTML = `<div class="portfolio">${barraModo()}
    <div class="bloco-kpis">
      <section class="kpis" aria-label="Filtrar pela situação do prazo">
        ${filtros.map(f => `
          <button type="button" class="kpi kpi-filtro" style="--cor:${f.cor}" data-filtro="${f.id}" aria-pressed="${f.id === port.filtro}">
            <span>${esc(f.rotulo)}</span><strong>${contar(f)}</strong>
            <small>${esc(f.id === 'ativos' ? `${porDecisao('GO')} GO · ${porDecisao('HOLD')} HOLD · ${porDecisao('')} sem decisão` : f.sub)}</small>
          </button>`).join('')}
      </section>
      ${barraSituacao(ativos)}
    </div>
    <section class="grade-portfolio">
      <div class="cartao" id="pFila">${cartaoFila(ativos)}</div>
      <div class="cartao" id="pMetas">${cartaoMetas(todos)}</div>
    </section>
    <section class="cartao largo" id="pQuadro">
      ${barraFerramentas(todos)}
      <div id="pVista"></div>
      <p class="rodape-portfolio">${rodapePortfolio()}</p>
    </section>
  </div>`;
  ligarModo(el);
  ligarPortfolio(el.querySelector('.portfolio'));
  desenharVista();
}

// Barra colorida com a proporção de cada situação entre os projetos ativos.
function barraSituacao(ativos) {
  const ordem = ['atrasado', 'atencao', 'no_prazo', 'sem_prazo'];
  const cont = Object.fromEntries(ordem.map(s => [s, ativos.filter(({ c }) => c.status === s).length]));
  if (!ativos.length) return '';
  return `<div class="barra-situacao" aria-hidden="true">${ordem.filter(s => cont[s]).map(s =>
    `<span class="seg-${s}" style="flex-grow:${cont[s]}" title="${esc(`${SITUACOES[s].rotulo}: ${cont[s]}`)}"></span>`).join('')}</div>`;
}

function cartaoFila(ativos) {
  const fila = ativos.filter(({ c }) => c.status === 'atrasado' || c.status === 'atencao')
    .sort((a, b) => prioridade(a.v, a.c) - prioridade(b.v, b.c) || b.c.idx - a.c.idx);
  const N = 8;
  const semDecisao = ativos.filter(({ v }) => !v.decisao).length;
  const semPrazo = ativos.filter(({ c }) => c.status === 'sem_prazo').length;
  const itens = fila.slice(0, N).map(({ v, c }) => `<li><button type="button" data-abrir="${esc(v.chave)}">
      ${iconeSituacao(c.status)}<span class="codigo-fila">${esc(v.codigo)}</span><span class="nome-fila">${esc(v.nome)}</span>
      <span class="motivo-fila situacao-${c.status}">${esc(textoFila(v, c))}</span>
      <span class="dir-fila">${chipDecisao(v.decisao)}<span class="resp-fila" title="${esc(v.responsavel)}">${esc(nomeAbreviado(v.responsavel).split(' ')[0])}</span></span>
    </button></li>`).join('');
  const pendencias = [
    semDecisao ? `<button type="button" class="link" data-port="sem-decisao">${plural(semDecisao, 'projeto sem decisão', 'projetos sem decisão')} GO/HOLD/KILL</button>` : '',
    semPrazo ? `<button type="button" class="link" data-port="sem-prazo">${plural(semPrazo, 'projeto sem prazo', 'projetos sem prazo')} na fase atual</button>` : '',
  ].filter(Boolean).join('');
  return `<div class="cartao-cab"><h2>Fila de atenção</h2>
      <span class="sub">${fila.length > N ? `${N} de ${fila.length}. <button type="button" class="link" data-port="ver-fila">Ver todos</button>` : fila.length ? 'em ordem de prioridade' : ''}</span></div>
    ${fila.length ? `<ol class="fila">${itens}</ol>`
      : `<p class="fila-vazia">Nenhum projeto atrasado ou vencendo nos próximos ${DIAS_ATENCAO} dias.</p>`}
    ${pendencias ? `<div class="pendencias">${pendencias}</div>` : ''}`;
}

function cartaoMetas(todos) {
  const sem = port.semana;
  const lista = port.conteudo.metas[sem] || [];
  const fim = somarDias(sem, 6);
  const rotulo = sem.slice(5, 7) === fim.slice(5, 7) ? `${+sem.slice(8)} a ${diaMes(fim)}` : `${diaMes(sem)} a ${diaMes(fim)}`;
  const atual = sem === segundaDe(HOJE);
  const feitas = lista.filter(m => m.feita).length;
  const ed = port.editor;
  const dis = ed ? '' : ' disabled';
  const resps = responsaveisConhecidos(todos);
  const projetos = todos.filter(({ c }) => c.status !== 'encerrado').map(({ v }) => v)
    .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  const opcao = (valor, texto, sel) => `<option value="${esc(valor)}"${valor === sel ? ' selected' : ''}>${esc(texto)}</option>`;
  const linhas = lista.map(m => {
    const refExiste = !m.ref || projetos.some(v => v.ref === m.ref) || todos.some(({ v }) => v.ref === m.ref);
    return `<li class="meta${m.feita ? ' feita' : ''}">
      <input type="checkbox" data-meta="${esc(m.id)}" data-campo="feita"${m.feita ? ' checked' : ''}${dis} aria-label="Concluída">
      <div class="meta-corpo">
        ${ed ? `<input class="meta-texto" data-meta="${esc(m.id)}" data-campo="texto" value="${esc(m.texto)}" maxlength="200" aria-label="Meta">`
          : `<span class="meta-texto">${esc(m.texto)}</span>`}
        <div class="meta-sub">
          <select data-meta="${esc(m.id)}" data-campo="resp" aria-label="Responsável"${dis}>${opcao('', 'Responsável', m.resp)}${[...new Set([...resps, m.resp].filter(Boolean))].map(r => opcao(r, r, m.resp)).join('')}</select>
          <select data-meta="${esc(m.id)}" data-campo="ref" aria-label="Obra ou projeto"${dis}>${opcao('', 'Sem obra', m.ref)}${refExiste ? '' : opcao(m.ref, '(removido)', m.ref)}${projetos.map(v => opcao(v.ref, v.nome, m.ref)).join('')}</select>
        </div>
      </div>
      ${ed ? `<button type="button" class="meta-remover" data-meta-del="${esc(m.id)}" aria-label="Remover meta">×</button>` : ''}
    </li>`;
  }).join('');
  const anteriores = port.conteudo.metas[somarDias(sem, -7)] || [];
  const trazidas = new Set(lista.map(m => m.de).filter(Boolean));
  const pendentes = anteriores.filter(m => !m.feita && !trazidas.has(m.id)).length;
  return `<div class="cartao-cab"><h2>Metas da semana</h2>
      <div class="semana-nav"><button type="button" data-semana="-7" aria-label="Semana anterior">‹</button>
        <span>${atual ? 'Esta semana, ' : ''}${rotulo}</span>
        <button type="button" data-semana="7" aria-label="Próxima semana">›</button></div></div>
    ${lista.length
      ? `<div class="metas-progresso"><span style="width:${Math.round(feitas / lista.length * 100)}%"></span></div>
         <p class="metas-conta">${feitas} de ${lista.length} concluídas</p><ul class="metas">${linhas}</ul>`
      : `<p class="metas-vazio">Nenhuma meta para esta semana.${ed ? ' Escreva a primeira abaixo e tecle Enter.' : ''}</p>`}
    ${ed ? `<form class="nova-meta"><input id="novaMeta" maxlength="200" placeholder="Nova meta da semana" aria-label="Nova meta" autocomplete="off"><button type="submit">Adicionar</button></form>` : ''}
    ${ed && pendentes ? `<button type="button" class="link trazer" data-port="trazer">Trazer ${plural(pendentes, 'meta pendente', 'metas pendentes')} da semana anterior</button>` : ''}`;
}

function barraFerramentas(todos) {
  const opcoes = (lista, sel, vazio) => `<option value="">${esc(vazio)}</option>` + lista.map(([v, t]) => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(t)}</option>`).join('');
  const tipos = [...new Set([...port.conteudo.config.tipos, ...todos.map(({ v }) => v.tipo)].filter(Boolean))];
  const resps = [...new Set(todos.map(({ v }) => v.responsavel).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const vistas = [['tabela', 'Tabela'], ['kanban', 'Kanban'], ['cronograma', 'Cronograma']];
  return `<div class="ferramentas">
    <div class="vistas" role="group" aria-label="Forma de ver">${vistas.map(([v, t]) => `<button type="button" data-vista="${v}" aria-pressed="${port.vista === v}">${t}</button>`).join('')}</div>
    <input type="search" id="pBusca" placeholder="Buscar obra, código ou responsável" value="${esc(port.busca)}" aria-label="Buscar">
    <select data-f="fTipo" aria-label="Tipo de contrato">${opcoes(tipos.map(t => [t, t]), port.fTipo, 'Todos os contratos')}</select>
    <select data-f="fResp" aria-label="Responsável">${opcoes(resps.map(r => [r, nomeAbreviado(r)]), port.fResp, 'Todos os responsáveis')}</select>
    <select data-f="fDecisao" aria-label="Decisão">${opcoes([['GO', 'GO'], ['HOLD', 'HOLD'], ['KILL', 'KILL'], ['_sem', 'Sem decisão']], port.fDecisao, 'Todas as decisões')}</select>
    ${port.qtdOrcamento ? `<label class="mostrar-orcamento"><input type="checkbox" id="pComOrcamento"${port.comOrcamento ? ' checked' : ''}> Mostrar obras em orçamento (${port.qtdOrcamento})</label>` : ''}
    <button type="button" class="link" data-port="limpar" hidden>Limpar</button>
    <span class="contagem" id="pContagem"></span>
    <span class="ferramentas-acoes">
      ${port.editor ? '<button type="button" class="botao-acao" data-port="novo">Novo projeto</button>' : ''}
      <button type="button" class="botao-secundario" data-port="exportar">Exportar Excel</button>
      ${port.editor ? '<button type="button" class="botao-secundario" data-port="importar">Importar Excel</button><button type="button" class="botao-secundario" data-port="config">Configurações</button>' : ''}
    </span>
  </div>`;
}

const acharItem = chave => listaPortfolio.find(({ v }) => v.chave === chave)?.v;

function ligarPortfolio(raiz) {
  const irParaQuadro = () => $('pQuadro')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('pComOrcamento')?.addEventListener('change', e => { port.comOrcamento = e.target.checked; render(true); });
  raiz.addEventListener('click', e => {
    const alvo = e.target.closest('[data-filtro], [data-port], [data-abrir], [data-vista], [data-semana], [data-meta-del]');
    if (!alvo || alvo.disabled) return;
    const d = alvo.dataset;
    if (d.filtro) { port.filtro = d.filtro === port.filtro ? 'ativos' : d.filtro; return render(true); }
    if (d.vista) { port.vista = d.vista; port.cronoRolado = false; return render(true); }
    if (d.semana) { port.semana = somarDias(port.semana, +d.semana); return render(true); }
    if (d.abrir) { const v = acharItem(d.abrir); if (v) abrirProjeto(v); return; }
    if (d.metaDel) {
      return mudar(c => { const l = c.metas[port.semana] || []; const i = l.findIndex(m => m.id === d.metaDel); if (i < 0) return false; l.splice(i, 1); }, 'Meta removida');
    }
    switch (d.port) {
      case 'ver-fila': Object.assign(port, { vista: 'tabela', filtro: 'ativos' }); render(true); return irParaQuadro();
      case 'sem-decisao': Object.assign(port, { vista: 'tabela', filtro: 'ativos', fDecisao: '_sem' }); render(true); return irParaQuadro();
      case 'sem-prazo': Object.assign(port, { vista: 'tabela', filtro: 'sem_prazo' }); render(true); return irParaQuadro();
      case 'limpar': Object.assign(port, { busca: '', fTipo: '', fResp: '', fDecisao: '' }); return render(true);
      case 'novo': return abrirProjeto(null);
      case 'exportar': return exportarExcel(false);
      case 'importar': return abrirImportacao();
      case 'config': return abrirConfiguracoes();
      case 'trazer': return mudar(c => {
        const atual = (c.metas[port.semana] ||= []);
        const ja = new Set(atual.map(m => m.de));
        const pendentes = (c.metas[somarDias(port.semana, -7)] || []).filter(m => !m.feita && !ja.has(m.id));
        if (!pendentes.length) return false;
        pendentes.forEach(m => atual.push({ id: novoId(), texto: m.texto, resp: m.resp, ref: m.ref, feita: false, de: m.id }));
      }, 'Metas pendentes trazidas');
    }
  });
  raiz.addEventListener('change', e => {
    const t = e.target;
    if (t.dataset.f) {
      port[t.dataset.f] = t.value;
      if (t.dataset.f === 'fDecisao' && t.value === 'KILL') port.filtro = 'fechados'; // KILL fica em "Concluídos ou KILL"
      return render(true);
    }
    if (t.dataset.meta) {
      const { meta: id, campo } = t.dataset;
      const valor = t.type === 'checkbox' ? t.checked : campo === 'texto' ? t.value.trim() : t.value;
      return mudar(c => {
        const l = c.metas[port.semana] || [];
        const m = l.find(x => x.id === id);
        if (!m || m[campo] === valor) return false;
        if (campo === 'texto' && !valor) l.splice(l.indexOf(m), 1); // apagar o texto remove a meta
        else m[campo] = valor;
      });
    }
  });
  raiz.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.matches('.meta-texto')) { e.preventDefault(); e.target.blur(); }
  });
  raiz.addEventListener('submit', e => {
    e.preventDefault();
    const campo = e.target.querySelector('#novaMeta');
    const texto = campo?.value.trim();
    if (!texto) return;
    mudar(c => { (c.metas[port.semana] ||= []).push({ id: novoId(), texto, resp: '', ref: '', feita: false, de: '' }); })
      .then(() => $('novaMeta')?.focus());
  });
  let espera;
  raiz.querySelector('#pBusca').addEventListener('input', e => {
    clearTimeout(espera);
    espera = setTimeout(() => { port.busca = e.target.value; desenharVista(); }, 150);
  });
}

function desenharVista() {
  const el = $('pVista');
  if (!el) return;
  const visiveis = filtrarItens(listaPortfolio);
  document.querySelector('.ferramentas [data-port="limpar"]').hidden = !(port.busca || port.fTipo || port.fResp || port.fDecisao);
  $('pContagem').textContent = visiveis.length === listaPortfolio.length
    ? plural(listaPortfolio.length, 'obra ou projeto', 'obras e projetos')
    : `${visiveis.length} de ${listaPortfolio.length}`;
  if (port.vista === 'kanban') return vistaKanban(el, visiveis);
  if (port.vista === 'cronograma') return vistaCronograma(el, visiveis);
  return vistaTabela(el, visiveis);
}

function vistaTabela(el, itens) {
  el.innerHTML = '<div id="tPortfolio"></div>';
  const linhas = itens.map(({ v, c }) => {
    const fin = financeiroObra(v.o?.id ?? v.p?.idObra ?? null);
    return {
      v, c, codigo: v.codigo, nome: v.nome, statusMC: v.statusMC, tipo: v.tipo, fase: c.idx, prioridade: prioridade(v, c),
      terminoProj: c.terminoProj, decisao: v.decisao, responsavel: v.responsavel,
      orcado: fin ? fin.orcado : null, pago: fin ? fin.pago : null,
      consumo: fin && fin.orcado ? fin.pago / fin.orcado : null,
    };
  });
  const totalConsumo = ls => { const o = soma(ls, 'orcado'); return o ? soma(ls, 'pago') / o : null; };
  tabela($('tPortfolio'), {
    titulo: 'Obras e projetos', linhas, ordem: { campo: 'prioridade', dir: 'asc' }, porPagina: 30, comBusca: false, cartoesNoCelular: false,
    vazio: listaPortfolio.length ? 'Nenhuma obra ou projeto com estes filtros' : 'Nenhuma obra ou projeto ainda',
    aoClicar: r => abrirProjeto(r.v),
    classeLinha: r => `situacao-${r.c.status}`,
    colunas: [
      { campo: 'codigo', titulo: 'Código' },
      { campo: 'nome', titulo: 'Obra / projeto', longo: true, html: v => `<strong class="nome-projeto">${esc(v)}</strong>` },
      {
        campo: 'statusMC', titulo: 'Status no Sistema de Gestão',
        html: v => (v ? esc(v) : '<span class="apagado">fora do Sistema de Gestão</span>'), exportar: r => r.statusMC || 'fora do Sistema de Gestão',
      },
      { campo: 'tipo', titulo: 'Contrato', html: v => (v ? esc(v) : '<span class="apagado">—</span>') },
      {
        campo: 'fase', titulo: 'Fase', tipo: 'num', esquerda: true,
        html: (v, r) => (v < 0 ? '<span class="apagado">a definir</span>'
          : `<span class="fase"${r.v.p?.faseId ? '' : ' title="Pelo status no Sistema de Gestão"'}><b>${v + 1}</b>${esc(FASES[v].nome)}</span>`),
        exportar: r => (r.fase < 0 ? 'a definir' : `${r.fase + 1}. ${FASES[r.fase].nome}`),
      },
      {
        campo: 'prioridade', titulo: 'Situação do prazo', tipo: 'num', esquerda: true,
        html: (v, r) => `<span class="situacao">${iconeSituacao(r.c.status)}${esc(textoSituacao(r.c))}</span>`, exportar: r => textoSituacao(r.c),
      },
      {
        campo: 'terminoProj', titulo: 'Término previsto', tipo: 'data',
        html: (v, r) => (r.c.atraso && v
          ? `<span class="negativo" title="${v === r.v.termino ? `Fase atrasada ${plural(r.c.atraso, 'dia', 'dias')}` : `Término original: ${esc(dataBR(r.v.termino))}, mais ${plural(r.c.atraso, 'dia', 'dias')} de atraso`}">${esc(dataBR(v))}</span>`
          : esc(dataBR(v))),
      },
      { campo: 'decisao', titulo: 'Decisão', html: chipDecisao, exportar: r => r.decisao || 'Sem decisão' },
      { campo: 'responsavel', titulo: 'Responsável', html: v => `<span title="${esc(v)}">${esc(nomeAbreviado(v))}</span>` },
      { campo: 'orcado', titulo: 'Orçamento (custo)', tipo: 'moeda', total: true },
      { campo: 'pago', titulo: 'Realizado (pago)', tipo: 'moeda', total: true },
      {
        campo: 'consumo', titulo: '% do orçamento', tipo: 'pct', total: totalConsumo,
        html: v => (v == null ? '—' : `<span class="barra-pct"><i class="${v > 1 ? 'estouro' : ''}" style="width:${Math.min(v, 1) * 100}%"></i></span>${fmtPct.format(v)}`),
      },
    ],
  });
}

// Kanban: uma coluna por fase; os editores arrastam o cartão para mudar a fase.
function vistaKanban(el, itens) {
  const semFase = itens.some(({ c }) => c.idx < 0);
  const colunas = [...(semFase ? [{ id: '', nome: 'Fase a definir', n: '–' }] : []), ...FASES.map((f, i) => ({ ...f, n: i + 1 }))];
  const ed = port.editor;
  el.innerHTML = `<div class="kanban">${colunas.map(col => {
    const doCol = itens.filter(({ v, c }) => (col.id ? v.faseId === col.id : c.idx < 0))
      .sort((a, b) => prioridade(a.v, a.c) - prioridade(b.v, b.c));
    const atrasados = doCol.filter(({ c }) => c.status === 'atrasado').length;
    const atencao = doCol.filter(({ c }) => c.status === 'atencao').length;
    const alerta = [atrasados ? `<span class="negativo">${plural(atrasados, 'atrasado', 'atrasados')}</span>` : '',
      atencao ? `<span class="atencao">${atencao} em atenção</span>` : ''].filter(Boolean).join(', ');
    return `<div class="kanban-coluna">
      <header><span class="kanban-n">${col.n}</span><h3 title="${esc(col.nome)}">${esc(col.nome)}</h3><span class="kanban-qtd">${doCol.length}</span></header>
      <div class="kanban-alerta">${alerta}</div>
      <div class="kanban-corpo" data-soltar="${esc(col.id)}">${doCol.map(({ v, c }) => `
        <div class="ficha-kanban st-${c.status} d-${v.decisao || 'vazio'}" role="button" tabindex="0" data-abrir="${esc(v.chave)}"${ed ? ' draggable="true"' : ''}
             aria-label="${esc(`${v.codigo} ${v.nome}, ${textoSituacao(c)}`)}">
          <span class="ficha-l1"><span class="codigo-fila">${esc(v.codigo)}</span>${chipDecisao(v.decisao)}</span>
          <span class="ficha-nome">${esc(v.nome)}</span>
          <span class="situacao">${iconeSituacao(c.status)}${esc(textoSituacao(c))}</span>
          ${c.pct != null ? `<span class="ficha-barra" title="Tempo decorrido da fase"><span style="width:${Math.round(c.pct * 100)}%"></span></span>` : ''}
          <span class="ficha-l4"><span>${esc(v.tipo || v.statusMC)}</span><span class="resp-fila" title="${esc(v.responsavel)}">${esc(nomeAbreviado(v.responsavel))}</span></span>
        </div>`).join('') || `<div class="kanban-vazia">${ed && col.id ? 'Arraste um projeto para cá' : 'Nenhum'}</div>`}</div>
    </div>`;
  }).join('')}</div>`;

  const quadro = el.querySelector('.kanban');
  quadro.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.ficha-kanban')) { e.preventDefault(); e.target.click(); }
  });
  if (!ed) return;
  let arrastando = null;
  const limpar = () => quadro.querySelectorAll('.alvo').forEach(x => x.classList.remove('alvo'));
  quadro.addEventListener('dragstart', e => {
    const ficha = e.target.closest('.ficha-kanban');
    if (!ficha) return;
    arrastando = ficha.dataset.abrir;
    ficha.classList.add('arrastando');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', arrastando); } catch { /* alguns navegadores */ }
  });
  quadro.addEventListener('dragend', () => { arrastando = null; limpar(); quadro.querySelectorAll('.arrastando').forEach(x => x.classList.remove('arrastando')); });
  quadro.addEventListener('dragover', e => {
    const zona = e.target.closest('[data-soltar]');
    if (!zona || !arrastando) return;
    e.preventDefault();
    if (!zona.classList.contains('alvo')) { limpar(); zona.classList.add('alvo'); }
  });
  quadro.addEventListener('drop', e => {
    const zona = e.target.closest('[data-soltar]');
    if (!zona || !arrastando) return;
    e.preventDefault();
    const v = acharItem(arrastando);
    arrastando = null;
    limpar();
    if (v) moverFase(v, zona.dataset.soltar);
  });
}

// Projeto gravado de uma linha; numa obra do Sistema de Gestão ainda sem nada lançado, cria o registro.
function novoProjeto(o) {
  return {
    id: novoId(), codigo: o ? '' : proximoCodigo(), nome: '', idObra: o ? o.id : null,
    tipo: o ? '' : port.conteudo.config.tipos[0] || '', faseId: o ? '' : FASES[0].id,
    decisao: '', responsavel: '', inicio: '', termino: '', obs: '', prazos: {}, historico: [],
  };
}
function lancadoPara(conteudo, v) {
  let p = v.p ? conteudo.projetos.find(x => x.id === v.p.id) : conteudo.projetos.find(x => v.o && x.idObra === v.o.id);
  if (!p) {
    p = novoProjeto(v.o);
    p.historico.push({ data: HOJE, em: new Date().toISOString(), tipo: 'criado', por: port.usuario });
    conteudo.projetos.push(p);
  }
  return p;
}

function moverFase(v, para) {
  const destino = para || v.faseAuto;
  if (!para && !v.o) return; // "Fase a definir" só existe para obras do Sistema de Gestão
  if (v.faseId === destino && (v.p?.faseId || '') === para) return;
  mudar(c => {
    const p = lancadoPara(c, v);
    p.faseId = para;
    if (v.faseId !== destino) mudarFase(p, v.faseId, destino);
  }, `${v.nome}: ${para ? nomeFase(para) : 'fase pelo status do Sistema de Gestão'}`);
}

// Cronograma: barras de cada fase no tempo, com a linha de hoje, o executado e o atraso.
function vistaCronograma(el, itens) {
  const temData = v => FASES.some(f => { const z = v.prazos[f.id]; return z && CAMPOS_PRAZO.some(k => z[k]); });
  const comDatas = itens.filter(({ v }) => temData(v))
    .sort((a, b) => b.c.idx - a.c.idx || a.v.nome.localeCompare(b.v.nome, 'pt-BR'));
  const semDatas = itens.length - comDatas.length;
  if (!comDatas.length) {
    el.innerHTML = `<div class="vazio-bloco">Nenhuma obra ou projeto com datas nestes filtros. As datas vêm do cronograma do Sistema de Gestão (fase Obra) ou dos prazos lançados na ficha de cada um.</div>`;
    return;
  }
  let min = HOJE, max = HOJE;
  const considerar = d => { if (d) { if (d < min) min = d; if (d > max) max = d; } };
  comDatas.forEach(({ v, c }) => { considerar(v.termino); considerar(c.terminoProj); FASES.forEach(f => CAMPOS_PRAZO.forEach(k => considerar(v.prazos[f.id]?.[k]))); });
  const limite0 = somarDias(HOJE, -365 * 3), limite1 = somarDias(HOJE, 365 * 4);
  if (min < limite0) min = limite0;
  if (max > limite1) max = limite1;
  min = `${min.slice(0, 7)}-01`;
  max = `${somarMes(max.slice(0, 7), 2)}-01`;
  const PX = 3;
  const x = d => diasEntre(min, d) * PX;
  const largura = x(max);
  const ROT = window.innerWidth <= 760 ? 150 : 240;
  let meses = '', grade = '';
  for (let m = min.slice(0, 7); `${m}-01` < max; m = somarMes(m, 1)) {
    const ano = m.endsWith('-01') || m === min.slice(0, 7);
    meses += `<span class="${ano ? 'ano' : ''}" style="left:${x(`${m}-01`)}px">${MESES[+m.slice(5) - 1]}${ano ? ` ${m.slice(0, 4)}` : ''}</span>`;
    grade += `<i style="left:${x(`${m}-01`)}px"></i>`;
  }
  const linhas = comDatas.map(({ v, c }) => {
    let barras = '';
    FASES.forEach((f, i) => {
      const z = v.prazos[f.id];
      if (!z) return;
      const atual = f.id === v.faseId;
      const tipo = c.status === 'encerrado' || i < c.idx ? 'passada' : atual ? 'atual' : 'futura';
      if (z.ini && z.fim && z.fim >= z.ini) {
        const w = Math.max(3, (diasEntre(z.ini, z.fim) + 1) * PX - 2);
        let dica = `${v.codigo} ${v.nome}\nFase ${i + 1}, ${f.nome}${atual ? ' (fase atual)' : ''}\nPrevisto: ${dataBR(z.ini)} a ${dataBR(z.fim)}`;
        if (z.iniReal || z.fimReal) dica += `\nReal: ${dataBR(z.iniReal) || '—'} a ${z.fimReal ? dataBR(z.fimReal) : 'em andamento'}`;
        if (z.fimReal) { const d = diasEntre(z.fim, z.fimReal); dica += `\nDesvio: ${d > 0 ? `${d} dias de atraso` : d < 0 ? `${-d} dias adiantado` : 'no prazo'}`; }
        else if (atual && c.atraso) dica += `\nDesvio: ${c.atraso} dias de atraso até hoje`;
        barras += `<span class="cr-barra ${tipo}" style="left:${x(z.ini)}px;width:${w}px" title="${esc(dica)}">${w >= 14 ? i + 1 : ''}</span>`;
        if (atual && c.status === 'atrasado') barras += `<span class="cr-atraso" style="left:${x(z.fim) + PX}px;width:${Math.min(c.atraso * PX, largura - x(z.fim))}px" title="${esc(`${v.nome}\n${f.nome}: ${c.atraso} dias de atraso`)}"></span>`;
      }
      if (z.iniReal) {
        const fimReal = z.fimReal || (atual ? HOJE : null);
        if (fimReal && fimReal >= z.iniReal) barras += `<span class="cr-real" style="left:${x(z.iniReal)}px;width:${Math.max(2, (diasEntre(z.iniReal, fimReal) + 1) * PX - 2)}px"></span>`;
      }
    });
    return `<div class="cr-linha${c.status === 'encerrado' ? ' encerrado' : ''}">
      <div class="cr-rotulo" style="width:${ROT}px"><button type="button" data-abrir="${esc(v.chave)}" title="${esc(v.nome)}">${iconeSituacao(c.status)}<span class="codigo-fila">${esc(v.codigo)}</span><span class="cr-nome">${esc(v.nome)}</span></button></div>
      <div class="cr-trilha" style="width:${largura}px">${barras}</div></div>`;
  }).join('');
  el.innerHTML = `<div class="cronograma"><div class="cr-rolagem" id="crRolagem"><div class="cr-grade" style="width:${ROT + largura}px">
      <div class="cr-linhas-mes" style="left:${ROT}px;width:${largura}px">${grade}</div>
      <div class="cr-cab"><div class="cr-rotulo" style="width:${ROT}px">Obra / projeto</div><div class="cr-meses" style="width:${largura}px">${meses}<b class="cr-hoje-rotulo" style="left:${x(HOJE)}px">Hoje</b></div></div>
      ${linhas}
      <div class="cr-hoje" style="left:${ROT + x(HOJE)}px"></div>
    </div></div>
    <div class="cr-legenda"><span><i class="amostra passada"></i>Fase concluída</span><span><i class="amostra atual"></i>Fase atual</span><span><i class="amostra futura"></i>Fase futura (previsto)</span>
      <span><i class="amostra real"></i>Execução real</span><span><i class="amostra atraso"></i>Atraso até hoje</span>
      <p>Número na barra = fase: ${FASES.map((f, i) => `${i + 1} ${esc(f.nome)}`).join(', ')}.${semDatas ? ` ${plural(semDatas, 'obra ou projeto sem datas não aparece', 'obras e projetos sem datas não aparecem')} aqui.` : ''}</p></div></div>`;
  const rolagem = $('crRolagem');
  if (!port.cronoRolado) { rolagem.scrollLeft = Math.max(0, x(HOJE) - (rolagem.clientWidth - ROT) * 0.3); port.cronoRolado = true; }
}

function rodapePortfolio() {
  const partes = [];
  if (port.salvoEm) {
    const quando = new Date(port.salvoEm).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    partes.push(`Última alteração em ${quando}${port.salvoPor ? `, por ${esc(nomeCurto(port.salvoPor))}` : ''}.`);
  }
  return partes.join(' ');
}

// Tela de quando o portfólio não abre. O caso "senha antiga" acontece depois de trocar a senha do painel:
// os dados guardados continuam cifrados com a senha anterior até um editor digitá-la uma vez.
function avisoPortfolio() {
  if (port.erro === 'senha-antiga') {
    return `<div class="cartao aviso-portfolio">
      <h2>O portfólio foi salvo com a senha anterior do painel</h2>
      ${port.editor
        ? `<p>A senha do painel foi trocada. Para reabrir o portfólio, digite uma vez a <strong>senha anterior</strong>: ele passa a usar a senha nova.</p>
           <form class="senha-antiga"><input type="password" name="senha" autocomplete="off" required aria-label="Senha anterior do painel" placeholder="Senha anterior do painel">
           <button type="submit">Reabrir</button></form><p class="erro-form" hidden></p>`
        : '<p>A senha do painel foi trocada. Um dos editores do portfólio precisa abrir esta página uma vez para os dados voltarem a aparecer.</p>'}
    </div>`;
  }
  return `<div class="erro">${esc(port.erro)}</div>`;
}

function ligarAvisoPortfolio(el) {
  const form = el.querySelector('.senha-antiga');
  if (!form) return;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const erro = el.querySelector('.erro-form');
    const botao = form.querySelector('button');
    botao.disabled = true;
    botao.textContent = 'Abrindo…';
    erro.hidden = true;
    try {
      const chave = await window.painelEstatico.chaveDeSenha(form.senha.value);
      const conteudo = normalizarPortfolio(await window.painelEstatico.decifrar(port.cifradoAntigo, chave));
      await salvarPortfolio(conteudo); // grava de novo, agora com a senha atual
      port.cifradoAntigo = null;
      port.erro = null;
      port.carregado = true;
      render(true);
    } catch (falha) {
      erro.textContent = falha.name === 'OperationError' ? 'Senha incorreta.' : falha.message;
      erro.hidden = false;
      botao.disabled = false;
      botao.textContent = 'Reabrir';
    }
  });
}

// ---------- gravação
class ErroConflito extends Error {}

// Mensagem amigável quando o pedido nem chega a uma resposta (no site, sessão do Cloudflare vencida).
const falhaDeRede = () => new Error(window.painelEstatico
  ? 'Não foi possível falar com o site. Se a sessão expirou, recarregue a página para entrar de novo.'
  : 'Não foi possível falar com o servidor. Verifique se o painel (servidor.py) está rodando.');

async function lerResposta(resposta) {
  if (resposta.status === 401 && !window.painelEstatico) { location.assign('/login'); throw new Error('Login vencido'); }
  if (!(resposta.headers.get('Content-Type') || '').includes('json')) {
    throw Object.assign(new Error('O portfólio ainda não está disponível nesta versão do painel.'), { codigo: 'sem_portfolio' });
  }
  const corpo = await resposta.json();
  if (resposta.status === 409) throw new ErroConflito(corpo.mensagem || 'Outra pessoa salvou antes.');
  if (!resposta.ok) throw Object.assign(new Error(corpo.mensagem || `O servidor respondeu ${resposta.status}`), { codigo: corpo.erro });
  return corpo;
}

// Site publicado antes de o banco do Cloudflare ser configurado: em vez de abrir numa página de erro,
// o painel esconde o portfólio e abre na Visão geral, como antes.
function desativarPortfolio() {
  delete PAGINAS.portfolio;
  document.querySelector('#menu [data-pagina="portfolio"]')?.remove();
  if (estado.pagina === 'portfolio') {
    estado.pagina = 'geral';
    render();
  }
}

// seMudou: usado nas conferências de novidades (a cada 30 segundos e ao voltar para a aba). O painel diz a
// revisão que já tem, e o servidor responde só "inalterado" quando ninguém salvou nada: assim a conferência
// não baixa o portfólio inteiro de novo a cada vez (o que pesava no celular, pelos dados móveis).
async function carregarPortfolio({ seMudou = false } = {}) {
  if (!PAGINAS.portfolio) return;
  let r;
  try {
    const endereco = seMudou && port.carregado ? `/api/portfolio?desde=${port.revisao}` : '/api/portfolio';
    r = await lerResposta(await fetch(endereco, { cache: 'no-store' }).catch(() => { throw falhaDeRede(); }));
  } catch (falha) {
    if (!port.carregado && ['sem_portfolio', 'nao_configurado'].includes(falha.codigo)) return desativarPortfolio();
    if (!port.carregado) port.erro = falha.message;
    return;
  }
  if (r.inalterado) return;
  port.editor = r.editor === true;
  port.usuario = r.usuario || '';
  let conteudo = r.conteudo ?? null;
  if (r.cifrado) {
    try {
      conteudo = await window.painelEstatico.decifrar(r.cifrado);
    } catch (falha) {
      if (falha.name !== 'OperationError') { port.erro = falha.message; return; }
      Object.assign(port, { carregado: false, erro: 'senha-antiga', cifradoAntigo: r.cifrado, revisao: r.revisao });
      return;
    }
  }
  Object.assign(port, {
    carregado: true, erro: null, conteudo: normalizarPortfolio(conteudo), revisao: r.revisao || 0,
    salvoEm: r.salvo_em || null, salvoPor: r.salvo_por || '',
  });
  aplicarConfig();
}

// Grava o portfólio inteiro. "revisao_base" é a versão que este aparelho tinha: se outra pessoa salvou
// depois, o servidor recusa (409) e nada se perde; os dados novos são recarregados.
async function salvarPortfolio(conteudo) {
  const corpo = { revisao_base: port.revisao };
  if (window.painelEstatico) corpo.cifrado = await window.painelEstatico.cifrar(conteudo);
  else corpo.conteudo = conteudo;
  try {
    const r = await lerResposta(await fetch('/api/portfolio', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Painel': '1' }, body: JSON.stringify(corpo),
    }).catch(() => { throw falhaDeRede(); }));
    Object.assign(port, { conteudo, revisao: r.revisao, salvoEm: r.salvo_em, salvoPor: r.salvo_por });
    aplicarConfig();
  } catch (falha) {
    if (falha instanceof ErroConflito) await carregarPortfolio();
    throw falha;
  }
}

// Mudanças pequenas (metas, Kanban, configurações): uma de cada vez, em fila. Se outra pessoa salvou no meio,
// a mudança é refeita sobre a versão nova, sem perder o que a outra pessoa fez.
let filaGravacao = Promise.resolve();
function mudar(aplicar, rotulo) {
  filaGravacao = filaGravacao.then(async () => {
    const antes = port.conteudo;
    try {
      for (let tentativa = 0; tentativa < 2; tentativa++) {
        const conteudo = structuredClone(port.conteudo);
        if (aplicar(conteudo) === false) return;
        try {
          await salvarPortfolio(normalizarPortfolio(conteudo));
          render(true);
          if (rotulo) avisar(rotulo, desfazerPara(antes, port.revisao));
          return;
        } catch (falha) {
          if (falha instanceof ErroConflito && tentativa === 0) continue;
          avisar(`Não foi possível salvar: ${falha.message}`);
          render(true);
          return;
        }
      }
    } catch (falha) {
      // Erro inesperado numa alteração: avisa e deixa a fila seguir. Sem isto, a fila parava de vez
      // e as alterações seguintes deixavam de ser gravadas sem nenhum aviso, até recarregar a página.
      console.error(falha);
      avisar(`Não foi possível salvar: ${falha.message}`);
    }
  });
  return filaGravacao;
}

// "Desfazer": volta à versão de antes, desde que ninguém tenha salvo outra coisa depois.
function desfazerPara(anterior, revisaoFeita) {
  return () => {
    filaGravacao = filaGravacao.then(async () => {
      if (port.revisao !== revisaoFeita) return avisar('Não dá para desfazer: o portfólio mudou depois desta alteração.');
      try {
        await salvarPortfolio(anterior);
        render(true);
        avisar('Alteração desfeita');
      } catch (falha) {
        avisar(`Não foi possível desfazer: ${falha.message}`);
        render(true);
      }
    });
  };
}

let avisoTempo;
function avisar(texto, desfazer) {
  const el = $('avisoRapido');
  clearTimeout(avisoTempo);
  el.innerHTML = `<span>${esc(texto)}</span>${desfazer ? '<button type="button">Desfazer</button>' : ''}`;
  el.hidden = false;
  if (desfazer) el.querySelector('button').onclick = () => { el.hidden = true; desfazer(); };
  avisoTempo = setTimeout(() => { el.hidden = true; }, desfazer ? 7000 : 4000);
}

function proximoCodigo() {
  const maior = port.conteudo.projetos.reduce((m, p) => Math.max(m, +(String(p.codigo || '').match(/^VD-(\d+)$/i)?.[1] || 0)), 0);
  return `VD-${String(maior + 1).padStart(3, '0')}`;
}

// Ao mudar de fase: a anterior ganha a data real de fim (se avançou) e a nova, a de início; vai para o histórico.
function mudarFase(p, de, para) {
  if (de === para) return;
  if (de && para) {
    const zDe = (p.prazos[de] ||= {});
    if (FASES.findIndex(f => f.id === para) > FASES.findIndex(f => f.id === de) && !zDe.fimReal) zDe.fimReal = HOJE;
  }
  if (para) {
    const zPara = (p.prazos[para] ||= {});
    if (!zPara.iniReal) zPara.iniReal = HOJE;
  }
  p.historico.push({ data: HOJE, em: new Date().toISOString(), tipo: 'fase', de: nomeFase(de), para: nomeFase(para), por: port.usuario });
}

// ---------- ficha de um projeto
// Obras que um projeto lançado à mão pode vincular: as que ainda não estão ligadas a outro projeto.
function opcoesObras(selecionada, idProjeto) {
  const ocupadas = new Set(port.conteudo.projetos.filter(p => p.id !== idProjeto && p.idObra != null).map(p => p.idObra));
  const obras = obrasDoMaisControle().filter(o => o.id === selecionada || !ocupadas.has(o.id));
  const porNome = (a, b) => String(a.nome).localeCompare(String(b.nome), 'pt-BR');
  const opcao = o => `<option value="${esc(o.id)}"${o.id === selecionada ? ' selected' : ''}>${esc(o.nome)}</option>`;
  const grupos = [...STATUS.map(s => [s.rotulo, obras.filter(o => grupoStatus(o.status_obra) === s.id)]),
    ['Outros status', obras.filter(o => !grupoStatus(o.status_obra))]];
  return grupos.filter(([, os]) => os.length)
    .map(([rotulo, os]) => `<optgroup label="${esc(rotulo)}">${[...os].sort(porNome).map(opcao).join('')}</optgroup>`).join('');
}

// v: a linha (obra do Sistema de Gestão e/ou projeto lançado); null = novo projeto fora do Sistema de Gestão.
function abrirProjeto(v) {
  if (!v && !port.editor) return;
  const o = v?.o || null;
  const orig = v?.p || null; // o que já foi lançado no painel para esta linha
  const p = orig ? structuredClone(orig) : novoProjeto(o);
  const e = v || itemPortfolio(p, null); // valores em vigor, para preencher o formulário
  const leitura = !port.editor;
  const responsaveis = responsaveisConhecidos(listaPortfolio);
  const tipos = [...new Set([...port.conteudo.config.tipos, p.tipo].filter(Boolean))];
  const data = (nome, valor, rotulo) => `<input type="date" name="${esc(nome)}" value="${esc(valor || '')}" aria-label="${esc(rotulo)}">`;
  const linhasPrazo = FASES.map((f, i) => {
    const z = e.prazos[f.id] || {};
    return `<tr data-fase="${esc(f.id)}"${f.id === e.faseId ? ' class="atual"' : ''}>
      <td><span class="fase"><b>${i + 1}</b>${esc(f.nome)}</span>${f.id === 'f6' && e.cron ? '<small class="origem">cronograma do Sistema de Gestão</small>' : ''}</td>
      ${CAMPOS_PRAZO.map((k, j) => `<td>${data(`${f.id}.${k}`, z[k], `${f.nome}: ${['início previsto', 'fim previsto', 'início real', 'fim real'][j]}`)}</td>`).join('')}
      <td class="desvio"></td></tr>`;
  }).join('');
  const historico = [...p.historico].reverse().map(h => {
    let t = h.tipo === 'decisao' ? `Decisão: <em>${esc(h.de || 'Sem decisão')}</em> para <em>${esc(h.para || 'Sem decisão')}</em>`
      : h.tipo === 'fase' ? `Fase: <em>${esc(h.de)}</em> para <em>${esc(h.para)}</em>` : 'Lançado no portfólio';
    if (h.nota) t += `. ${esc(h.nota)}`;
    if (h.por) t += ` <span class="por">(${esc(nomeCurto(h.por))})</span>`;
    return `<li><time>${esc(dataBR(h.data))}</time><span>${t}</span></li>`;
  }).join('');
  const campoObra = o
    ? `<div class="campo largo">Obra no Sistema de Gestão<p class="obra-mc">${esc(o.nome)} <span>${esc(o.status_obra || '')}${o.cliente ? ` · ${esc(o.cliente)}` : ''}</span></p></div>`
    : `<label class="campo largo">Obra no Sistema de Gestão
         <select name="idObra"><option value="">Nenhuma (projeto ainda fora do Sistema de Gestão)</option>${opcoesObras(p.idObra, p.id)}</select></label>`;
  const opcoesFase = (o ? [`<option value=""${!p.faseId ? ' selected' : ''}>Pelo status do Sistema de Gestão (${e.faseAuto ? esc(nomeFase(e.faseAuto)) : 'a definir'})</option>`] : [])
    .concat(FASES.map((f, i) => `<option value="${esc(f.id)}"${f.id === p.faseId ? ' selected' : ''}>${i + 1}. ${esc(f.nome)}</option>`)).join('');

  const dlg = $('dlgProjeto');
  dlg.innerHTML = `<form class="dialogo" novalidate data-fase-auto="${e.faseAuto || ''}">
    <header class="dialogo-topo">
      <div><span class="codigo">${esc(e.codigo || (o ? 'Obra do Sistema de Gestão' : ''))}</span><h2>${v ? esc(e.nome) : 'Novo projeto'}</h2></div>
      <button type="button" class="botao-icone fechar" data-fechar aria-label="Fechar"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </header>
    <div class="dialogo-corpo">
      <fieldset class="campos"${leitura ? ' disabled' : ''}>
        <div class="grade-form">
          <label class="campo largo">Obra / projeto<input name="nome" required maxlength="120" value="${esc(e.nome)}" placeholder="Ex.: Residencial Jardins"></label>
          <label class="campo">Código<input name="codigo" maxlength="20" value="${esc(e.codigo)}"></label>
          <label class="campo">Tipo de contrato<select name="tipo"><option value="">Não informado</option>${tipos.map(t => `<option${t === p.tipo ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>
          ${campoObra}
          <label class="campo">Fase atual<select name="faseId">${opcoesFase}</select></label>
          <label class="campo">Responsável<input name="responsavel" maxlength="60" list="listaResponsaveis" value="${esc(e.responsavel)}"></label>
          <label class="campo">Início do projeto<input type="date" name="inicio" value="${esc(p.inicio)}"></label>
          <label class="campo">Término previsto<input type="date" name="termino" value="${esc(e.termino)}"></label>
        </div>
        <datalist id="listaResponsaveis">${responsaveis.map(r => `<option value="${esc(r)}">`).join('')}</datalist>
        <fieldset class="grupo-decisao"><legend>Decisão de portfólio</legend>
          <div class="opcoes-decisao">${[['', 'Sem decisão'], ...DECISOES.map(d => [d, d])].map(([val, t]) =>
            `<label><input type="radio" name="decisao" value="${val}"${p.decisao === val ? ' checked' : ''}><span>${t}</span></label>`).join('')}</div>
          <label class="campo motivo" hidden>Motivo da decisão (fica no histórico)<input name="motivo" maxlength="200" placeholder="Ex.: margem abaixo do mínimo no cenário atual"></label>
        </fieldset>
        <h3>Prazos por fase</h3>
        <p class="dica">Deixe em branco as fases que não se aplicam. Ao informar o fim previsto de uma fase, o início da seguinte é preenchido se estiver vazio.${o ? ' As datas da fase Obra vêm do cronograma da obra no Sistema de Gestão: o que for digitado aqui vale no lugar delas.' : ''}</p>
        <div class="rolagem"><table class="prazos"><thead><tr><th>Fase</th><th>Início previsto</th><th>Fim previsto</th><th>Início real</th><th>Fim real</th><th>Desvio</th></tr></thead><tbody>${linhasPrazo}</tbody></table></div>
        <label class="campo">Observações<textarea name="obs" rows="3" maxlength="2000">${esc(p.obs)}</textarea></label>
      </fieldset>
      ${historico ? `<h3>Histórico</h3><ol class="historico">${historico}</ol>` : ''}
      <p class="erro-form" role="alert" hidden></p>
    </div>
    <footer class="dialogo-rodape">
      ${orig && !o && !leitura ? '<button type="button" class="botao-perigo" data-excluir>Excluir projeto</button>' : ''}
      <span class="espaco"></span>
      ${leitura ? '<button type="button" class="botao-secundario" data-fechar>Fechar</button>'
        : '<button type="button" class="botao-secundario" data-fechar>Cancelar</button><button type="submit" class="botao-primario">Salvar</button>'}
    </footer>
  </form>`;

  const form = dlg.querySelector('form');
  const erro = form.querySelector('.erro-form');
  const mostrarErro = texto => { erro.textContent = texto; erro.hidden = !texto; if (texto) erro.scrollIntoView({ block: 'nearest' }); };
  const faseEmVigor = () => form.faseId.value || form.dataset.faseAuto;
  form.querySelectorAll('[data-fechar]').forEach(b => b.addEventListener('click', () => dlg.close()));
  form.addEventListener('change', ev => {
    const t = ev.target;
    if (t.name === 'decisao') form.querySelector('.motivo').hidden = t.value === (p.decisao || '');
    if (t.name === 'faseId') form.querySelectorAll('.prazos tr[data-fase]').forEach(tr => tr.classList.toggle('atual', tr.dataset.fase === faseEmVigor()));
    if (t.name === 'idObra' && t.value && !form.nome.value.trim()) form.nome.value = t.selectedOptions[0].textContent;
    if (t.name?.endsWith('.ini')) delete t.dataset.auto; // digitado à mão: não sobrescrever mais
    if (t.name?.endsWith('.fim') && t.value) {
      const proxima = t.closest('tr').nextElementSibling?.querySelector('input[name$=".ini"]');
      if (proxima && (!proxima.value || proxima.dataset.auto)) { proxima.value = somarDias(t.value, 1); proxima.dataset.auto = '1'; }
    }
    mostrarDesvios(form, faseEmVigor());
  });
  mostrarDesvios(form, faseEmVigor());
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    if (leitura) return;
    const novo = lerFormulario(form, v, p, orig);
    if (typeof novo === 'string') return mostrarErro(novo);
    await gravar(form, mostrarErro, lista => {
      const i = lista.findIndex(x => x.id === novo.id);
      if (i >= 0) lista[i] = novo; else lista.push(novo);
    }, `${novo.nome || e.nome} salvo`);
  });
  form.querySelector('[data-excluir]')?.addEventListener('click', async () => {
    if (!confirm(`Excluir ${e.codigo} ${e.nome}? Logo depois aparece a opção de desfazer.`)) return;
    await gravar(form, mostrarErro, lista => { const i = lista.findIndex(x => x.id === p.id); if (i >= 0) lista.splice(i, 1); }, `${e.nome} excluído`);
  });
  if (!dlg.open) dlg.showModal();
  if (!v) form.nome.focus();
}

// Grava a ficha sobre a versão mais recente do portfólio. Num conflito, recarrega e pede para conferir:
// a janela continua aberta, com o que a pessoa digitou.
async function gravar(form, mostrarErro, mudarLista, rotulo) {
  const botoes = form.querySelectorAll('.dialogo-rodape button');
  botoes.forEach(b => { b.disabled = true; });
  mostrarErro('');
  const antes = port.conteudo;
  try {
    const conteudo = structuredClone(port.conteudo);
    mudarLista(conteudo.projetos);
    await salvarPortfolio(conteudo);
    $('dlgProjeto').close();
    render(true);
    avisar(rotulo, desfazerPara(antes, port.revisao));
  } catch (falha) {
    mostrarErro(falha instanceof ErroConflito
      ? 'Outra pessoa salvou uma alteração no portfólio enquanto você editava. Os dados foram atualizados: confira e clique em Salvar de novo.'
      : `Não foi possível salvar: ${falha.message}`);
    if (falha instanceof ErroConflito) render(true);
  } finally {
    botoes.forEach(b => { b.disabled = false; });
  }
}

// Valida a ficha e devolve o projeto pronto para gravar (ou o texto do erro). Numa obra do Sistema de Gestão,
// o que ficou igual ao Sistema de Gestão não é gravado: assim o painel continua acompanhando o Sistema de Gestão.
function lerFormulario(form, v, p, orig) {
  const o = v?.o || null;
  const fd = new FormData(form);
  const texto = nome => String(fd.get(nome) || '').trim();
  const doMC = (valor, original) => (o && valor === String(original ?? '').trim() ? '' : valor);
  const nome = texto('nome');
  if (!nome) { form.nome.focus(); return 'Informe o nome da obra ou do projeto.'; }
  const codigo = texto('codigo') || (o ? '' : proximoCodigo());
  const chave = v?.chave;
  if (codigo && listaPortfolio.some(({ v: x }) => x.chave !== chave && x.codigo && normalTexto(x.codigo) === normalTexto(codigo))) {
    form.codigo.focus();
    return `O código ${codigo} já é de outra obra ou projeto.`;
  }
  const cron = v?.cron || {};
  const prazos = {};
  for (const f of FASES) {
    const z = {};
    for (const k of CAMPOS_PRAZO) {
      const valor = texto(`${f.id}.${k}`);
      if (valor && !(f.id === 'f6' && o && valor === cron[k])) z[k] = valor;
    }
    const final = f.id === 'f6' && o ? { ...cron, ...z } : z;
    if (final.ini && final.fim && final.fim < final.ini) return `Em ${f.nome}, o fim previsto está antes do início.`;
    if (final.iniReal && final.fimReal && final.fimReal < final.iniReal) return `Em ${f.nome}, o fim real está antes do início real.`;
    if (Object.keys(z).length) prazos[f.id] = z;
  }
  const inicio = texto('inicio'), termino = texto('termino');
  if (inicio && termino && termino < inicio) return 'O término previsto está antes do início.';
  const decisao = texto('decisao'), faseId = texto('faseId');
  const idObra = o ? o.id : texto('idObra') ? Number(texto('idObra')) : null;
  const novo = {
    ...structuredClone(p), idObra, faseId, decisao, tipo: texto('tipo'), inicio, obs: texto('obs'), prazos,
    nome: doMC(nome, o?.nome), codigo: doMC(codigo, o?.codigo_obra),
    responsavel: doMC(texto('responsavel'), o?.responsavel_obra), termino: doMC(termino, cron.fim),
  };
  const agora = new Date().toISOString();
  if (!orig) novo.historico.push({ data: HOJE, em: agora, tipo: 'criado', por: port.usuario });
  if ((p.decisao || '') !== decisao) {
    novo.historico.push({ data: HOJE, em: agora, tipo: 'decisao', de: p.decisao || 'Sem decisão', para: decisao || 'Sem decisão', nota: texto('motivo'), por: port.usuario });
  }
  const faseAntes = v ? v.faseId : null, faseDepois = faseId || v?.faseAuto || '';
  if (v && faseAntes !== faseDepois) mudarFase(novo, faseAntes, faseDepois);
  return novo;
}

function mostrarDesvios(form, faseAtual) {
  form.querySelectorAll('.prazos tr[data-fase]').forEach(tr => {
    const v = k => tr.querySelector(`input[name$=".${k}"]`).value;
    const [ini, fim, iniReal, fimReal] = CAMPOS_PRAZO.map(v);
    tr.querySelector('input[name$=".fim"]').classList.toggle('invalido', !!(ini && fim && fim < ini));
    tr.querySelector('input[name$=".fimReal"]').classList.toggle('invalido', !!(iniReal && fimReal && fimReal < iniReal));
    const celula = tr.querySelector('.desvio');
    let t = '—', classe = '';
    if (fim && fimReal) {
      const d = diasEntre(fim, fimReal);
      t = d > 0 ? `+${d} d` : d < 0 ? `${d} d` : 'no prazo';
      classe = d > 0 ? 'negativo' : 'positivo';
    } else if (fim && tr.dataset.fase === faseAtual) {
      const d = diasEntre(fim, HOJE);
      t = d > 0 ? `+${d} d até hoje` : `faltam ${-d} d`;
      classe = d > 0 ? 'negativo' : -d <= DIAS_ATENCAO ? 'atencao' : 'positivo';
    }
    celula.textContent = t;
    celula.className = `desvio ${classe}`;
  });
}

// ---------- configurações
function abrirConfiguracoes() {
  if (!port.editor) return;
  const cfg = port.conteudo.config;
  const rascunho = { fases: cfg.fases.map(f => ({ ...f })), dias: cfg.diasAtencao, resp: cfg.responsaveis.join('\n'), tipos: cfg.tipos.join('\n') };
  const emUso = new Set([...port.conteudo.projetos.map(p => p.faseId).filter(Boolean), ...FASES_FIXAS]);
  const dlg = $('dlgProjeto');
  const lerCampos = () => {
    dlg.querySelectorAll('[data-fase-nome]').forEach(i => { rascunho.fases.find(f => f.id === i.dataset.faseNome).nome = i.value; });
    rascunho.dias = dlg.querySelector('[name="dias"]').value;
    rascunho.resp = dlg.querySelector('[name="resp"]').value;
    rascunho.tipos = dlg.querySelector('[name="tipos"]').value;
  };
  const desenhar = () => {
    const n = rascunho.fases.length;
    dlg.innerHTML = `<form class="dialogo" novalidate>
      <header class="dialogo-topo"><div><span class="codigo">Portfólio de obras</span><h2>Configurações</h2></div>
        <button type="button" class="botao-icone fechar" data-fechar aria-label="Fechar"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></header>
      <div class="dialogo-corpo">
        <h3>Fases do ciclo de vida</h3>
        <p class="dica">A ordem define as colunas do Kanban e a sequência do cronograma. Renomear não muda os prazos já lançados. Só dá para remover uma fase sem projetos; Obra e Entrega são usadas pela fase automática das obras do Sistema de Gestão e não podem sair.</p>
        <ol class="lista-fases">${rascunho.fases.map((f, i) => `<li><span class="n">${i + 1}</span>
          <input data-fase-nome="${esc(f.id)}" value="${esc(f.nome)}" maxlength="40" aria-label="Nome da fase ${i + 1}">
          <button type="button" class="botao-secundario mini" data-mover="-1" data-id="${esc(f.id)}"${i === 0 ? ' disabled' : ''} aria-label="Subir">↑</button>
          <button type="button" class="botao-secundario mini" data-mover="1" data-id="${esc(f.id)}"${i === n - 1 ? ' disabled' : ''} aria-label="Descer">↓</button>
          <button type="button" class="botao-perigo mini" data-remover="${esc(f.id)}"${emUso.has(f.id) ? ' disabled title="Fase em uso ou usada pela fase automática"' : ''}>Remover</button></li>`).join('')}</ol>
        <button type="button" class="botao-secundario mini" data-adicionar>Adicionar fase</button>
        <h3>Alerta de prazo</h3>
        <label class="linha-campo">Marcar como atenção quando faltarem até <input type="number" name="dias" min="1" max="120" value="${esc(rascunho.dias)}"> dias para o fim previsto da fase</label>
        <div class="duas-colunas">
          <label class="campo">Responsáveis (um por linha; os do Sistema de Gestão já aparecem sozinhos)<textarea name="resp" rows="6">${esc(rascunho.resp)}</textarea></label>
          <label class="campo">Tipos de contrato (um por linha)<textarea name="tipos" rows="6">${esc(rascunho.tipos)}</textarea></label>
        </div>
        <p class="erro-form" role="alert" hidden></p>
      </div>
      <footer class="dialogo-rodape"><span class="espaco"></span>
        <button type="button" class="botao-secundario" data-fechar>Cancelar</button><button type="submit" class="botao-primario">Salvar configurações</button></footer>
    </form>`;
    const form = dlg.querySelector('form');
    form.querySelectorAll('[data-fechar]').forEach(b => b.addEventListener('click', () => dlg.close()));
    form.addEventListener('click', ev => {
      const b = ev.target.closest('[data-mover], [data-remover], [data-adicionar]');
      if (!b || b.disabled) return;
      lerCampos();
      const f = rascunho.fases;
      if (b.dataset.mover) {
        const i = f.findIndex(x => x.id === b.dataset.id), j = i + Number(b.dataset.mover);
        [f[i], f[j]] = [f[j], f[i]];
      } else if (b.dataset.remover) {
        rascunho.fases = f.filter(x => x.id !== b.dataset.remover);
      } else {
        f.push({ id: `f${novoId()}`, nome: 'Nova fase' });
      }
      desenhar();
      if (b.dataset.adicionar !== undefined) [...dlg.querySelectorAll('[data-fase-nome]')].at(-1)?.select();
    });
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      lerCampos();
      const erro = form.querySelector('.erro-form');
      const fases = rascunho.fases.map(f => ({ id: f.id, nome: f.nome.trim() }));
      if (fases.some(f => !f.nome)) { erro.textContent = 'Dê um nome a todas as fases.'; erro.hidden = false; return; }
      const dias = Number.parseInt(rascunho.dias, 10);
      if (!(dias >= 1 && dias <= 120)) { erro.textContent = 'O alerta deve ficar entre 1 e 120 dias.'; erro.hidden = false; return; }
      const linhas = t => [...new Set(t.split('\n').map(x => x.trim()).filter(Boolean))];
      dlg.close();
      mudar(c => { c.config = { fases, diasAtencao: dias, responsaveis: linhas(rascunho.resp), tipos: linhas(rascunho.tipos) }; }, 'Configurações salvas');
    });
  };
  desenhar();
  if (!dlg.open) dlg.showModal();
}

// ---------- Excel (exportar e importar)
// O leitor de planilhas (SheetJS) só é baixado quando alguém usa o Excel; fica em vendor/, junto com o painel.
let xlsxCarregando = null;
function carregarXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  xlsxCarregando ||= new Promise((ok, falha) => {
    const s = document.createElement('script');
    s.src = 'vendor/xlsx.full.min.js';
    s.onload = () => ok(window.XLSX);
    s.onerror = () => { xlsxCarregando = null; falha(new Error('Não foi possível carregar o leitor de planilhas. Recarregue a página e tente de novo.')); };
    document.head.append(s);
  });
  return xlsxCarregando;
}

const COLUNAS_PROJETOS = ['Código', 'Projeto', 'Tipo de contrato', 'Fase atual', 'Decisão', 'Responsável', 'Data início', 'Data término', 'Observações'];
const COLUNAS_PRAZOS = ['Código', 'Projeto', 'Fase', 'Início previsto', 'Fim previsto', 'Início real', 'Fim real'];
const serialExcel = iso => (iso ? (Date.parse(iso) - Date.UTC(1899, 11, 30)) / 864e5 : null);

async function exportarExcel(modelo) {
  let XLSX;
  try { XLSX = await carregarXLSX(); } catch (falha) { return avisar(falha.message); }
  const livro = XLSX.utils.book_new();
  const aba = (nome, linhas, colunasData, larguras) => {
    const folha = XLSX.utils.aoa_to_sheet(linhas);
    for (const c of colunasData) for (let r = 1; r < linhas.length; r++) {
      const cel = folha[XLSX.utils.encode_cell({ r, c })];
      if (cel && cel.t === 'n') cel.z = 'dd/mm/yyyy';
    }
    folha['!cols'] = larguras.map(wch => ({ wch }));
    XLSX.utils.book_append_sheet(livro, folha, nome);
  };
  if (modelo) {
    aba('Projetos', [COLUNAS_PROJETOS], [6, 7], [10, 34, 16, 20, 10, 18, 13, 13, 30]);
    aba('Prazos', [COLUNAS_PRAZOS], [3, 4, 5, 6], [10, 34, 20, 14, 14, 14, 14]);
    const cfg = port.conteudo.config;
    const n = Math.max(FASES.length, cfg.tipos.length, 4, cfg.responsaveis.length);
    const listas = [['Fases', 'Tipos de contrato', 'Decisão', 'Responsáveis']];
    for (let i = 0; i < n; i++) listas.push([FASES[i]?.nome || '', cfg.tipos[i] || '', ['GO', 'HOLD', 'KILL', 'Sem decisão'][i] || '', cfg.responsaveis[i] || '']);
    aba('Listas', listas, [], [22, 18, 12, 24]);
    XLSX.writeFile(livro, 'Modelo-importacao-portfolio.xlsx');
    return;
  }
  const itens = listaPortfolio;
  const projetos = [[...COLUNAS_PROJETOS, 'Status no Sistema de Gestão', 'Situação do prazo', 'Atraso (dias)', 'Término projetado', 'Orçamento (custo)', 'Realizado (pago)', '% do orçamento']];
  const prazos = [[...COLUNAS_PRAZOS, 'Desvio (dias)']];
  const historico = [['Data', 'Código', 'Projeto', 'Evento', 'De', 'Para', 'Nota', 'Por']];
  for (const { v, c } of itens) {
    const fin = financeiroObra(v.o?.id ?? v.p?.idObra ?? null);
    projetos.push([v.codigo, v.nome, v.tipo, c.idx < 0 ? '' : nomeFase(v.faseId), v.decisao, v.responsavel, serialExcel(v.p?.inicio), serialExcel(v.termino), v.p?.obs || '',
      v.statusMC || 'fora do Sistema de Gestão', textoSituacao(c), c.atraso || '', serialExcel(c.terminoProj),
      fin ? fin.orcado : '', fin ? fin.pago : '', fin && fin.orcado ? fin.pago / fin.orcado : '']);
    for (const f of FASES) {
      const z = v.prazos[f.id];
      if (!z || !CAMPOS_PRAZO.some(k => z[k])) continue;
      prazos.push([v.codigo, v.nome, f.nome, ...CAMPOS_PRAZO.map(k => serialExcel(z[k])), z.fim && z.fimReal ? diasEntre(z.fim, z.fimReal) : '']);
    }
    for (const h of v.p?.historico || []) {
      historico.push([serialExcel(h.data), v.codigo, v.nome, h.tipo === 'decisao' ? 'Decisão' : h.tipo === 'fase' ? 'Mudança de fase' : 'Lançado no portfólio', h.de || '', h.para || '', h.nota || '', nomeCurto(h.por)]);
    }
  }
  const nomeRef = new Map(itens.map(({ v }) => [v.ref, v.nome]));
  const metas = [['Semana (segunda-feira)', 'Meta', 'Responsável', 'Obra / projeto', 'Concluída']];
  for (const semana of Object.keys(port.conteudo.metas).sort()) {
    for (const m of port.conteudo.metas[semana]) metas.push([serialExcel(semana), m.texto, m.resp, nomeRef.get(m.ref) || '', m.feita ? 'Sim' : 'Não']);
  }
  historico.splice(1, historico.length, ...historico.slice(1).sort((a, b) => (a[0] || 0) - (b[0] || 0)));
  aba('Projetos', projetos, [6, 7, 12], [10, 40, 16, 20, 10, 24, 13, 13, 30, 18, 20, 10, 14, 16, 16, 12]);
  aba('Prazos', prazos, [3, 4, 5, 6], [10, 40, 20, 14, 14, 14, 14, 12]);
  aba('Metas', metas, [0], [14, 50, 24, 40, 10]);
  aba('Histórico', historico, [0], [12, 10, 40, 20, 16, 16, 40, 18]);
  XLSX.writeFile(livro, `Portfolio-obras-${HOJE}.xlsx`);
}

// Data de uma célula: número de série do Excel, dd/mm/aaaa ou aaaa-mm-dd. Devolve '' (vazia) ou null (inválida).
function lerDataPlanilha(valor) {
  if (valor === null || valor === undefined || valor === '') return '';
  if (typeof valor === 'number') return valor > 20000 && valor < 80000 ? somarDias('1899-12-30', Math.floor(valor)) : null;
  const s = String(valor).trim();
  if (!s) return '';
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/), iso = null;
  const p2 = n => String(n).padStart(2, '0');
  if (m) iso = `${m[1]}-${p2(+m[2])}-${p2(+m[3])}`;
  else if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/))) iso = `${+m[3] < 100 ? 2000 + +m[3] : m[3]}-${p2(+m[2])}-${p2(+m[1])}`;
  else if (/^\d+(\.\d+)?$/.test(s)) return lerDataPlanilha(Number(s));
  return iso && !Number.isNaN(Date.parse(iso)) && new Date(Date.parse(iso)).toISOString().slice(0, 10) === iso ? iso : null;
}

const APELIDOS_PROJETOS = {
  codigo: ['codigo', 'cod', 'id'], nome: ['projeto', 'nome', 'obra', 'obraprojeto', 'empreendimento'],
  tipo: ['tipodecontrato', 'tipo', 'contrato'], fase: ['faseatual', 'fase', 'etapa'], decisao: ['decisao'],
  responsavel: ['responsavel', 'resp', 'gestor'], inicio: ['datainicio', 'datadeinicio', 'inicio'],
  termino: ['datatermino', 'datadetermino', 'termino', 'terminoprevisto'], obs: ['observacoes', 'observacao', 'obs'],
};
const APELIDOS_PRAZOS = {
  codigo: ['codigo', 'cod', 'id'], nome: ['projeto', 'nome', 'obra', 'obraprojeto'], fase: ['fase', 'etapa'],
  ini: ['inicioprevisto', 'inicioplanejado'], fim: ['fimprevisto', 'fimplanejado', 'prazo'],
  iniReal: ['inicioreal', 'iniciorealizado'], fimReal: ['fimreal', 'fimrealizado'],
};
const chaveColuna = s => normalTexto(s).replace(/[^a-z0-9]/g, '');
function mapaColunas(linhas, apelidos) {
  const mapa = {};
  for (const k of Object.keys(linhas[0] || {})) {
    for (const [campo, nomes] of Object.entries(apelidos)) if (!mapa[campo] && nomes.includes(chaveColuna(k))) mapa[campo] = k;
  }
  return mapa;
}

// Aplica a planilha sobre uma cópia do portfólio e conta o que muda, sem gravar (a pessoa confere antes).
function simularImportacao(linhasP, linhasZ) {
  const s = structuredClone(port.conteudo);
  const avisos = [];
  const resumo = { novos: 0, atualizados: 0, prazos: 0, ignoradas: 0 };
  const agora = new Date().toISOString();
  const mP = mapaColunas(linhasP, APELIDOS_PROJETOS), mZ = mapaColunas(linhasZ, APELIDOS_PRAZOS);
  if (linhasP.length && !mP.nome && !mP.codigo) avisos.push('Aba Projetos: não achei as colunas "Código" nem "Projeto" na linha 1.');
  if (linhasZ.length && (!(mZ.codigo || mZ.nome) || !mZ.fase)) avisos.push('Aba Prazos: não achei as colunas "Código" (ou "Projeto") e "Fase" na linha 1.');
  const ler = (linha, mapa, campo) => (mapa[campo] !== undefined ? linha[mapa[campo]] : '');
  const texto = v => String(v ?? '').trim();
  // linhas atuais (obras do Sistema de Gestão + projetos lançados), achadas pelo código ou pelo nome
  const linhas = listaPortfolio.map(({ v }) => v);
  const achar = (codigo, nome) => (codigo && linhas.find(v => v.codigo && normalTexto(v.codigo) === normalTexto(codigo)))
    || (nome && linhas.find(v => normalTexto(v.nome) === normalTexto(nome)));
  const acharFase = nome => {
    const n = normalTexto(String(nome).replace(/^\s*\d+\s*[.)–-]?\s*/, ''));
    return FASES.find(f => normalTexto(f.nome) === n);
  };
  const data = (valor, ref, rotulo) => { const d = lerDataPlanilha(valor); if (d === null) { avisos.push(`${ref}: "${texto(valor)}" não é uma data válida (${rotulo}).`); return ''; } return d; };
  const tocados = new Set();

  linhasP.forEach((linha, i) => {
    const ref = `Projetos, linha ${i + 2}`;
    const codigo = texto(ler(linha, mP, 'codigo')), nome = texto(ler(linha, mP, 'nome'));
    if (!codigo && !nome) return;
    let v = achar(codigo, nome), p;
    if (v) {
      p = lancadoPara(s, v);
      if (!tocados.has(p.id)) { resumo.atualizados++; tocados.add(p.id); }
    } else {
      if (!nome) { avisos.push(`${ref}: código ${codigo} sem nome. Linha ignorada.`); resumo.ignoradas++; return; }
      p = { ...novoProjeto(null), codigo: codigo || '', nome };
      p.historico.push({ data: HOJE, em: agora, tipo: 'criado', nota: 'Importado da planilha', por: port.usuario });
      s.projetos.push(p);
      if (!p.codigo) { const maior = s.projetos.reduce((m, x) => Math.max(m, +(String(x.codigo || '').match(/^VD-(\d+)$/i)?.[1] || 0)), 0); p.codigo = `VD-${String(maior + 1).padStart(3, '0')}`; }
      v = itemPortfolio(p, null);
      linhas.push(v);
      resumo.novos++;
    }
    const o = v.o;
    const doMC = (valor, original) => (o && valor === String(original ?? '').trim() ? '' : valor);
    if (!o && nome) p.nome = nome;
    if (codigo && !o) p.codigo = codigo;
    const tipo = texto(ler(linha, mP, 'tipo'));
    if (tipo) {
      p.tipo = s.config.tipos.find(t => normalTexto(t) === normalTexto(tipo)) || tipo;
      if (!s.config.tipos.includes(p.tipo)) { s.config.tipos.push(p.tipo); avisos.push(`${ref}: tipo de contrato "${tipo}" incluído na lista.`); }
    }
    const fase = texto(ler(linha, mP, 'fase'));
    if (fase) {
      const f = acharFase(fase);
      if (!f) avisos.push(`${ref}: a fase "${fase}" não existe (veja a aba Listas do modelo). Fase não alterada.`);
      else if (f.id !== v.faseId) { mudarFase(p, v.faseId, f.id); p.historico.at(-1).nota = 'Importação'; p.faseId = f.id; }
      else p.faseId = f.id;
    }
    const decisaoTexto = texto(ler(linha, mP, 'decisao'));
    if (decisaoTexto) {
      const n = normalTexto(decisaoTexto).replace(/\s/g, '');
      const d = n === 'go' ? 'GO' : n === 'hold' ? 'HOLD' : n === 'kill' ? 'KILL' : ['semdecisao', 'nenhuma', 'pendente'].includes(n) ? '' : null;
      if (d === null) avisos.push(`${ref}: decisão "${decisaoTexto}" não reconhecida. Use GO, HOLD ou KILL.`);
      else if (d !== p.decisao) {
        p.historico.push({ data: HOJE, em: agora, tipo: 'decisao', de: p.decisao || 'Sem decisão', para: d || 'Sem decisão', nota: 'Importação', por: port.usuario });
        p.decisao = d;
      }
    }
    const resp = texto(ler(linha, mP, 'responsavel'));
    if (resp) p.responsavel = doMC(resp, o?.responsavel_obra);
    const inicio = data(ler(linha, mP, 'inicio'), ref, 'Data início');
    if (inicio) p.inicio = inicio;
    const termino = data(ler(linha, mP, 'termino'), ref, 'Data término');
    if (termino) p.termino = doMC(termino, v.cron?.fim);
    const obs = texto(ler(linha, mP, 'obs'));
    if (obs) p.obs = obs;
  });

  linhasZ.forEach((linha, i) => {
    const ref = `Prazos, linha ${i + 2}`;
    const codigo = texto(ler(linha, mZ, 'codigo')), nome = texto(ler(linha, mZ, 'nome')), fase = texto(ler(linha, mZ, 'fase'));
    if (!codigo && !nome && !fase) return;
    const v = achar(codigo, nome);
    if (!v) { avisos.push(`${ref}: "${codigo || nome}" não encontrado no portfólio nem na aba Projetos. Linha ignorada.`); resumo.ignoradas++; return; }
    const f = acharFase(fase);
    if (!f) { avisos.push(`${ref}: fase "${fase}" não existe. Linha ignorada.`); resumo.ignoradas++; return; }
    const p = lancadoPara(s, v);
    const z = (p.prazos[f.id] ||= {});
    let algum = false;
    [['ini', 'Início previsto'], ['fim', 'Fim previsto'], ['iniReal', 'Início real'], ['fimReal', 'Fim real']].forEach(([k, rotulo]) => {
      const d = data(ler(linha, mZ, k), ref, rotulo);
      if (!d) return;
      algum = true;
      if (f.id === 'f6' && v.cron?.[k] === d) delete z[k]; else z[k] = d; // igual ao cronograma: continua vindo do Sistema de Gestão
    });
    if (!Object.keys(z).length) delete p.prazos[f.id];
    if (algum) resumo.prazos++;
  });
  return { conteudo: normalizarPortfolio(s), resumo, avisos };
}

function abrirImportacao() {
  if (!port.editor) return;
  const dlg = $('dlgProjeto');
  let simulacao = null;
  dlg.innerHTML = `<form class="dialogo estreito" novalidate>
    <header class="dialogo-topo"><div><span class="codigo">Portfólio de obras</span><h2>Importar Excel</h2></div>
      <button type="button" class="botao-icone fechar" data-fechar aria-label="Fechar"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></header>
    <div class="dialogo-corpo" id="impCorpo">
      <p class="dica">A planilha (.xlsx ou .csv) usa as abas <strong>Projetos</strong> e <strong>Prazos</strong>, com o cabeçalho na linha 1. As linhas são achadas pelo código ou pelo nome: as obras do Sistema de Gestão e os projetos que já existem são atualizados, os demais entram como projetos novos. Células vazias não apagam nada. Antes de gravar, o painel mostra o que vai mudar.</p>
      <ul class="dica"><li><b>Projetos:</b> ${COLUNAS_PROJETOS.join(', ')}</li><li><b>Prazos</b> (uma linha por fase): ${COLUNAS_PRAZOS.join(', ')}</li></ul>
      <div class="area-arquivo" id="impArea"><p>Arraste o arquivo para cá ou</p><button type="button" class="botao-acao" id="impEscolher">Escolher arquivo</button>
        <input type="file" id="impArquivo" accept=".xlsx,.xls,.csv" hidden></div>
      <button type="button" class="link" id="impModelo">Baixar o modelo em branco</button>
    </div>
    <footer class="dialogo-rodape"><span class="espaco"></span><button type="button" class="botao-secundario" data-fechar>Cancelar</button>
      <button type="submit" class="botao-primario" disabled>Importar</button></footer>
  </form>`;
  const form = dlg.querySelector('form');
  const corpo = form.querySelector('#impCorpo');
  const botaoImportar = form.querySelector('[type="submit"]');
  form.querySelectorAll('[data-fechar]').forEach(b => b.addEventListener('click', () => dlg.close()));
  form.querySelector('#impModelo').addEventListener('click', () => exportarExcel(true));
  form.querySelector('#impEscolher').addEventListener('click', () => form.querySelector('#impArquivo').click());
  form.querySelector('#impArquivo').addEventListener('change', e => { if (e.target.files[0]) ler(e.target.files[0]); });
  const area = form.querySelector('#impArea');
  area.addEventListener('dragover', e => { e.preventDefault(); area.classList.add('alvo'); });
  area.addEventListener('dragleave', () => area.classList.remove('alvo'));
  area.addEventListener('drop', e => { e.preventDefault(); area.classList.remove('alvo'); if (e.dataTransfer.files[0]) ler(e.dataTransfer.files[0]); });

  async function ler(arquivo) {
    corpo.innerHTML = '<p class="dica">Lendo a planilha…</p>';
    try {
      const XLSX = await carregarXLSX();
      let livro;
      if (/\.csv$/i.test(arquivo.name)) {
        const bytes = await arquivo.arrayBuffer();
        let texto;
        try { texto = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { texto = new TextDecoder('windows-1252').decode(bytes); }
        livro = XLSX.read(texto.replace(/^﻿/, ''), { type: 'string', raw: true });
      } else {
        livro = XLSX.read(await arquivo.arrayBuffer(), { type: 'array', raw: true });
      }
      const achar = nome => livro.SheetNames.find(n => chaveColuna(n) === nome);
      let abaP = achar('projetos'), abaZ = achar('prazos');
      if (!abaP && !abaZ) abaP = livro.SheetNames[0];
      const linhas = aba => (aba ? XLSX.utils.sheet_to_json(livro.Sheets[aba], { defval: '', raw: true }) : []);
      simulacao = simularImportacao(linhas(abaP), linhas(abaZ));
      const { novos, atualizados, prazos } = simulacao.resumo;
      corpo.innerHTML = `<p class="dica">Arquivo: <strong>${esc(arquivo.name)}</strong></p>
        <div class="resumo-importacao"><span><b>${novos}</b> ${novos === 1 ? 'projeto novo' : 'projetos novos'}</span>
          <span><b>${atualizados}</b> ${atualizados === 1 ? 'obra ou projeto atualizado' : 'obras ou projetos atualizados'}</span>
          <span><b>${prazos}</b> ${prazos === 1 ? 'linha de prazos' : 'linhas de prazos'}</span></div>
        ${simulacao.avisos.length ? `<p><strong>Avisos (${simulacao.avisos.length})</strong></p><ul class="avisos-importacao">${simulacao.avisos.map(a => `<li>${esc(a)}</li>`).join('')}</ul>` : '<p class="dica">Nenhum problema encontrado.</p>'}`;
      botaoImportar.disabled = !(novos || atualizados || prazos);
    } catch (falha) {
      corpo.innerHTML = `<p class="erro-form">${esc(falha.message || 'Não foi possível ler o arquivo.')}</p>`;
    }
  }
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!simulacao) return;
    botaoImportar.disabled = true;
    const antes = port.conteudo;
    try {
      await salvarPortfolio(simulacao.conteudo);
      dlg.close();
      render(true);
      avisar('Planilha importada', desfazerPara(antes, port.revisao));
    } catch (falha) {
      corpo.insertAdjacentHTML('beforeend', `<p class="erro-form">${esc(falha instanceof ErroConflito
        ? 'Outra pessoa salvou o portfólio enquanto você importava. Escolha o arquivo de novo para conferir sobre os dados atualizados.'
        : `Não foi possível salvar: ${falha.message}`)}</p>`);
      simulacao = null;
      render(true);
    }
  });
  if (!dlg.open) dlg.showModal();
}

// ------------------------------------------------------------ tema claro ou escuro
// A escolha (claro, escuro ou automático, que segue o aparelho) fica em cada aparelho; o tema.js a aplica antes
// de a página aparecer. Aqui: os botões da caixa do perfil, as cores dos gráficos e o resumo personalizado.
const CHAVE_TEMA = 'painel_vd_tema';
const consultaEscuro = window.matchMedia?.('(prefers-color-scheme: dark)');
let escolhaTema = (() => { try { return localStorage.getItem(CHAVE_TEMA) || 'claro'; } catch { return 'claro'; } })();

function aplicarTema() {
  const tema = escolhaTema === 'escuro' || (escolhaTema === 'auto' && consultaEscuro?.matches) ? 'dark' : 'light';
  document.querySelectorAll('#opcoesTema button').forEach(b => b.setAttribute('aria-pressed', b.dataset.tema === escolhaTema));
  const quadro = document.querySelector('iframe.quadro-original')?.contentDocument;
  if (quadro) quadro.documentElement.dataset.theme = tema;
  if (document.documentElement.dataset.theme === tema) return;
  document.documentElement.dataset.theme = tema;
  montarTintas();
  if (graficos.length) render(true); // o resto da página muda pelo CSS; os gráficos precisam ser desenhados de novo
}

function escolherTema(escolha) {
  escolhaTema = escolha;
  try { localStorage.setItem(CHAVE_TEMA, escolha); } catch { /* sem armazenamento: vale até fechar a página */ }
  aplicarTema();
}

// ------------------------------------------------------------ perfil (botão da pessoa, no canto de cima)
// Apelido e foto de quem entrou, em /api/perfil: no painel local, em dados/perfis.json; no site, no banco do
// Cloudflare, cifrados com a chave da senha do painel (como o portfólio). Cada pessoa vê e muda só o próprio.
// O nome inicial vem da configuração (PAINEL_NOMES no .env, NOMES no Cloudflare); sem ela, do login ou do e-mail.
const perfil = { carregado: false, pedido: false, usuario: '', editor: false, nome: '', apelido: '', foto: '', nota: '' };
const ICONE_PESSOA = '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>';
const fotoValida = f => typeof f === 'string' && f.length <= 400000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(f);
const nomeDoLogin = usuario => String(usuario || '').split('@')[0].split(/[._\-\s]+/).filter(Boolean)
  .map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
const nomeMostrado = () => perfil.apelido || perfil.nome || nomeDoLogin(perfil.usuario) || 'Você';

async function carregarPerfil() {
  if (perfil.pedido) return;
  perfil.pedido = true;
  if (window.DADOS_EMBUTIDOS) {
    perfil.nota = 'Nesta cópia em arquivo único não dá para mudar o apelido nem a foto.';
    return mostrarPerfil();
  }
  try {
    const resposta = await fetch('/api/perfil', { cache: 'no-store' });
    if (!resposta.ok || !(resposta.headers.get('Content-Type') || '').includes('json')) throw new Error(`HTTP ${resposta.status}`);
    const r = await resposta.json();
    let conteudo = r.conteudo ?? null;
    if (r.cifrado) {
      // Senha do painel trocada depois de salvar: o perfil volta ao nome inicial e a pessoa salva de novo.
      conteudo = await window.painelEstatico.decifrar(r.cifrado, undefined, 'perfil').catch(() => null);
    }
    Object.assign(perfil, {
      carregado: true, nota: '', usuario: String(r.usuario || ''), editor: r.editor === true, nome: String(r.nome || ''),
      apelido: typeof conteudo?.apelido === 'string' ? conteudo.apelido.slice(0, 40) : '',
      foto: fotoValida(conteudo?.foto) ? conteudo.foto : '',
    });
  } catch {
    perfil.nota = 'O apelido e a foto não estão disponíveis agora. O tema e o Sair funcionam.';
  }
  mostrarPerfil();
}

function mostrarPerfil() {
  const nome = nomeMostrado();
  const avatar = perfil.foto ? `<img src="${esc(perfil.foto)}" alt="">` : ICONE_PESSOA;
  $('avatarTopo').innerHTML = avatar;
  $('avatarPerfil').innerHTML = avatar;
  const rotulo = perfil.carregado ? `${nome}: tema, apelido, foto e sair` : 'Tema e sair';
  $('btnPerfil').title = rotulo;
  $('btnPerfil').setAttribute('aria-label', rotulo);
  $('perfilNome').textContent = nome;
  $('perfilConta').textContent = perfil.usuario === 'previa' ? 'Prévia, sem login' : perfil.usuario;
  $('perfilPapel').textContent = !perfil.carregado ? '' : perfil.editor ? 'Edita o portfólio de obras' : 'Vê o portfólio de obras (sem editar)';
  $('perfilEdicao').hidden = !perfil.carregado;
  $('btnFoto').textContent = perfil.foto ? 'Trocar foto' : 'Escolher foto';
  $('btnTirarFoto').hidden = !perfil.foto;
  if (document.activeElement !== $('campoApelido')) $('campoApelido').value = nome === 'Você' ? '' : nome;
  notaPerfil(perfil.nota);
}

function notaPerfil(texto, falhou = false) {
  $('perfilNota').textContent = texto || '';
  $('perfilNota').hidden = !texto;
  $('perfilNota').classList.toggle('falhou', falhou);
}

async function salvarPerfil(mudancas, aviso) {
  const conteudo = { apelido: perfil.apelido, foto: perfil.foto, ...mudancas };
  try {
    const corpo = window.painelEstatico ? { cifrado: await window.painelEstatico.cifrar(conteudo, 'perfil') } : { conteudo };
    const resposta = await fetch('/api/perfil', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Painel': '1' }, body: JSON.stringify(corpo),
    }).catch(() => { throw falhaDeRede(); });
    const r = await resposta.json().catch(() => ({}));
    if (!resposta.ok) throw new Error(r.mensagem || `O servidor respondeu ${resposta.status}`);
    Object.assign(perfil, conteudo);
    mostrarPerfil();
    notaPerfil(aviso);
  } catch (falha) {
    notaPerfil(`Não foi possível salvar: ${falha.message}`, true);
  }
}

// A foto vai quadrada e pequena (256 × 256, JPEG): perto de 30 KB, rápida de carregar no celular.
async function fotoReduzida(arquivo) {
  if (!/^image\//.test(arquivo.type)) throw new Error('Escolha um arquivo de imagem (JPG ou PNG).');
  if (arquivo.size > 20e6) throw new Error('A imagem passa de 20 MB. Escolha uma menor.');
  const endereco = URL.createObjectURL(arquivo);
  try {
    const imagem = new Image();
    imagem.src = endereco;
    await imagem.decode().catch(() => { throw new Error('Não foi possível ler esta imagem. Tente uma foto em JPG ou PNG.'); });
    const lado = Math.min(imagem.naturalWidth, imagem.naturalHeight);
    const tela = document.createElement('canvas');
    tela.width = tela.height = 256;
    const pincel = tela.getContext('2d');
    pincel.fillStyle = '#FFFFFF'; // imagem com fundo transparente não fica preta no JPEG
    pincel.fillRect(0, 0, 256, 256);
    pincel.drawImage(imagem, (imagem.naturalWidth - lado) / 2, (imagem.naturalHeight - lado) / 2, lado, lado, 0, 0, 256, 256);
    return tela.toDataURL('image/jpeg', 0.85);
  } finally {
    URL.revokeObjectURL(endereco);
  }
}

function abrirPerfil(abrir) {
  $('painelPerfil').hidden = !abrir;
  $('btnPerfil').setAttribute('aria-expanded', abrir);
  if (abrir) {
    abrirFiltros(false);
    abrirAvisos(false);
    notaPerfil(perfil.nota);
    $('opcoesTema').querySelector('[aria-pressed="true"]')?.focus();
  }
}

function ligarPerfil() {
  aplicarTema();
  mostrarPerfil();
  consultaEscuro?.addEventListener?.('change', () => { if (escolhaTema === 'auto') aplicarTema(); });
  $('btnPerfil').addEventListener('click', () => abrirPerfil($('painelPerfil').hidden));
  $('opcoesTema').addEventListener('click', e => {
    const botao = e.target.closest('button[data-tema]');
    if (botao) escolherTema(botao.dataset.tema);
  });
  $('formApelido').addEventListener('submit', e => {
    e.preventDefault();
    const apelido = $('campoApelido').value.trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!apelido) return notaPerfil('Escreva um apelido.', true);
    salvarPerfil({ apelido }, 'Apelido salvo.');
  });
  $('btnFoto').addEventListener('click', () => $('arquivoFoto').click());
  $('arquivoFoto').addEventListener('change', async e => {
    const arquivo = e.target.files?.[0];
    e.target.value = ''; // escolher o mesmo arquivo de novo também dispara
    if (!arquivo) return;
    notaPerfil('Preparando a foto…');
    try {
      await salvarPerfil({ foto: await fotoReduzida(arquivo) }, 'Foto salva.');
    } catch (falha) {
      notaPerfil(falha.message, true);
    }
  });
  $('btnTirarFoto').addEventListener('click', () => salvarPerfil({ foto: '' }, 'Foto removida.'));
}

// ------------------------------------------------------------ navegação, filtros e carga

const PAGINAS = {
  portfolio: { titulo: 'Portfólio de obras', periodo: false, semFiltros: true, desenhar: paginaPortfolio },
  geral: { titulo: 'Visão geral', periodo: true, desenhar: paginaGeral },
  movimento: { titulo: 'Entradas e saídas', periodo: true, desenhar: paginaMovimento },
  custos: { titulo: 'Custo empresa × cliente', periodo: true, desenhar: paginaCustos },
  obras: { titulo: 'Obras', periodo: false, desenhar: paginaObras },
  abertas: { titulo: 'Contas a pagar e a receber', periodo: false, desenhar: paginaAbertas },
};
// A cópia em arquivo único (gerar_site.py --arquivo-unico) abre sem internet: não tem onde buscar o portfólio.
if (window.DADOS_EMBUTIDOS) {
  delete PAGINAS.portfolio;
  estado.pagina = 'geral';
  document.querySelector('#menu [data-pagina="portfolio"]')?.remove();
}

// Troca de página pelo menu ou por um aviso do sino. Cada troca entra no histórico do navegador: o botão
// Voltar (o do celular, por exemplo) leva à página anterior do painel, em vez de sair dele.
function irPara(pagina) {
  if (!(pagina in PAGINAS)) return;
  if (pagina !== estado.pagina) history.pushState(null, '', `#${pagina}`);
  estado.pagina = pagina;
  render();
  window.scrollTo(0, 0);
}

// Botões Voltar e Avançar do navegador (ou o endereço mudado à mão): mostra a página que está no endereço.
function aoVoltar() {
  const pagina = location.hash.slice(1);
  if (!(pagina in PAGINAS) || pagina === estado.pagina) return;
  if ($('dlgProjeto').open) $('dlgProjeto').close();
  abrirMenu(false);
  abrirAvisos(false);
  abrirFiltros(false);
  abrirPerfil(false);
  estado.pagina = pagina;
  render();
  window.scrollTo(0, 0);
}

function render(manterRolagem = false) {
  history.replaceState(null, '', `#${estado.pagina}`); // mantém o endereço igual à página (não cria entrada nova)
  if (!estado.D) return;
  const rolagem = window.scrollY;
  document.documentElement.classList.remove('janela-quadro'); // o quadro (e uma janela aberta nele) vai ser refeito
  graficos.splice(0).forEach(g => g.dispose());
  const pagina = PAGINAS[estado.pagina];
  $('titulo').textContent = pagina.titulo;
  $('filtroPeriodo').hidden = !pagina.periodo;
  $('notaPeriodo').hidden = pagina.periodo;
  // O portfólio não usa período, status nem obra: o botão Filtros some nele.
  $('btnFiltros').hidden = !!pagina.semFiltros;
  if (pagina.semFiltros) abrirFiltros(false);
  document.querySelectorAll('#menu button').forEach(b => b.classList.toggle('ativo', b.dataset.pagina === estado.pagina));
  mostrarResumoFiltros();
  try {
    pagina.desenhar($('conteudo'));
  } catch (erro) {
    console.error(erro);
    $('conteudo').innerHTML = `<div class="erro">Erro ao montar a página: ${esc(erro.message)}</div>`;
  }
  atualizarSino();
  if (manterRolagem) window.scrollTo(0, rolagem);
}

const ICONE_OLHO = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const ICONE_OLHO_FECHADO = '<svg viewBox="0 0 24 24"><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.6 3.4M6.6 6.6C3.7 8.4 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2M3 3l18 18"/></svg>';

function mostrarOlho() {
  const botao = $('btnOlho');
  botao.innerHTML = valoresOcultos ? ICONE_OLHO_FECHADO : ICONE_OLHO;
  botao.title = valoresOcultos ? 'Mostrar os valores' : 'Ocultar os valores';
  botao.setAttribute('aria-label', botao.title);
  botao.setAttribute('aria-pressed', valoresOcultos);
}

function alternarValores() {
  valoresOcultos = !valoresOcultos;
  salvarPreferencias();
  mostrarOlho();
  render(true);
}

// Os atalhos contam a partir do último movimento de caixa (ou de hoje, se houver movimento até hoje),
// para o painel não abrir vazio quando a base de dados está desatualizada.
function definirPeriodo(atalho) {
  const lim = estado.limites;
  const ultimo = lim && lim.max < HOJE ? lim.max : HOJE;
  const [a, m] = ultimo.split('-').map(Number);
  const fimDoMes = isoLocal(new Date(a, m, 0));
  const periodos = {
    mes: [`${ultimo.slice(0, 7)}-01`, fimDoMes],
    ano: [`${a}-01-01`, `${a}-12-31`],
    '12m': [isoLocal(new Date(a, m - 12, 1)), fimDoMes],
    tudo: lim ? [lim.min, lim.max] : [isoLocal(new Date(a, m - 12, 1)), fimDoMes],
  };
  [estado.f.de, estado.f.ate] = periodos[atalho];
  $('fDe').value = estado.f.de;
  $('fAte').value = estado.f.ate;
}

// Lembra obra e situação entre visitas (só conveniência; funciona sem). A página não: o painel sempre abre
// no portfólio, que é a página inicial. O olho também não: os valores sempre abrem escondidos.
function salvarPreferencias() {
  try {
    localStorage.setItem('painel-vd', JSON.stringify({ obra: estado.f.obra, status: estado.f.status }));
  } catch { /* sem armazenamento */ }
}

function lerPreferencias() {
  try {
    const salvo = JSON.parse(localStorage.getItem('painel-vd') || 'null');
    if (typeof salvo?.obra === 'string') estado.f.obra = salvo.obra;
    const validos = STATUS.map(s => s.id);
    if (Array.isArray(salvo?.status)) estado.f.status = validos.filter(id => salvo.status.includes(id));
    else if (salvo?.situacao === '') estado.f.status = validos; // preferência da versão anterior: "Todas as situações"
  } catch { /* sem armazenamento */ }
}

// Aplica o filtro de situação aos dados baixados e refaz tudo o que depende dele.
function aplicarDados() {
  estado.D = preparar(filtrarSituacao(estado.tabelas));
  estado.limites = limitesDosDados(estado.D);
  if (!estado.periodoManual) definirPeriodo('12m');
  montarStatus();
  preencherObras();
}

// Opções de status, com quantas obras há em cada uma. Criadas uma vez e depois só atualizadas,
// para não perder o foco nem o clique de quem está marcando.
function montarStatus() {
  const caixa = $('fStatus');
  if (!caixa.children.length) {
    caixa.innerHTML = STATUS.map(s => `<label class="status"><input type="checkbox" value="${s.id}">${s.rotulo} <small></small></label>`).join('');
  }
  const obras = (estado.tabelas?.obras || []).filter(o => !ehModelo(o));
  for (const input of caixa.querySelectorAll('input')) {
    input.checked = estado.f.status.includes(input.value);
    input.parentElement.querySelector('small').textContent =
      estado.tabelas ? obras.filter(o => grupoStatus(o.status_obra) === input.value).length : '';
  }
}

// Só as obras dos status marcados (estado.D já vem filtrado), agrupadas por status.
function preencherObras() {
  const seletor = $('fObra');
  const porNome = (a, b) => String(a.nome).localeCompare(String(b.nome), 'pt-BR');
  const opcoes = STATUS.map(s => {
    const obras = estado.D.obras.filter(o => grupoStatus(o.status_obra) === s.id).sort(porNome);
    return obras.length
      ? `<optgroup label="${s.rotulo}">${obras.map(o => `<option value="${o.id}">${esc(o.nome)}</option>`).join('')}</optgroup>`
      : '';
  });
  if (estado.D.pagamentos.some(r => r.id_obra == null)) opcoes.push('<option value="sem">Sem obra vinculada</option>');
  seletor.innerHTML = '<option value="">Todas as obras</option>' + opcoes.join('');
  if (![...seletor.options].some(o => o.value === estado.f.obra)) estado.f.obra = '';
  seletor.value = estado.f.obra;
}

function mostrarFonte(dados) {
  const quando = dados.atualizado_em ? new Date(dados.atualizado_em).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const ultimo = estado.limites ? `<br>Último movimento: ${dataBR(estado.limites.max)}` : '';
  const textos = {
    demo: '<span class="selo-demo">Dados de demonstração</span><br>Configure o arquivo .env para usar os dados reais do Sistema de Gestão.',
    excel: `Fonte: planilha Excel<br><strong>${esc(dados.arquivo)}</strong><br>Salva em ${quando}${ultimo}`,
    api: `Fonte: API Sistema de Gestão<br>Dados baixados em ${quando}${ultimo}`,
  };
  $('fonte').innerHTML = textos[dados.modo] || textos.api;
  $('btnAtualizar').title = window.painelEstatico
    ? 'Buscar a cópia mais recente publicada (o site é atualizado todo dia de manhã)'
    : dados.modo === 'excel'
      ? 'Ler a planilha de novo (atualize e salve no Excel antes: Dados > Atualizar Tudo)'
      : 'Baixar os dados novamente do Sistema de Gestão';
}

// Avisos da API (falha ao baixar uma tabela, por exemplo): vão para o sino, junto com os demais.
function mostrarAvisos(avisos) {
  estado.avisosApi = avisos || [];
  $('avisos').innerHTML = '';
}

// Mostra na barra superior o que está filtrado, para não precisar abrir o painel de filtros.
function mostrarResumoFiltros() {
  const { f } = estado;
  if (PAGINAS[estado.pagina].semFiltros) {
    $('resumoFiltros').textContent = `Situação em ${dataBR(HOJE)} · semana ${semanaISO(HOJE)}`;
    return;
  }
  const partes = [PAGINAS[estado.pagina].periodo ? `${dataBR(f.de)} a ${dataBR(f.ate)}` : 'Valores acumulados'];
  if (f.obra) partes.push($('fObra').selectedOptions[0]?.textContent || 'Uma obra');
  const statusMudou = !mesmoConjunto(f.status, STATUS_PADRAO);
  if (statusMudou) {
    partes.push(f.status.length === STATUS.length ? 'Todos os status'
      : f.status.length ? STATUS.filter(s => f.status.includes(s.id)).map(s => s.rotulo).join(' + ')
      : 'Nenhum status marcado');
  }
  $('resumoFiltros').textContent = partes.join(', ');
  const ativos = (f.obra ? 1 : 0) + (statusMudou ? 1 : 0);
  $('contadorFiltros').hidden = !ativos;
  $('contadorFiltros').textContent = ativos;
  $('btnFiltros').title = ativos ? `${ativos} filtro(s) além do período` : 'Período, status e obra';
}

function abrirMenu(abrir) {
  $('lateral').classList.toggle('aberta', abrir);
  $('veu').hidden = !abrir;
  $('btnMenu').setAttribute('aria-expanded', abrir);
  if (abrir) document.querySelector('#menu .ativo')?.focus();
  else if ($('lateral').contains(document.activeElement)) $('btnMenu').focus();
}

function abrirFiltros(abrir) {
  if (abrir) {
    abrirAvisos(false);
    abrirPerfil(false);
  }
  $('painelFiltros').hidden = !abrir;
  $('btnFiltros').setAttribute('aria-expanded', abrir);
}

function limparFiltros() {
  estado.f.obra = '';
  estado.f.status = [...STATUS_PADRAO];
  estado.periodoManual = false;
  $('fObra').value = '';
  salvarPreferencias();
  if (estado.tabelas) aplicarDados();
  else { definirPeriodo('12m'); montarStatus(); }
  render();
}

// Devolve null quando vai para a tela de login.
async function buscarDados(forcar) {
  // Na versão publicada (gerar_site.py) não há servidor: os dados vêm criptografados pelo estatico.js.
  if (window.painelEstatico) return window.painelEstatico.dados();
  const resposta = await fetch(forcar ? '/api/atualizar' : '/api/dados', { method: forcar ? 'POST' : 'GET' });
  if (resposta.status === 401) { location.assign('/login'); return null; } // login vencido ou removido
  if (!resposta.ok) throw new Error(`O servidor respondeu ${resposta.status}`);
  return resposta.json();
}

async function carregar(forcar = false) {
  const botao = $('btnAtualizar');
  botao.disabled = true;
  try {
    const dados = await buscarDados(forcar);
    if (!dados) return;
    estado.tabelas = dados.tabelas;
    // Os gráficos desenham o texto em canvas: esperar a fonte da marca evita que saiam na fonte do sistema.
    if (document.fonts) await document.fonts.load(`12px ${FONTE}`).catch(() => {});
    aplicarDados();
    mostrarFonte(dados);
    mostrarAvisos(dados.avisos);
    render();
    // O portfólio e o perfil vêm depois dos dados: no site, só dá para abri-los depois da senha do painel.
    carregarPerfil();
    await carregarPortfolio();
    if (estado.pagina === 'portfolio') render(true); // (se o portfólio foi desativado, a página já mudou)
  } catch (erro) {
    const dica = window.painelEstatico ? 'Recarregue a página para tentar de novo.' : 'Verifique se o servidor (servidor.py) está rodando.';
    $('conteudo').innerHTML = `<div class="erro">Não foi possível carregar os dados.\n${esc(erro.message)}\n\n${dica}</div>`;
  } finally {
    botao.disabled = false;
  }
}

function iniciar() {
  definirPeriodo('12m');
  lerPreferencias();
  const doLink = location.hash.slice(1);
  if (doLink in PAGINAS) estado.pagina = doLink;
  $('fDe').value = estado.f.de;
  $('fAte').value = estado.f.ate;
  montarStatus();
  mostrarOlho();

  $('btnOlho').addEventListener('click', alternarValores);
  ligarPerfil();
  ligarAtalhos($('painelAvisos'));
  $('btnAvisos').addEventListener('click', () => abrirAvisos($('painelAvisos').hidden));
  $('menu').addEventListener('click', e => {
    const botao = e.target.closest('button[data-pagina]');
    if (!botao) return;
    abrirMenu(false);
    irPara(botao.dataset.pagina);
  });
  window.addEventListener('popstate', aoVoltar);
  $('btnMenu').addEventListener('click', () => abrirMenu(!$('lateral').classList.contains('aberta')));
  $('btnFecharMenu').addEventListener('click', () => abrirMenu(false));
  $('veu').addEventListener('click', () => abrirMenu(false));
  $('btnFiltros').addEventListener('click', () => abrirFiltros($('painelFiltros').hidden));
  $('btnLimpar').addEventListener('click', limparFiltros);
  document.addEventListener('click', e => {
    if (!$('painelFiltros').hidden && !e.target.closest('#painelFiltros, #btnFiltros')) abrirFiltros(false);
    if (!$('painelAvisos').hidden && !e.target.closest('#painelAvisos, #btnAvisos')) abrirAvisos(false);
    if (!$('painelPerfil').hidden && !e.target.closest('#painelPerfil, #btnPerfil')) abrirPerfil(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!$('painelPerfil').hidden) { abrirPerfil(false); $('btnPerfil').focus(); }
    else if (!$('painelAvisos').hidden) { abrirAvisos(false); $('btnAvisos').focus(); }
    else if (!$('painelFiltros').hidden) { abrirFiltros(false); $('btnFiltros').focus(); }
    else if ($('lateral').classList.contains('aberta')) abrirMenu(false);
  });
  for (const id of ['fDe', 'fAte']) {
    $(id).addEventListener('change', () => {
      if (!$('fDe').value || !$('fAte').value) return;
      [estado.f.de, estado.f.ate] = [$('fDe').value, $('fAte').value].sort();
      $('fDe').value = estado.f.de;
      $('fAte').value = estado.f.ate;
      estado.periodoManual = true;
      render();
    });
  }
  document.querySelector('.atalhos').addEventListener('click', e => {
    const botao = e.target.closest('button[data-atalho]');
    if (!botao) return;
    definirPeriodo(botao.dataset.atalho);
    estado.periodoManual = true;
    render();
  });
  $('fStatus').addEventListener('change', () => {
    const marcados = [...$('fStatus').querySelectorAll('input:checked')].map(i => i.value);
    estado.f.status = STATUS.map(s => s.id).filter(id => marcados.includes(id));
    salvarPreferencias();
    if (!estado.tabelas) return;
    aplicarDados();
    render();
  });
  $('fObra').addEventListener('change', e => { estado.f.obra = e.target.value; salvarPreferencias(); render(); });
  $('btnAtualizar').addEventListener('click', () => carregar(true));
  // Ao voltar para a aba, traz o que o outro editor salvou (sem atrapalhar quem está com um projeto aberto).
  document.addEventListener('visibilitychange', async () => {
    if (port.modo === 'personalizado') return buscarNovidadesPersonalizado();
    if (document.hidden || !port.carregado || $('dlgProjeto').open) return;
    const antes = port.revisao;
    await carregarPortfolio({ seMudou: true });
    if (port.revisao !== antes && estado.pagina === 'portfolio' && !$('dlgProjeto').open) render(true);
  });
  window.addEventListener('resize', () => graficos.forEach(g => g.resize()));
  setInterval(buscarNovidadesPersonalizado, 30000); // resumo personalizado: atualiza sozinho com o que os editores salvam
  // Painel aberto de um dia para o outro (numa TV, por exemplo): à meia-noite, prazos, "em aberto"
  // e a semana das metas passam a contar a partir do dia novo, sem recarregar a página.
  setInterval(() => {
    const agora = isoLocal(new Date());
    if (agora === HOJE) return;
    const eraEstaSemana = port.semana === segundaDe(HOJE);
    const agendaNestaSemana = semanaAgenda === segundaDe(HOJE);
    HOJE = agora;
    if (eraEstaSemana) port.semana = segundaDe(HOJE);
    if (agendaNestaSemana) semanaAgenda = segundaDe(HOJE);
    if (estado.tabelas) aplicarDados();
    if (!$('dlgProjeto').open) render(true);
  }, 60000);
  carregar();
}

iniciar();
