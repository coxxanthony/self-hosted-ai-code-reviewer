# Stage 1: Build the application
FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
COPY tsconfig.json ./
RUN npm install
COPY src ./src

# Explicitly set the outDir to 'dist' here
RUN npx tsc --outDir dist

# Stage 2: Run the application
FROM node:20-alpine
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

# 1. Copy the compiled code
COPY --from=builder /app/dist ./dist

# 2. MANUALLY COPY the src folder (or just the config) so the path exists
COPY src/config.json ./src/config.json

EXPOSE 8000
CMD ["node", "dist/server.js"]
