# ---- Build stage ----
# Install dependencies in a separate stage so pip and build tooling are not
# copied into the runtime image.
FROM python:3.11-alpine AS builder

WORKDIR /build

COPY requirements.txt .
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --retries 10 --timeout 120 -r requirements.txt \
    && rm -rf /opt/venv/lib/python3.11/site-packages/pip* /opt/venv/bin/pip* \
              /opt/venv/lib/python3.11/site-packages/setuptools* \
              /opt/venv/lib/python3.11/site-packages/wheel* \
              /opt/venv/lib/python3.11/site-packages/pkg_resources \
              /opt/venv/lib/python3.11/site-packages/_distutils_hack \
              /opt/venv/lib/python3.11/site-packages/distutils-precedence.pth

# ---- Runtime stage ----
# Alpine base (instead of Debian slim): the Debian image ships perl-base and
# libsqlite3-0 with critical/high CVEs that Debian has not fixed yet.
FROM python:3.11-alpine AS runtime

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Upgrade base OS packages to pick up security fixes (Docker Scout findings).
# Also drop the system pip/setuptools/wheel: the app runs from /opt/venv, and
# setuptools vendors old jaraco.context and wheel copies that Scout flags.
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/python3.11/site-packages/pip* \
              /usr/local/lib/python3.11/site-packages/setuptools* \
              /usr/local/lib/python3.11/site-packages/wheel* \
              /usr/local/lib/python3.11/site-packages/pkg_resources \
              /usr/local/lib/python3.11/site-packages/_distutils_hack \
              /usr/local/lib/python3.11/site-packages/distutils-precedence.pth \
              /usr/local/bin/pip*

# Create a non-root user for the backend (C3: do not run as root).
# Fixed UID/GID 1000 so the compose `user: "1000:1000"` override and the
# Kubernetes securityContext (runAsUser: 1000) match the file ownership.
RUN addgroup -g 1000 -S dashboard \
    && adduser -S -u 1000 -G dashboard -h /app -s /sbin/nologin dashboard

COPY --from=builder --chown=dashboard:dashboard /opt/venv /opt/venv

# Copy only runtime application modules. Tests, dev requirements, caches and
# environment files stay out of the image.
COPY --chown=dashboard:dashboard main.py config.py dependencies.py manage_users.py ./
RUN mkdir -p /app/data && chown dashboard:dashboard /app/data
COPY --chown=dashboard:dashboard connection ./connection
COPY --chown=dashboard:dashboard models ./models
COPY --chown=dashboard:dashboard routers ./routers
COPY --chown=dashboard:dashboard services ./services

USER dashboard

EXPOSE 8000
# --no-proxy-headers: never let uvicorn rewrite the client address from
# client-supplied X-Forwarded-For (it trusts 127.0.0.1 sources by default,
# which lets a localhost caller spoof the peer IP and reset rate limits).
# The app keys rate limits on nginx-set X-Real-IP or the true socket peer.
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--no-proxy-headers"]
