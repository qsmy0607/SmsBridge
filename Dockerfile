FROM node:24-bookworm-slim
WORKDIR /app
COPY server.ts index.html redeem.html ./
RUN mkdir data && chown node:node data
USER node
EXPOSE 8080
CMD ["node", "server.ts"]
