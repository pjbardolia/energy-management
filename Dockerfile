# Image for the `api` and `migrate` services (both built from this file).
#
# python:3.13-slim instead of python:3.13 (Dec 2026): the full image is about
# 1 GB and includes compilers we never use, which helped fill the 24 GB server
# disk.  Every package in requirements.txt installs from a prebuilt wheel for
# Python 3.13 on Linux x86_64 (checked with `pip download --only-binary`), so
# the slim image needs no compilers.  Result: ~250 MB instead of ~1.8 GB.
FROM python:3.13-slim

# Don't write .pyc files into the image, and send print/log output straight
# to `docker compose logs` instead of buffering it.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Install dependencies first.  This layer is cached and only rebuilt when
# requirements.txt changes, so code-only rebuilds are fast.
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy the application code.  .dockerignore keeps out .git, the frontend,
# docs, caches and — importantly — the .env file with passwords.
# (The api service also bind-mounts this folder at runtime, see
#  docker-compose.yml; the migrate service runs from this copy.)
COPY . .

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
