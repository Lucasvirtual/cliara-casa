FROM node:22-alpine
# nmap = varredura da rede • iputils/iproute2 = ping e rota • tzdata = horário do Brasil
RUN apk add --no-cache nmap nmap-scripts iputils iproute2 tzdata
ENV TZ=America/Sao_Paulo DATA_DIR=/data NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY src ./src
VOLUME ["/data"]
CMD ["node", "src/index.js"]
