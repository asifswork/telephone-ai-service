# MRCP service Dockerfile
FROM node:18-slim

ENV NODE_ENV=production

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

RUN mkdir -p /app/logs /app/tmp && chown -R node:node /app
USER node

EXPOSE 8060/udp 8888/tcp 9090/tcp 10000-10100/udp

CMD ["node", "index.js"]
