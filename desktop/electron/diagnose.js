/**
 * Diagnóstico do Concord Desktop.
 *
 * Sobe o Electron sem abrir janela, exercita a captura nativa e imprime o que
 * encontrou. Existe porque a parte nativa é a única que não dá para conferir
 * pelo navegador — e porque quando alguém disser "não lista meu jogo", o
 * primeiro pedido vai ser a saída disto.
 *
 *   npm run diagnose
 */

const { app, desktopCapturer } = require('electron');

app.whenReady().then(async () => {
  const relatorio = {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    plataforma: `${process.platform} ${process.arch}`,
  };

  try {
    const fontes = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 160, height: 90 },
      fetchWindowIcons: true,
    });

    const telas = fontes.filter((f) => f.id.startsWith('screen:'));
    const janelas = fontes.filter((f) => !f.id.startsWith('screen:'));

    relatorio.telas = telas.length;
    relatorio.janelas = janelas.length;
    relatorio.comMiniatura = fontes.filter((f) => !f.thumbnail.isEmpty()).length;
    relatorio.comIcone = fontes.filter((f) => f.appIcon && !f.appIcon.isEmpty()).length;

    relatorio.amostra = fontes.slice(0, 12).map((f) => ({
      tipo: f.id.startsWith('screen:') ? 'tela' : 'janela',
      nome: f.name,
      miniatura: !f.thumbnail.isEmpty(),
      icone: Boolean(f.appIcon && !f.appIcon.isEmpty()),
    }));

    relatorio.resultado = fontes.length > 0 ? 'ok' : 'nenhuma fonte encontrada';
  } catch (erro) {
    relatorio.resultado = 'falhou';
    relatorio.erro = erro.message;
  }

  console.log(JSON.stringify(relatorio, null, 2));
  app.exit(relatorio.resultado === 'ok' ? 0 : 1);
});
