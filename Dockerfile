FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/home/package.json web/home/
COPY web/messages/package.json web/messages/
COPY web/todo/package.json web/todo/
COPY web/sleep/package.json web/sleep/
COPY web/recipes/package.json web/recipes/
COPY web/buttons/package.json web/buttons/
RUN npm ci
COPY . .
ARG APP_NAME=Messages
ENV APP_NAME=${APP_NAME}
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app/server
ENV NODE_ENV=production DATA_DIR=/data WEB_ROOT=/app/web PORT=3000 TRUST_PROXY=true
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/server/package.json ./
COPY --from=build /app/server/dist ./dist
COPY --from=build /app/web/home/dist /app/web/home/dist
COPY --from=build /app/web/messages/dist /app/web/messages/dist
COPY --from=build /app/web/todo/dist /app/web/todo/dist
COPY --from=build /app/web/sleep/dist /app/web/sleep/dist
COPY --from=build /app/web/recipes/dist /app/web/recipes/dist
COPY --from=build /app/web/buttons/dist /app/web/buttons/dist
VOLUME /data
EXPOSE 3000
USER node
CMD ["node", "dist/src/index.js"]
