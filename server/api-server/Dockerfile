# Nexora API server: the endpoint the IDE connects to. A Next.js app (web pages + API), run as its standalone server.

# The app is built on the host with `npm install` and `npm run build`, into .next/standalone, which holds the
# server and the few packages it needs. So building this image downloads no packages and works offline once the
# node:24-alpine base image is on this machine (docker pull node:24-alpine, once, while online).
FROM node:24-alpine
WORKDIR /srv/api-server
COPY .next/standalone ./
# The account commands: docker compose exec api-server node src/server/cli.ts make-admin <email>
COPY src/server ./src/server

# Accounts database. Mount a volume here so accounts survive rebuilds.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

ENV HOSTNAME=0.0.0.0 \
	PORT=8679 \
	NEXORA_API_PORT=8679 \
	NEXORA_AI_SERVER_URL=http://ai-server:8680 \
	NEXORA_DATA_DIR=/data \
	NODE_ENV=production \
	NEXT_TELEMETRY_DISABLED=1 \
	NODE_NO_WARNINGS=1
EXPOSE 8679
USER node

HEALTHCHECK --interval=15s --timeout=5s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8679)+'/health').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"

ENTRYPOINT ["node", "server.js"]
