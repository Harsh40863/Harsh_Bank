# ==========================================
# Stage 1: Build Stage (compile C-extensions & wheels)
# ==========================================
FROM python:3.11-slim AS builder

WORKDIR /app

# Install system build dependencies required for compiling native C extensions
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    gcc \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Create virtual environment to isolate installed packages
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

# Copy and install python dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip && \
    pip install --no-cache-dir -r requirements.txt

# ==========================================
# Stage 2: Final Runtime Stage (Minimal & Secure)
# ==========================================
FROM python:3.11-slim AS runner

WORKDIR /app

# Python runtime performance and log streaming settings
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH"

# Copy virtual environment with all pre-built wheels from builder stage
COPY --from=builder /opt/venv /opt/venv

# Create a non-root application user for secure container execution
RUN useradd -m -u 1000 appuser

# Copy application source code with correct ownership
COPY --chown=appuser:appuser . .

# Switch to non-root user
USER appuser

# Expose FastAPI port
EXPOSE 8000

# Start Uvicorn ASGI server
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
