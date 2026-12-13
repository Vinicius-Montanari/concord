# Como atualizar o Concord (servidor e site)

Este repositório é o **servidor** e o **site** do Concord: as telas (entrada,
sala, barra lateral, transmissão) e a distribuição do vídeo (SFU). O app desktop
mora em outro repositório, [`concord-desktop`](https://github.com/Vinicius-Montanari/concord-desktop),
e tem o próprio guia.

> **O que muda para quem usa:** o app desktop abre este mesmo site por dentro.
> Uma mudança publicada aqui chega a **todo mundo na hora** — no navegador e no
> app —, sem ninguém instalar nada. Por isso este repositório pede mais cuidado
> antes de publicar: não há como "segurar" a atualização para alguns.

---

## O caminho de uma mudança

### 1. Trabalhe numa branch

```bash
git checkout main
git pull
git checkout -b nome-da-mudanca
```

Nunca trabalhe direto na `main`: o que entra nela vai para produção.

### 2. Rode localmente

Uma vez só, prepare o ambiente:

```bash
npm install
cp .env.example .env
```

No `.env`:

- preencha `ACCESS_PASSWORD` e `SESSION_SECRET`;
- descomente `NODE_ENV=development` (sem isso o cookie de login sai `Secure` e
  o navegador o descarta em `http://localhost`);
- troque `PORT` para `3100`, que é onde o app desktop em desenvolvimento procura
  o site.

Depois, a cada vez:

```bash
npm run dev
```

O site abre em `http://localhost:3100`. Para testar com o app desktop apontando
para cá, rode `npm run dev` no repositório `concord-desktop`.

### 3. Testes automáticos

```bash
npm test
```

Todos precisam passar. Cobrem configuração, login, salas, prévia das salas,
publicação de versões do app, a sinalização e o worker de mídia de verdade, e as
partes do site que não dependem de navegador (escolha de codec, vigia do
codificador, bitrate Auto, histórico de salas).

Mudou comportamento? **Escreva o teste antes da mudança**, veja falhar, depois
corrija. Os testes ficam em `server/tests/`; os do código do navegador se chamam
`client-*.test.js` e importam direto de `public/js/`.

### 4. Teste no navegador (o que os testes não alcançam)

Mexeu em transmissão, captura, codec ou na sala? Antes de publicar, confira à
mão, com duas janelas na mesma sala:

- [ ] As duas se enxergam, e o contador mostra 2.
- [ ] Compartilhar tela aparece na outra janela em poucos segundos.
- [ ] O cabeçalho do tile de quem transmite mostra **`H264 (hardware)`** numa
      máquina com placa de vídeo, **sem** "travado pela CPU" nem "travado pela rede".
- [ ] O fps fica estável (perto do escolhido) para quem transmite **e** para quem assiste.
- [ ] As duas transmitindo ao mesmo tempo, cada uma vendo a outra.
- [ ] Trocar resolução, fps ou bitrate no ar muda o tile sem reabrir o seletor.
- [ ] Parar pela barra nativa do navegador atualiza o botão e some o tile.
- [ ] A barra lateral mostra a sala com a prévia, e trocar de sala funciona.
- [ ] Câmera liga e desliga.

Se puder, faça o teste de transmissão **com um jogo rodando**: alguns problemas
(codificador caindo para a CPU, por exemplo) só aparecem com a placa de vídeo
ocupada.

### 5. Commit

Mensagens em português, no imperativo, dizendo **o que** mudou no título e
**por quê** no corpo — o próximo a mexer vai precisar do porquê.

```bash
git add -A
git commit
```

### 6. Publique

```bash
git push -u origin nome-da-mudanca
```

Abra um pull request para a `main` no GitHub. Quando ele entra na `main`, o
servidor é reconstruído a partir dela automaticamente.

### 7. Confira que entrou no ar

```bash
curl -s https://<seu-dominio>/healthz
```

O campo `version` tem que ser o commit que você publicou (`git rev-parse
--short HEAD`). Se for outro, a atualização ainda não entrou. O `uptime` também
zera a cada atualização.

Quem está com a sala aberta continua com o site antigo até recarregar a página
(no app, **Ctrl+R** ou fechar e abrir).

---

## Cuidados que já custaram caro

- **A dica `contentHint = 'motion'` depende da versão do Chromium**
  (`screenContentHint` em `capture.js`). No 156 em diante ela é o que impede a
  live de cair para 2 a 4 fps numa ultrawide: com pouca banda o Chrome baixa a
  resolução em vez de cortar quadros. No 130 (Electron 33) ela mandava a
  codificação para a CPU. Se a tela cair para a CPU, o site tira a dica sozinho.
- **O bitrate "Auto" não pode ser "sem teto".** Sem teto, o navegador fica em
  ~2 Mb/s e o vídeo oscila de 4 a 25 fps. O Auto é um teto calculado pelo
  tamanho real da captura (`autoBitrateMbps` em `capture.js`).
- **O codec é decidido no navegador de quem transmite** (`pickCodec` em
  `capture.js`): H.264 High pela placa sempre que ela existir. O servidor só
  oferece o cardápio (`server/sfu.js`).
- **Expressões regulares em scripts que geram código:** uma barra invertida
  perdida (`/s+/` em vez de `/\s+/`) já foi para produção trocando toda letra
  "s" por hífen nos nomes de sala. Releia o diff antes de commitar.

## O contrato com o app desktop

O app injeta `window.concordNative` na página; `public/js/native.js` é quem
usa. A lista de funções está no README do `concord-desktop`.

- **O site sempre testa se a função existe antes de usar** (`canSaveClip()`,
  `canCheckUpdates()` etc.). Gente com app antigo continua usando o site novo.
- Mudou a forma de uma função da ponte? **Publique primeiro o app** com a
  função nova, e só depois o site que depende dela — e mantenha o site
  funcionando sem ela.

## Atualizar o mediasoup-client

O navegador usa uma cópia empacotada em `public/js/vendor/`. Ao subir a versão
do `mediasoup-client` no `package.json`:

```bash
npm install
npm run vendor:mediasoup
npm test
```

O arquivo gerado é versionado: entra no commit junto.

## Se algo der errado em produção

Desfaça o commit problemático e publique de novo:

```bash
git revert <commit>
git push
```

Depois confira o `/healthz` como no passo 7. É mais seguro que tentar consertar
às pressas em produção.
