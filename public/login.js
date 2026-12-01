// Mensagem de erro da tela de login (login.html), conforme o ?erro= do endereço.
const erro = new URLSearchParams(location.search).get('erro');
const textos = {
  erro: 'Usuário ou senha incorretos.',
  bloqueado: 'Muitas tentativas erradas. Espere 15 minutos e tente de novo.',
};
if (textos[erro]) {
  const el = document.getElementById('erro');
  el.textContent = textos[erro];
  el.hidden = false;
}
