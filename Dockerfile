# Debian e não Alpine: os binários prontos do mediasoup são compilados contra
# glibc, e o Alpine usa musl. Trocar isso por Alpine faz o worker de mídia não
# subir, e o sintoma é a sala abrir sem nenhum vídeo aparecer.
FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# As dependências entram antes do código para que uma mudança em server/ ou
# public/ não invalide a camada do npm ci.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/ ./server/
COPY public/ ./public/

# O Easypanel passa o commit como build arg. Guardá-lo no ambiente permite
# perguntar ao servidor que versão ele está rodando, em vez de deduzir por
# tamanho de arquivo quando um deploy parece não ter surtido efeito.
ARG GIT_SHA=desconhecido
ENV GIT_SHA=$GIT_SHA

# Instaladores do app desktop e o latest.yml que ele consulta. Monte um volume
# aqui no Easypanel (Mounts → Volume → /app/releases): sem volume, cada deploy
# apaga o que foi publicado e o app para de achar atualização.
RUN mkdir -p /app/releases && chown node:node /app/releases

USER node
EXPOSE 3000
# Toda a mídia entra e sai por esta porta. Precisa estar publicada como UDP na
# seção Ports do serviço no Easypanel — sem isso nenhum vídeo trafega.
EXPOSE 44444/udp

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
