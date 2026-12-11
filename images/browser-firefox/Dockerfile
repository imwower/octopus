FROM debian:trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      firefox-esr xvfb openbox x11vnc nodejs dbus-daemon fonts-noto-cjk ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 1000 browser \
 && useradd --create-home --uid 1000 --gid 1000 --shell /bin/sh browser \
 && install -d -m 0700 -o browser -g browser /home/browser/profile /run/octopus \
 && chmod 1777 /home/browser
# 运行时 --tmpfs /home/browser 未指定 uid 时归 root 且沿用该目录权限，1777 让 browser 仍可写
COPY bridge.mjs /opt/octopus/bridge.mjs
ENV LANG=C.UTF-8
USER browser
WORKDIR /home/browser
CMD ["node", "/opt/octopus/bridge.mjs", "--service"]
