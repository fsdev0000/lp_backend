# =============================================================================
# Build Stage
# =============================================================================
FROM node:22-alpine AS builder

WORKDIR /app

# Required by Prisma
RUN apk add --no-cache openssl

# Copy package files
COPY package*.json ./
COPY prisma ./prisma/

# Install all dependencies exactly as locked
RUN --mount=type=cache,target=/root/.npm npm ci

# Copy application source
COPY tsconfig.json ./
COPY src ./src
COPY templates ./templates
COPY public ./public

# Generate Prisma Client
RUN npx prisma generate

# Build TypeScript
RUN npm run build

# =============================================================================
# Production Stage
# =============================================================================
FROM node:22-alpine

WORKDIR /app

# Required by Prisma
RUN apk add --no-cache openssl

# Environment
ENV NODE_ENV=production
ENV PORT=4000

# Copy package files
COPY package*.json ./
COPY prisma ./prisma/

# Install production dependencies only, exactly as locked
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

# Copy generated Prisma Client from builder stage
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma

# Copy compiled application, templates, and public assets
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/templates ./templates
COPY --from=builder /app/public ./public

# Run as the image's unprivileged "node" user; it may write only where the app saves files
RUN mkdir -p /app/private /app/uploads && chown -R node:node /app/private /app/uploads
USER node

# Expose application port
EXPOSE 4000

# Optional health check
# Uncomment if your API exposes GET /health
#
# HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
#   CMD wget --no-verbose --tries=1 --spider http://localhost:4000/health || exit 1

# node directly (not npm), so SIGTERM reaches the server and it can shut down gracefully
CMD ["node", "dist/server.js"]
