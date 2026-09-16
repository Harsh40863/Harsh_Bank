# Use official lightweight Node.js 20 Alpine image
FROM node:20-alpine

# Set working directory
WORKDIR /app

# Set environment variables
ENV NODE_ENV=production
ENV PORT=3000

# Copy dependency manifests first for layer caching
COPY package*.json ./

# Install only production dependencies
RUN npm ci --omit=dev

# Copy application source code
COPY server.js ./
COPY src/ ./src/
COPY public/ ./public/

# Switch to non-root user provided by node image for security
USER node

# Expose backend port
EXPOSE 3000

# Start application
CMD ["node", "server.js"]
