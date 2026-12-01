/* Configuração do ArqControl (app independente).
   Cole aqui o "ID do cliente" do Google (termina com .apps.googleusercontent.com)
   OU deixe vazio e cole dentro do app, no botão "Google" (canto da tela). */
window.ARQ_CONFIG = {
  clientId: "975129397355-9qka5iitfdofbltassemksg1oqt71u82.apps.googleusercontent.com",
  /* modelos do Claude usados pelo agente de Marketing (só mude se souber o que está fazendo) */
  models: { quick: "claude-haiku-5-5", default: "claude-sonnet-5-5", complex: "claude-opus-5-5" }
};
