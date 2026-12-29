FROM oven/bun:1.5.0
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o bun -g bun /data
WORKDIR /app
COPY recorder/package.json recorder/bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY scripts/session-upload.ts ./scripts/
COPY recorder/*.mjs ./recorder/
COPY recorder/test/*.test.mjs ./recorder/test/
WORKDIR /app/recorder
ENV RECORDER_DIR=/data
USER bun
RUN bun --no-install -e "await import('../scripts/session-upload.ts')" \
    && bun test ./test --timeout 20000
CMD ["bun", "bot.mjs"]
