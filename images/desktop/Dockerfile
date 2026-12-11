# desktop 镜像：执行命令的工作环境，不含 AI key、凭证和浏览器。见 docs/design.md 第 8 节。
FROM debian:trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates curl wget openssh-client rsync git \
      procps less file tree jq ripgrep sqlite3 vim-tiny \
      zip unzip xz-utils bzip2 \
      dnsutils netcat-openbsd \
      make gcc g++ libc6-dev \
      python3 python3-pip python3-venv \
      nodejs npm \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1000 --shell /bin/bash desktop
ENV LANG=C.UTF-8
USER desktop
WORKDIR /home/desktop
