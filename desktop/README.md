# Concord Desktop

Casca nativa do Concord. Existe por dois motivos: **escolher o programa numa
lista nossa** e **transmitir só o áudio daquele programa** — a voz do Discord
não entra junto. É o que o navegador não alcança.

Não empacota o frontend. Abre o próprio site do Concord numa janela nativa e
injeta uma ponte com o que uma página não alcança. Melhoria no site chega ao app
sem republicar o app.

## Quem precisa disso

Só quem **transmite** e quer o seletor próprio. Quem assiste continua no site,
na mesma sala e no mesmo mesh — os dois falam com o mesmo servidor.

## Rodar

```bash
npm install
```

Contra o servidor local (`npm run dev` na raiz do projeto):

```bash
npm run dev
```

Contra o site em produção:

```bash
npm start
```

Gerar o instalador Windows:

```bash
npm run build
```

## Diagnóstico

```bash
npm run diagnose
```

Sobe o Electron sem janela, lista o que a captura nativa enxerga e sai. É a
primeira coisa a pedir quando alguém disser que o jogo não aparece.

Para testar o áudio de uma janela específica, passe o handle que o comando
acima mostrou no campo `id`:

```bash
npm run diagnose -- --audio 847972946
```

Captura por três segundos e relata quantos bytes chegaram e qual foi o pico.
Pico zero com resultado `ok` significa que a captura funciona e o programa
estava em silêncio — não é falha.

O capturador também roda sozinho, sem Electron nenhum, que é o jeito mais
rápido de isolar um problema:

```bash
native/concord-audio/target/release/concord-audio.exe --hwnd 847972946 > som.raw
```

## Como funciona

| Arquivo | Papel |
|---|---|
| `electron/main.js` | Janela, enumeração de fontes, entrega da fonte escolhida à captura |
| `electron/audio.js` | Liga e desliga o capturador, e realinha os blocos que saem dele |
| `electron/preload.js` | A ponte `window.concordNative` |
| `electron/diagnose.js` | Diagnóstico da captura de tela e de áudio |
| `native/concord-audio/` | O capturador em Rust, um programa à parte |

O truque que substitui o seletor do navegador está no `setDisplayMediaRequestHandler`:
quando a página chama `getDisplayMedia`, o Electron pergunta ao processo
principal qual fonte usar, e ele responde com a que a pessoa clicou na nossa
lista. Uma escolha só.

Do lado do site, `public/js/native.js` testa se a ponte existe. Se existe, a
tela de transmissão mostra os programas abertos; se não existe, mostra os tipos
de fonte e o seletor do navegador aparece como sempre. **Mesmo código nos dois
lugares.**

## Segurança

A janela roda com `contextIsolation` e sandbox ligados, e o preload expõe três
funções incapazes de ler arquivo, abrir processo ou executar comando. Navegação
para fora do domínio do Concord é bloqueada e mandada para o navegador padrão —
a ponte nativa não pode ficar exposta a uma página qualquer.

## O áudio por processo

O Windows expõe, desde a versão 2004, uma captura de laço restrita a um
processo e seus filhos. É a mesma API que o Discord usa. O programa em Rust a
embrulha e escreve PCM cru (48 kHz, 2 canais, float 32, intercalado) na saída
padrão; o `audio.js` repassa os bytes para a página, e um AudioWorklet os
devolve como uma trilha comum de `MediaStream`, que segue pelo WebRTC como
qualquer outra.

Roda como programa separado, e não como módulo acoplado, para poder ser testado
sozinho quando algo não funciona.

**Quando não dá para isolar** — tela inteira não tem processo dono, o Windows é
antigo demais, ou o capturador não foi compilado — o app cai para o som do
sistema e avisa na tela. A transmissão nunca fica muda por causa disso.

### Verificado

Três capturas simultâneas, com um tom de 660 Hz e ganho 0,30 tocando em uma
janela:

| Processo | Pico |
|---|---|
| A janela do tom | 0,3000 |
| Outro programa | silêncio absoluto |
| Discord | silêncio absoluto |

Se estivesse pegando a mistura do sistema, os três mostrariam o mesmo valor.

## Requisitos

- Windows 10 versão 2004 ou mais novo (o áudio por processo não existe antes)
- Rust, para compilar o capturador (`npm run build:native`)
