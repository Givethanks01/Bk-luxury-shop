FROM node:22-alpine
WORKDIR /app
COPY . .
# Mount a persistent disk at /data (Railway: add a Volume; Fly: a volume; Render: a Disk)
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
EXPOSE 8080
CMD ["node", "server/server.js"]
