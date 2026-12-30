FROM node:24-alpine
WORKDIR /app
COPY core/usage-protocol.ts ./core/
COPY telemetry-server/server.mjs telemetry-server/stats.mjs ./telemetry-server/
USER node
ENV HOST=0.0.0.0 PORT=8790 DB_FILE=/data/usage-v2.sqlite
EXPOSE 8790
CMD ["node", "--disable-warning=ExperimentalWarning", "telemetry-server/server.mjs"]
