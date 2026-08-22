# Concord Desktop

Casca nativa do Concord. Existe por um motivo só: **escolher o programa numa
lista nossa e transmitir aquele programa**, sem passar pelo seletor do
navegador.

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

## Quando algo não aparece na lista

```bash
npm run diagnose
```

Sobe o Electron sem janela, lista o que a captura nativa enxerga e sai. É a
primeira coisa a pedir quando alguém disser que o jogo não aparece.

## Como funciona

| Arquivo | Papel |
|---|---|
| `electron/main.js` | Janela, enumeração de fontes, entrega da fonte escolhida à captura |
| `electron/preload.js` | A ponte `window.concordNative`, com três funções e nada mais |
| `electron/diagnose.js` | Diagnóstico da captura nativa |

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

## Estado

| Fase | O que faz | Situação |
|---|---|---|
| 1 | Seletor próprio de programas, captura de vídeo daquele programa | Pronto |
| 2 | Áudio só daquele programa, via WASAPI process loopback em Rust | A fazer |

Hoje o áudio ainda é o do sistema (`audio: 'loopback'`), o mesmo do site. A
fase 2 troca isso pelo áudio do processo escolhido — que é o que o Discord faz,
e o motivo de este app existir.
