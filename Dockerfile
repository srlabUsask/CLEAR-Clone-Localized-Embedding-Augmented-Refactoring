# CLEAR — reproducibility artifact for ASE Tools track.
#
# !!! STATUS (2026-05): EXPERIMENTAL, NOT YET TESTED END-TO-END !!!
# The pinned TXL tarball URL (txl108bb-x86_64.linux.tar.gz) is no longer
# served by txl.ca as of mid-2026 — the source-build step will fail.
# Two known-working alternatives:
#   (1) Install TXL via apt (Ubuntu 24.04 universe carries the `txl`
#       package). The Dockerfile below uses this path.
#   (2) Manually download a current TXL release from https://www.txl.ca/
#       and COPY it in during build.
# Until end-to-end tested, follow the README's "Build from source"
# instructions on your host rather than this image.
#
# Builds an Ubuntu 24.04 image with:
#   - Node.js 20 (for the extension's eval harness + tests)
#   - Java 17, Python 3.12, gcc, ruby, php (for the verifier paths)
#   - TXL (NiCad's parser — installed via apt)
#   - NiCad 6.2 (clone detector — built from source with the GCC-14 K&R patch)
#   - Ollama (local LLM runtime) — runs as a sidecar process
#   - The CLEAR repo + bundled examples + eval fixtures
#
# Build:    docker build -t clear-ase .
# Run:      docker run -it --rm --gpus all clear-ase                     (with GPU)
# Run:      docker run -it --rm clear-ase                                 (CPU-only)
# Eval:     docker run --rm --gpus all clear-ase scripts/reproduce-eval.sh

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=Etc/UTC

# Toolchain: build-essential for NiCad's C tools, plus all the verifier
# backends (javac, python, gcc, ruby, php) so all parse paths are
# exercisable by reproducers without further setup. We also pull TXL
# straight from apt (Ubuntu 24.04 universe ships `txl`) — this replaces
# the upstream-tarball approach which is no longer hosted.
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential ca-certificates curl wget git xz-utils \
        openjdk-17-jdk-headless \
        python3 python3-pip python3-venv \
        ruby ruby-dev php-cli \
        gcc g++ \
        txl \
        unzip \
    && rm -rf /var/lib/apt/lists/*

# Node 20 (apt's nodejs-20 is fine for our eval scripts; we don't need
# the very latest)
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# NiCad 6.2 — the clone detector. We patch the K&R-style declarations in
# tools/Makefile so they compile under modern GCC (>=14). Then build
# everything (txl/ + tools/) and stash at /opt/NiCad-6.2. CLEAR's
# auto-detector picks up /opt/nicad* paths.
RUN mkdir -p /opt && cd /opt && \
    wget -q https://www.cs.queensu.ca/home/cordy/pub/downloads/nicad/NiCad-6.2.tar.gz && \
    tar xzf NiCad-6.2.tar.gz && \
    rm NiCad-6.2.tar.gz && \
    cd NiCad-6.2 && \
    sed -i 's/^\tgcc -w -O /\tgcc -w -O -std=gnu89 -fcommon /' tools/Makefile && \
    make && \
    chmod +x nicad6

# Ollama (local LLM runtime). The official installer adds a systemd unit
# but inside a container we run it directly via `ollama serve` in the
# entrypoint. Models are pulled at first run rather than baked in (would
# inflate the image to ~20 GB).
RUN curl -fsSL https://ollama.com/install.sh | sh

# CLEAR repo
WORKDIR /workspace/clear
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund || true

COPY . .

# Make the entrypoint executable. Sets up Ollama, pulls minimal models,
# then drops the user into a shell — or runs an arbitrary CMD if
# provided (e.g. scripts/reproduce-eval.sh).
RUN chmod +x scripts/reproduce-eval.sh scripts/clear-entrypoint.sh 2>/dev/null || true

ENV NICAD_HOME=/opt/NiCad-6.2
ENV PATH="/opt/NiCad-6.2:${PATH}"

ENTRYPOINT ["/workspace/clear/scripts/clear-entrypoint.sh"]
CMD ["bash"]
