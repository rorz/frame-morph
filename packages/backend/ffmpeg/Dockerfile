# ffmpeg/ffprobe HTTP service for FrameMorph media ops.
# Runs locally under `wrangler dev` (via Docker) and identically in production.
FROM node:22-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY server.mjs ./

# EXPOSE is required for local `wrangler dev` port access.
EXPOSE 8080

CMD ["node", "server.mjs"]
