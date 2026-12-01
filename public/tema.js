// Tema claro ou escuro, aplicado antes de a página aparecer (sem "piscar" claro ao abrir no escuro).
// A escolha fica em cada aparelho: claro, escuro ou automático (segue o aparelho). O app.js troca o tema
// pelo menu da pessoa (canto de cima, à direita); o resumo personalizado do portfólio usa este mesmo arquivo.
(() => {
  let escolha = 'claro';
  try { escolha = localStorage.getItem('painel_vd_tema') || 'claro'; } catch { /* aparelho sem armazenamento */ }
  const escuro = escolha === 'escuro' || (escolha === 'auto' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = escuro ? 'dark' : 'light';
})();
