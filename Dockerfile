FROM node:24-slim

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=10000
ENV DEBIAN_FRONTEND=noninteractive

# Install ffmpeg (with libass/gblur/loudnorm/libx264), python3 (for yt-dlp), curl, and clean caption fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    curl \
    ca-certificates \
    fonts-liberation \
    fonts-dejavu-core \
    fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/*

# Install latest standalone yt-dlp binary
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app

COPY package.json server.mjs ./
COPY lib ./lib
COPY public ./public

RUN mkdir -p /app/data/projects /app/data/cache /app/logs

EXPOSE 10000

CMD ["node", "server.mjs"]
