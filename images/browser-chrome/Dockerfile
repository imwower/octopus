# browser-chrome 镜像：Xvfb + x11vnc + Chromium，由 bridge.mjs 管理。容器内不监听任何 TCP 端口，
# VNC 与 RPC 只走 /run/octopus 下的 Unix socket，经 docker exec 转发。
FROM debian:trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium xvfb openbox x11vnc nodejs tini fonts-noto-cjk ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 1000 browser \
 && useradd --create-home --uid 1000 --gid 1000 --shell /bin/sh browser \
 && chmod 1777 /home/browser
# 运行时 --tmpfs /home/browser 未指定 uid 时归 root 且沿用该目录权限，1777 让 browser 仍可写
COPY bridge.mjs /opt/octopus/bridge.mjs
ENV LANG=C.UTF-8
USER browser
WORKDIR /home/browser
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/opt/octopus/bridge.mjs", "serve", "--service"]
